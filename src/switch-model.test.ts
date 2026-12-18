import { afterEach, beforeEach, expect, test, vi } from "vitest";

const enters = vi.hoisted(() => ({ calls: [] as string[], fail: false }));

vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number) => new Promise((r) => globalThis.setTimeout(r, ms)) }));
vi.mock("./launch.js", () => ({ checkClaudeVersion: async () => {}, checkTmux: async () => {}, trustDirectory: async () => {} }));
async function enter() {
  enters.calls.push("s1");
  if (enters.fail) throw new Error("no terminal");
}

const { switchModel } = await import("./host-session.js");

const makeHost = () => {
  const send = vi.fn();
  return { host: { sessionId: "s1", channel: { send } }, send };
};

beforeEach(() => {
  vi.useFakeTimers();
  enters.calls = [];
  enters.fail = false;
});
afterEach(() => vi.useRealTimers());

test("sends set_model and resolves once the Mod reports the change", async () => {
  const { host, send } = makeHost();
  let report!: () => void;
  const changed = new Promise<void>((r) => (report = r));
  const pending = switchModel(host, "opus", changed, enter);
  expect(send).toHaveBeenCalledWith({ type: "set_model", id: "opus", confirmable: true });
  await vi.advanceTimersByTimeAsync(2_000);
  report();
  await vi.advanceTimersByTimeAsync(1_000);
  await pending;
  expect(enters.calls).toEqual(["s1", "s1"]);
});

test("does not press Enter when the change is already reported", async () => {
  const { host } = makeHost();
  const pending = switchModel(host, "opus", Promise.resolve(), enter);
  await vi.advanceTimersByTimeAsync(1_000);
  await pending;
  expect(enters.calls).toEqual([]);
});

test("keeps polling when sendEnter fails", async () => {
  enters.fail = true;
  const { host } = makeHost();
  let report!: () => void;
  const changed = new Promise<void>((r) => (report = r));
  const pending = switchModel(host, "opus", changed, enter);
  await vi.advanceTimersByTimeAsync(2_000);
  report();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(pending).resolves.toBeUndefined();
  expect(enters.calls.length).toBeGreaterThanOrEqual(2);
});

test("rejects after the timeout when the change never arrives", async () => {
  const { host } = makeHost();
  const pending = switchModel(host, "opus", new Promise(() => {}), enter);
  const assertion = expect(pending).rejects.toThrow("Model did not switch to opus");
  await vi.advanceTimersByTimeAsync(31_000);
  await assertion;
  expect(enters.calls.length).toBeGreaterThanOrEqual(29);
});

test("132: a rejected change stops pressing Enter and rethrows the Mod's reason", async () => {
  const { host } = makeHost();
  let fail!: (e: Error) => void;
  const changed = new Promise<void>((_r, j) => (fail = j));
  const pending = switchModel(host, "claude-bogus-9", changed, enter);
  const settled = pending.then(() => "ok", (e: Error) => e.message);
  await vi.advanceTimersByTimeAsync(1_000);
  fail(new Error("Claude Code did not switch to model claude-bogus-9"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await settled).toBe("Claude Code did not switch to model claude-bogus-9");
  const presses = enters.calls.length;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(enters.calls.length).toBe(presses);
});

test("173: a backend that cannot confirm dialogs never gets Enter, and the Mod is told", async () => {
  const { host, send } = makeHost();
  let report!: () => void;
  const changed = new Promise<void>((r) => (report = r));
  const pending = switchModel(host, "opus", changed, enter, { confirmable: false });
  expect(send).toHaveBeenCalledWith({ type: "set_model", id: "opus", confirmable: false });
  await vi.advanceTimersByTimeAsync(3_000);
  report();
  await vi.advanceTimersByTimeAsync(1_000);
  await pending;
  expect(enters.calls).toEqual([]);
});

test("173: a timed-out switch dismisses the dialog with Escape so the chat is not left blocked", async () => {
  const { host } = makeHost();
  const escape = vi.fn(async () => {});
  const pending = switchModel(host, "claude-opus-5-5", new Promise(() => {}), enter, { confirmable: false, escape, idle: () => true });
  const assertion = expect(pending).rejects.toThrow("Model did not switch to claude-opus-5-5");
  await vi.advanceTimersByTimeAsync(31_000);
  await assertion;
  expect(escape).toHaveBeenCalledTimes(1);
  expect(enters.calls).toEqual([]);
});

test("173: no Escape on timeout while a turn runs (it would interrupt the turn)", async () => {
  const { host } = makeHost();
  const escape = vi.fn(async () => {});
  const pending = switchModel(host, "opus", new Promise(() => {}), enter, { escape, idle: () => false });
  const assertion = expect(pending).rejects.toThrow("Model did not switch to opus");
  await vi.advanceTimersByTimeAsync(31_000);
  await assertion;
  expect(escape).not.toHaveBeenCalled();
});
