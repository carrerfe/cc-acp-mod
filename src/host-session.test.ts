import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeMod } from "./testing/fake-mod.js";

const tmux = vi.hoisted(() => ({ killed: 0, startedArgv: [] as string[][], onStart: async () => {} }));

vi.mock("./launch.js", () => ({ checkClaudeVersion: async () => {}, checkTmux: async () => {}, trustDirectory: async () => {} }));
vi.mock("./tmux.js", () => ({
  forwardedEnv: () => ({}),
  tmuxBackend: {
    check: async () => {},
    claim: async () => ({
      running: true,
      mcpConfigured: false,
      stop: async () => void tmux.killed++,
      release: async () => {},
      start: async (o: { argv: string[] }) => {
        tmux.startedArgv.push(o.argv);
        await tmux.onStart();
      },
    }),
  },
}));

const { launchHostSession } = await import("./host-session.js");
const { socketPath } = await import("./paths.js");

let dir: string;
const env = () => ({ ...process.env, XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_EXECUTABLE: "claude" });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cc-acp-host-"));
  tmux.killed = 0;
  tmux.startedArgv = [];
  tmux.onStart = async () => {};
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function reattach(oldHello: { protocolVersion: number; busy?: boolean }) {
  const sessionId = "s1";
  const old = new FakeMod(socketPath(sessionId, env()), sessionId);
  const fresh = new FakeMod(socketPath(sessionId, env()), sessionId);
  tmux.onStart = () => fresh.connect();
  const connecting = (async () => {
    for (let i = 0; i < 200; i++) {
      try {
        await old.connect(oldHello);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  })();
  const launching = launchHostSession({ sessionId, cwd: "/", env: env(), resume: true, onEvent: () => {} });
  const checked = oldHello.protocolVersion === 1
    ? launching.then((host) => host.channel.close())
    : expect(launching).rejects.toThrow("Mod protocol version skew");
  await connecting;
  await checked;
  old.halt();
  fresh.halt();
}

test("matching protocol version Reattaches without relaunching", async () => {
  await reattach({ protocolVersion: 1 });
  expect(tmux.startedArgv).toHaveLength(0);
  expect(tmux.killed).toBe(0);
});

test("version mismatch while idle refuses reclaim without killing the host", async () => {
  await reattach({ protocolVersion: 0 });
  expect(tmux.killed).toBe(0);
  expect(tmux.startedArgv).toHaveLength(0);
});

test("version mismatch with a turn that never ends keeps the existing session instead of hanging", async () => {
  await reattach({ protocolVersion: 0, busy: true });
  expect(tmux.startedArgv).toHaveLength(0);
  expect(tmux.killed).toBe(0);
});

test("a denied claim leaves the Mod socket path untouched", async () => {
  const path = socketPath("s1", env());
  await mkdir(join(dir, "cc-acp"));
  await writeFile(path, "ownership sentinel");
  const backend = { check: async () => {}, claim: async () => { throw new Error("busy"); } };
  await expect(launchHostSession({ sessionId: "s1", cwd: "/", env: env(), backend, resume: true, onEvent: () => {} }))
    .rejects.toThrow("busy");
  expect(await readFile(path, "utf8")).toBe("ownership sentinel");
});

test("configured MCP without an enabled stable endpoint is refused before the channel binds", async () => {
  const path = socketPath("s1", env());
  await mkdir(join(dir, "cc-acp"));
  await writeFile(path, "ownership sentinel");
  await expect(launchHostSession({
    sessionId: "s1", cwd: "/", env: env(), hasMcp: true, resume: true, onEvent: () => {},
  })).rejects.toThrow("Live reclaim with MCP is not supported");
  expect(await readFile(path, "utf8")).toBe("ownership sentinel");
  expect(tmux.killed).toBe(0);
});

test.each([false, true])("external restart preserves the UUID (transcript exists: %s)", async (history) => {
  const sessionId = "s1";
  if (history) {
    await mkdir(join(dir, "projects", "work"), { recursive: true });
    await writeFile(join(dir, "projects", "work", `${sessionId}.jsonl`), "{}\n");
  }
  const mod = new FakeMod(socketPath(sessionId, env()), sessionId);
  const start = vi.fn(async () => { await mod.connect(); });
  const backend = { requiresTrustedDirectory: true, check: async () => {}, claim: async () => ({
    running: false, start, stop: async () => {}, release: async () => {},
    enter: async () => {}, shiftTab: async () => {}, typeCommand: async () => {},
  }) };
  const host = await launchHostSession({ sessionId, cwd: "/", env: env(), backend, resume: true, onEvent: () => {} });
  try {
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      argv: expect.arrayContaining([history ? "--resume" : "--session-id", sessionId]),
    }));
    expect(host.sessionId).toBe(sessionId);
  } finally {
    await host.channel.close();
    mod.halt();
  }
});

test("external startup reports a known approval panel without pressing Enter", async () => {
  const stop = vi.fn(async () => {});
  const enter = vi.fn(async () => {});
  const backend = { requiresTrustedDirectory: true, check: async () => {}, claim: async () => ({
    running: false, start: async () => {}, stop, release: async () => {},
    enter, shiftTab: async () => {}, typeCommand: async () => {},
    startupStatus: async () => ({ state: "running", startupIssue: "mcp-approval" }),
  }) };
  await expect(launchHostSession({ sessionId: "s1", cwd: "/", env: env(), backend, startupTimeoutMs: 2000, onEvent: () => {} }))
    .rejects.toThrow("waiting for MCP approval");
  expect(enter).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
});

test("external startup does not treat a failed history lookup as an empty session", async () => {
  await writeFile(join(dir, "projects"), "not a directory");
  const start = vi.fn(async () => {});
  const backend = { requiresTrustedDirectory: true, check: async () => {}, claim: async () => ({
    running: false, start, stop: async () => {}, release: async () => {},
    enter: async () => {}, shiftTab: async () => {}, typeCommand: async () => {},
  }) };
  await expect(launchHostSession({ sessionId: "s1", cwd: "/", env: env(), backend, resume: true, onEvent: () => {} }))
    .rejects.toThrow("Could not verify Claude session history");
  expect(start).not.toHaveBeenCalled();
});
