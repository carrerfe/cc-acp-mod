import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (...args: any[]) => any;

const MOD_ENTRY: string = "../mod/hooks/register.js";

async function setup(idleMs: string, external = false) {
  vi.resetModules();
  const { register } = (await import(MOD_ENTRY)) as { register: (on: Handler) => void };
  const handlers = new Map<string, Handler>();
  const ran: string[][] = [];
  const callbacks: unknown[] = [];
  const timers: Array<{ at: number; fn: () => void }> = [];
  const $ = {
    session: { id: async () => "sess1", model: async () => "m", messages: async () => [], usage: async () => ({ context: {} }) },
    command: { register: async () => {}, list: async () => [] },
    prompt: { steer: async () => {} },
    state: { get: async () => ({ value: undefined }), set: async () => {} },
    http: { fetch: async (url: string, init: { socketPath?: string; body?: string }) => {
      if (url === "http://provider/rpc") {
        callbacks.push({ socketPath: init.socketPath, frame: JSON.parse(init.body!) });
        return { status: 200 };
      }
      throw new Error("no adapter");
    } },
    process: {
      run: async (argv: string[]) => {
        ran.push(argv);
        const env: Record<string, string> = { CC_ACP_SOCKET_DIR: "/tmp/s", CC_ACP_IDLE_TIMEOUT_MS: idleMs, CC_ACP_TMUX_INSTANCE: "fixture" };
        if (external) {
          env.CC_ACP_MOD_CONTROL_SOCKET = "/tmp/test-mod-control.sock";
          env.CC_ACP_MOD_HOST_ID = "instance";
        }
        if (argv.includes("display-message")) return { stdout: "$0" };
        return { stdout: argv[0] === "printenv" ? (env[argv[1]] ?? "") : "" };
      },
    },
    clock: { after: (ms: number, fn: () => void) => void timers.push({ at: Date.now() + ms, fn }) },
  };
  register(((name: string, a: any, b?: any) => handlers.set(name, b ?? a)) as any);
  const advance = async (ms: number) => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i++) {
      const due = timers.filter((t) => t.at <= Date.now());
      for (const t of due) timers.splice(timers.indexOf(t), 1);
      for (const t of due) t.fn();
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    }
  };
  const killed = () => ran.some((a) => a[0] === "tmux" && a.at(-1) === "kill-session -t $0");
  return { $, handlers, advance, killed, ran, callbacks };
}

describe("idle reaping", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("kills only the matching idle instance without unlinking an owner socket", async () => {
    const t = await setup("1000");
    await t.handlers.get("session.start")!(t.$, {}, async (e: any) => e);
    await t.advance(1500);
    expect(t.killed()).toBe(true);
    expect(t.ran).not.toContainEqual(["rm", "-f", "/tmp/s/sess1.sock"]);
  });

  it("does not reap mid-turn", async () => {
    const t = await setup("1000");
    await t.handlers.get("session.start")!(t.$, {}, async (e: any) => e);
    await t.handlers.get("turn.start")!(t.$, { turnId: "t" }, async (e: any) => e);
    await t.advance(5000);
    expect(t.killed()).toBe(false);
  });

  it("external idle reap uses only the instance-bound Mod endpoint", async () => {
    const t = await setup("1000", true);
    await t.handlers.get("session.start")!(t.$, {}, async (e: any) => e);
    await t.advance(1500);
    expect(t.ran.some((args) => args[0] === "tmux")).toBe(false);
    expect(t.callbacks).toEqual([expect.objectContaining({
      socketPath: "/tmp/test-mod-control.sock",
      frame: expect.objectContaining({
        method: "mod/reap",
        params: expect.objectContaining({ version: 1, sessionId: "sess1", hostId: "instance" }),
      }),
    })]);
  });

  it("does not reapwhile a permission answer is pending", async () => {
    const t = await setup("1000");
    await t.handlers.get("session.start")!(t.$, {}, async (e: any) => e);
    const perm = t.handlers.get("classic.PermissionRequest")!;
    void perm(t.$, { tool_name: "Bash", tool_input: {} }, async (e: any) => e);
    await t.advance(5000);
    expect(t.killed()).toBe(false);
  });

  it("0 disables reaping", async () => {
    const t = await setup("0");
    await t.handlers.get("session.start")!(t.$, {}, async (e: any) => e);
    await t.advance(10_000_000);
    expect(t.killed()).toBe(false);
  });
});
