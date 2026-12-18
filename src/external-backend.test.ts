import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ExternalBackend } from "./external-backend.js";
import { FakeProvider } from "./testing/fake-provider.js";

let dir: string;
let path: string;
let provider: FakeProvider;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cc-provider-"));
  path = join(dir, "host.sock");
  provider = new FakeProvider();
  await provider.listen(path);
});
afterEach(async () => {
  await provider.close();
  await rm(dir, { recursive: true, force: true });
});

test("exclusive claim, structured launch, literal writes, release and reclaim", async () => {
  const backend = new ExternalBackend(path, provider.owner);
  const first = await backend.claim("session");
  expect(first.running).toBe(false);
  await expect(backend.claim("session")).rejects.toThrow("busy");
  await first.start({
    cwd: dir, argv: ["claude", "--resume", "session"],
    env: { HOME: dir, CC_ACP_HOST_OWNER: "must-not-leak", ANTHROPIC_API_KEY: "must-not-leak" },
  });
  await first.typeCommand("hi \u2603");
  await first.shiftTab();
  await first.release();
  const next = await backend.claim("session");
  expect(next.running).toBe(true);
  await expect(first.shiftTab()).rejects.toThrow("stale");
  await next.stop();
  await next.release();
  const calls = provider.calls;
  expect(calls.find(({ method }) => method === "host/start")?.params).toMatchObject({
    executable: "claude", argv: ["--resume", "session"], cols: 200, rows: 50, env: { HOME: dir },
  });
  expect(JSON.stringify(calls)).not.toContain("must-not-leak");
  expect(calls.filter(({ method }) => method === "host/write").slice(0, 3).map(({ params }) =>
    Buffer.from(String(params.data), "base64").toString())).toEqual(["hi \u2603", "\r", "\x1b[Z"]);
  expect(new Set(calls.map(({ params }) => params.requestId)).size).toBe(calls.length);
});

test("rejects an insecure socket or unauthorized claim", async () => {
  await expect(new ExternalBackend(path, "wrong").claim("session")).rejects.toThrow("denied");
  await chmod(path, 0o660);
  await expect(new ExternalBackend(path, provider.owner).claim("session")).rejects.toThrow("account-private");
  expect(provider.claimed).toBe(false);
});

test("reclaim keeps the relay URL but binds MCP routes to the new generation", async () => {
  provider.relayURL = `http://127.0.0.1:12345/${"a".repeat(48)}`;
  const backend = new ExternalBackend(path, provider.owner);
  const first = await backend.claim("session");
  expect(first.relayURL).toBe(provider.relayURL);
  expect(first.relaySocket).toBe(join(dir, "mcp-1.sock"));
  await first.bindMcp!(["beta", "alpha"]);
  await first.start({ cwd: dir, argv: ["claude"], env: {} });
  await first.release();
  const next = await backend.claim("session");
  expect(next.running).toBe(true);
  expect(next.relayURL).toBe(first.relayURL);
  expect(next.relaySocket).toBe(join(dir, "mcp-2.sock"));
  await expect(first.bindMcp!(["alpha"])).rejects.toThrow("stale");
  await next.bindMcp!(["beta", "alpha"]);
  expect(provider.calls.at(-1)).toMatchObject({
    method: "host/mcp",
    params: { generation: 2, names: ["alpha", "beta"] },
  });
});

test("173: Escape writes only ESC; the backend still refuses Enter and says it cannot confirm dialogs", async () => {
  const backend = new ExternalBackend(path, provider.owner);
  const claim = await backend.claim("session");
  await claim.start({ cwd: dir, argv: ["claude"], env: { HOME: dir } });
  expect(claim.confirmsDialogs).toBe(false);
  await expect(claim.enter()).rejects.toThrow("cannot confirm");
  await claim.escape!();
  const writes = provider.calls.filter(({ method }) => method === "host/write").map(({ params }) =>
    Buffer.from(String(params.data), "base64").toString());
  expect(writes).toEqual(["\x1b"]);
  await claim.stop();
  await claim.release();
});
