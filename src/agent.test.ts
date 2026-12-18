import { describe, expect, test, vi } from "vitest";
import { createServer } from "node:http";
import type * as acp from "@agentclientprotocol/sdk";
import { CcAcpAgent, PROMPT_START_TIMEOUT_MS, backgroundedResult, type HostLauncher } from "./agent.js";
import { ModeTracker } from "./host-session.js";
import { resolveModes } from "./modes.js";
import { modelSatisfies } from "./models.js";
import type { Command, ModEvent } from "./protocol.js";

const hostModes = () => {
  const modes = resolveModes([], {}, false);
  return { modes, mode: new ModeTracker(modes.initialMode) };
};

function harness(startupStatus?: () => Promise<{ state: string; startupIssue?: string }>,
                 requestPermission?: ConstructorParameters<typeof CcAcpAgent>[0]["requestPermission"]) {
  const hooks: { onSend?: (c: Command) => void } = {};
  const sent: Command[] = [];
  const updates: unknown[] = [];
  const answers: string[] = [];
  const modes = resolveModes([], {}, false);
  const mode = new ModeTracker(modes.initialMode);
  let emit!: (e: ModEvent) => void;
  const terminal = {
    running: false,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    enter: vi.fn(async () => {}),
    shiftTab: vi.fn(async () => {}),
    typeCommand: vi.fn(async (_text: string) => {}),
    startupStatus,
  };
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, mode);
    return {
      sessionId,
      modes,
      mode,
      terminal,
      channel: {
        send: (c) => {
          sent.push(c);
          hooks.onSend?.(c);
        },
        close: async () => {},
        answerPermission: (_id, decision) => { answers.push(decision); },
      },
    };
  };
  const probeReports: string[] = [];
  const agent = new CcAcpAgent({ sessionUpdate: async (u) => void updates.push(u.update), requestPermission }, "0", launch);
  return { agent, sent, updates, answers, probeReports, terminal, hooks, emit: (e: ModEvent) => emit(e) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const promptOf = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text" as const, text }] });

test("session/cancel aborts the running turn and the prompt resolves cancelled", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const p = h.agent.prompt(promptOf(sessionId, "a"));
  await h.agent.cancel({ sessionId });
  expect(h.sent).toEqual([{ type: "prompt", text: "a" }, { type: "cancel" }]);
  h.emit({ type: "turn_completed", reason: "aborted" });
  expect(await p).toEqual({ stopReason: "cancelled" });
});

test("allow-with-updates does not stop a running host with a stale dialog classification", async () => {
  vi.useFakeTimers();
  let approve!: () => void;
  const h = harness(async () => ({ state: "running", startupIssue: "interactive-dialog" }),
    () => new Promise((resolve) => {
      approve = () => resolve({ outcome: { outcome: "selected", optionId: "allow-with-updates" } });
    }));
  try {
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const result = expect(h.agent.prompt(promptOf(sessionId, "a"))).resolves.toEqual({ stopReason: "end_turn" });
    h.emit({ type: "tool_started", tool: "Bash", toolUseId: "bash", input: {} });
    h.emit({ type: "permission_request", requestId: "hook:fixture", toolUseId: "bash", tool: "Bash", input: {} });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.answers).toEqual([]);
    approve();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.answers).toEqual(["allow_with_updates"]);
    expect(h.terminal.stop).not.toHaveBeenCalled();
    expect(h.terminal.enter).not.toHaveBeenCalled();
    h.emit({ type: "tool_finished", toolUseId: "bash", isError: false });
    h.emit({ type: "turn_completed", reason: "answer" });
    await result;
  } finally {
    await h.agent.close();
    vi.useRealTimers();
  }
});

test("external Stop fences an unresponsive host and does not send its queued turn", async () => {
  vi.useFakeTimers();
  const h = harness(async () => ({ state: "running" }));
  try {
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const first = h.agent.prompt(promptOf(sessionId, "a"));
    h.emit({ type: "tool_started", tool: "Bash", toolUseId: "pending-tool", input: {} });
    const queued = expect(h.agent.prompt(promptOf(sessionId, "b"))).rejects.toThrow("Restart");
    await h.agent.cancel({ sessionId });
    await h.agent.cancel({ sessionId });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(first).resolves.toEqual({ stopReason: "cancelled", _meta: { cliHostNeedsRestart: true } });
    await queued;
    expect(h.sent).toEqual([{ type: "prompt", text: "a" }, { type: "cancel" }]);
    expect(h.terminal.stop).toHaveBeenCalledOnce();
    expect(h.updates).toContainEqual({ sessionUpdate: "tool_call_update", toolCallId: "pending-tool", status: "failed" });
  } finally {
    await h.agent.close();
    vi.useRealTimers();
  }
});

test("turn_completed max_tokens resolves the prompt with stopReason max_tokens", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const p = h.agent.prompt(promptOf(sessionId, "a"));
  h.emit({ type: "turn_completed", reason: "max_tokens" });
  expect(await p).toEqual({ stopReason: "max_tokens" });
});

test("cancel resolves cancelled even if the turn completed with an answer first", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const p = h.agent.prompt(promptOf(sessionId, "a"));
  await h.agent.cancel({ sessionId });
  h.emit({ type: "turn_completed", reason: "answer" });
  expect(await p).toEqual({ stopReason: "cancelled" });
});

test("$/cancel_request (request signal) follows the same path", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const ac = new AbortController();
  const p = h.agent.prompt(promptOf(sessionId, "a"), ac.signal);
  ac.abort();
  expect(h.sent).toEqual([{ type: "prompt", text: "a" }, { type: "cancel" }]);
  h.emit({ type: "turn_completed", reason: "aborted" });
  expect(await p).toEqual({ stopReason: "cancelled" });
});

test("a prompt during a running turn is queued and runs afterwards", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const first = h.agent.prompt(promptOf(sessionId, "one"));
  const second = h.agent.prompt(promptOf(sessionId, "two"));
  await tick();
  expect(h.sent).toEqual([{ type: "prompt", text: "one" }]);
  h.emit({ type: "turn_completed", reason: "answer" });
  expect(await first).toEqual({ stopReason: "end_turn" });
  expect(h.sent).toEqual([{ type: "prompt", text: "one" }, { type: "prompt", text: "two" }]);
  h.emit({ type: "turn_completed", reason: "answer" });
  expect(await second).toEqual({ stopReason: "end_turn" });
});

test("a native completion cannot settle an ACP prompt queued behind it", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "turn_started", turnId: "background", source: "native", reason: "background-task" });
  let settled = false;
  const prompt = h.agent.prompt(promptOf(sessionId, "queued")).then((outcome) => {
    settled = true;
    return outcome;
  });
  h.emit({ type: "turn_completed", turnId: "background", reason: "answer" });
  await tick();
  expect(settled).toBe(false);
  expect(h.updates).toEqual([
    { sessionUpdate: "session_info_update", _meta: { "_cc-acp/turn": {
      state: "started", turnId: "background", reason: "background-task",
    } } },
    { sessionUpdate: "session_info_update", _meta: { "_cc-acp/turn": {
      state: "ended", turnId: "background", stopReason: "end_turn",
    } } },
  ]);
  h.emit({ type: "turn_started", turnId: "queued", source: "prompt" });
  h.emit({ type: "turn_completed", turnId: "queued", reason: "answer" });
  expect(await prompt).toEqual({
    stopReason: "end_turn", _meta: { "_cc-acp/nativeTurnActive": false },
  });
});

test("a prompt reply does not claim native work has ended if a newer native turn is tracked", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const prompt = h.agent.prompt(promptOf(sessionId, "first"));
  await tick();
  h.emit({ type: "turn_started", turnId: "prompt", source: "prompt" });
  h.emit({ type: "turn_started", turnId: "native", source: "native" });
  h.emit({ type: "turn_completed", turnId: "prompt", reason: "answer" });
  expect(await prompt).toEqual({ stopReason: "end_turn" });
});

test("an uncorrelated prompt fails within the start deadline and fences its queue", async () => {
  vi.useFakeTimers();
  const h = harness();
  try {
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const first = expect(h.agent.prompt(promptOf(sessionId, "/implement 28"))).rejects.toThrow(/may have run/);
    const queued = expect(h.agent.prompt(promptOf(sessionId, "queued"))).rejects.toThrow(/Restart/);
    h.emit({ type: "turn_started", turnId: "expanded", source: "native" });
    h.emit({ type: "turn_completed", turnId: "expanded", reason: "answer" });
    await vi.advanceTimersByTimeAsync(PROMPT_START_TIMEOUT_MS - 1);
    expect(h.sent).toEqual([{ type: "prompt", text: "/implement 28" }]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, queued]);
    h.emit({ type: "turn_started", turnId: "late", source: "prompt" });
    h.emit({ type: "turn_completed", turnId: "late", reason: "answer" });
    await expect(h.agent.prompt(promptOf(sessionId, "retry"))).rejects.toThrow(/Restart/);
    expect(h.sent).toEqual([{ type: "prompt", text: "/implement 28" }]);
    expect(h.terminal.stop).not.toHaveBeenCalled();
  } finally {
    await h.agent.close();
    vi.useRealTimers();
  }
});

test("the acceptance deadline does not cap a correlated running turn", async () => {
  vi.useFakeTimers();
  const h = harness();
  try {
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const result = expect(h.agent.prompt(promptOf(sessionId, "matched"))).resolves.toMatchObject({ stopReason: "end_turn" });
    h.emit({ type: "turn_started", turnId: "matched", source: "prompt" });
    await vi.advanceTimersByTimeAsync(2 * PROMPT_START_TIMEOUT_MS);
    h.emit({ type: "turn_completed", turnId: "matched", reason: "answer" });
    await result;
  } finally {
    await h.agent.close();
    vi.useRealTimers();
  }
});

test("cancelling a queued prompt removes it without touching the running turn", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const first = h.agent.prompt(promptOf(sessionId, "one"));
  const ac = new AbortController();
  const second = h.agent.prompt(promptOf(sessionId, "two"), ac.signal);
  ac.abort();
  expect(await second).toEqual({ stopReason: "cancelled" });
  h.emit({ type: "turn_completed", reason: "answer" });
  expect(await first).toEqual({ stopReason: "end_turn" });
  expect(h.sent).toEqual([{ type: "prompt", text: "one" }]);
});

function recordingHarness() {
  const updates: any[] = [];
  let emit!: (e: ModEvent) => void;
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    return { sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async (p) => void updates.push(p.update) }, "0", launch);
  return { agent, updates, emit: (e: ModEvent) => emit(e) };
}

test("thinking chunks become agent_thought_chunk", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "chunk", kind: "thinking", text: "hm" });
  await tick();
  expect(h.updates).toEqual([{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } }]);
});

test("tool use produces tool_call with kind, title and toolName, then completed/failed updates", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "t1", tool: "Edit", input: { file_path: "src/a.ts" } });
  h.emit({ type: "tool_finished", toolUseId: "t1", isError: false });
  h.emit({ type: "tool_finished", toolUseId: "t2", isError: true });
  await tick();
  expect(h.updates[0]).toMatchObject({
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    kind: "edit",
    title: "Edit src/a.ts",
    status: "pending",
    _meta: { claudeCode: { toolName: "Edit" } },
  });
  expect(h.updates[1]).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
  expect(h.updates[2]).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  expect(h.updates[3]).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed" });
});

test("TodoWrite produces a plan update", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "t1", tool: "TodoWrite", input: { todos: [{ content: "a", status: "pending", activeForm: "A" }] } });
  await tick();
  expect(h.updates[2]).toEqual({ sessionUpdate: "plan", entries: [{ content: "a", status: "pending", priority: "medium" }] });
});

test("TaskCreate and TaskUpdate produce plan updates", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "t1", tool: "TaskCreate", input: { subject: "A", description: "d" } });
  h.emit({ type: "tool_finished", toolUseId: "t1", isError: false, result: { task: { id: "1", subject: "A" } } });
  h.emit({ type: "tool_started", toolUseId: "t2", tool: "TaskUpdate", input: { taskId: "1", status: "in_progress" } });
  h.emit({ type: "tool_finished", toolUseId: "t2", isError: false, result: { success: true, taskId: "1", updatedFields: ["status"] } });
  await tick();
  const plans = h.updates.filter((u) => u.sessionUpdate === "plan");
  expect(plans).toEqual([
    { sessionUpdate: "plan", entries: [{ content: "A", status: "pending", priority: "medium" }] },
    { sessionUpdate: "plan", entries: [{ content: "A", status: "in_progress", priority: "medium" }] },
  ]);
});

function steeringHarness(steering: boolean, reply?: (c: Extract<Command, { type: "steer" }>) => ModEvent | undefined) {
  const sent: Command[] = [];
  let emit: ((e: ModEvent) => void) | undefined;
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    const h = hostModes();
    emit = (e) => onEvent(e, h.mode);
    return {
      sessionId,
      steering,
      ...h,
      channel: {
        send: (c) => {
          sent.push(c);
          if (c.type === "steer" && reply) {
            const r = reply(c);
            if (r) queueMicrotask(() => emit!(r));
          }
        },
        close: async () => {},
      },
    };
  };
  return { agent: new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch), sent };
}

const injected = (c: Extract<Command, { type: "steer" }>): ModEvent => ({ type: "steer_result", id: c.id!, outcome: "injected" });

test("steering supported: advertised in _meta and confirmed injected into the running turn", async () => {
  const h = steeringHarness(true, injected);
  try {
    const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    expect(res._meta).toEqual({ steering: { supported: true } });
    void h.agent.prompt(promptOf(res.sessionId, "a"));
    await tick();
    expect(await h.agent.steer({ sessionId: res.sessionId, prompt: [{ type: "text", text: "go left" }] }))
      .toEqual({ outcome: "injected" });
    expect(h.sent).toEqual([{ type: "prompt", text: "a" }, { type: "steer", text: "go left", id: expect.any(String) }]);
  } finally {
    await h.agent.close();
  }
});

test("steering an idle session returns promptRequired without sending anything", async () => {
  const h = steeringHarness(true, injected);
  const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(await h.agent.steer({ sessionId: res.sessionId, prompt: [{ type: "text", text: "x" }] }))
    .toEqual({ outcome: "promptRequired", reason: "noRunningTurn" });
  expect(h.sent).toEqual([]);
});

test("a turn that ended before the Mod submitted reports promptRequired", async () => {
  const h = steeringHarness(true, (c) => ({ type: "steer_result", id: c.id!, outcome: "promptRequired", reason: "noRunningTurn" }));
  try {
    const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    void h.agent.prompt(promptOf(res.sessionId, "a"));
    await tick();
    expect(await h.agent.steer({ sessionId: res.sessionId, prompt: [{ type: "text", text: "late" }] }))
      .toEqual({ outcome: "promptRequired", reason: "noRunningTurn" });
  } finally {
    await h.agent.close();
  }
});

test("a steer Claude Code refuses fails with its reason", async () => {
  const h = steeringHarness(true, (c) => ({ type: "steer_result", id: c.id!, outcome: "failed", reason: "dropped" }));
  try {
    const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    void h.agent.prompt(promptOf(res.sessionId, "a"));
    await tick();
    await expect(h.agent.steer({ sessionId: res.sessionId, prompt: [{ type: "text", text: "x" }] }))
      .rejects.toThrow(/refused the steering message: dropped/);
  } finally {
    await h.agent.close();
  }
});

test("an unconfirmed steer times out instead of claiming injection", async () => {
  vi.useFakeTimers();
  const h = steeringHarness(true);
  try {
    const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    void h.agent.prompt(promptOf(res.sessionId, "a"));
    await vi.advanceTimersByTimeAsync(0);
    const steered = h.agent.steer({ sessionId: res.sessionId, prompt: [{ type: "text", text: "x" }] });
    const check = expect(steered).rejects.toThrow(/did not confirm/);
    await vi.advanceTimersByTimeAsync(8_000);
    await check;
  } finally {
    vi.useRealTimers();
    await h.agent.close();
  }
});

test("steering unsupported: advertised false and method not found", async () => {
  const h = steeringHarness(false);
  const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(res._meta).toEqual({ steering: { supported: false } });
  await expect(h.agent.steer({ sessionId: res.sessionId, prompt: [] })).rejects.toMatchObject({ code: -32601 });
});

test("effort and fast config options are offered, applied via the Host Session and reported", async () => {
  const sent: Command[] = [];
  const updates: any[] = [];
  let emit!: (e: ModEvent) => void;
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    return { sessionId, ...hostModes(), channel: { send: (c) => void sent.push(c), close: async () => {} } };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async (p) => void updates.push(p.update) }, "0", launch);
  const { sessionId, configOptions } = await agent.newSession({ cwd: "/", mcpServers: [] });
  expect(configOptions!.find((o) => o.id === "effort")).toMatchObject({ category: "thought_level", currentValue: "high" });
  expect(configOptions!.find((o) => o.id === "fast")).toMatchObject({ currentValue: "off" });

  const p = agent.setSessionConfigOption({ sessionId, configId: "effort", value: "max" });
  await tick();
  expect(sent).toEqual([{ type: "set_effort", value: "max" }]);
  emit({ type: "config_changed", option: "effort", value: "max" });
  const res = await p;
  expect(res.configOptions.find((o) => o.id === "effort")).toMatchObject({ currentValue: "max" });
  expect(updates.at(-1)).toMatchObject({ sessionUpdate: "config_option_update" });

  const f = agent.setSessionConfigOption({ sessionId, configId: "fast", value: "on" });
  await tick();
  emit({ type: "config_changed", option: "fast", value: "on" });
  expect((await f).configOptions.find((o) => o.id === "fast")).toMatchObject({ currentValue: "on" });
  await expect(agent.setSessionConfigOption({ sessionId, configId: "effort", value: "bogus" })).rejects.toThrow();
});

test("session/set_model is a no-op for the current model and rejects unknown models with invalid params", async () => {
  const sent: Command[] = [];
  const launch: HostLauncher = async ({ sessionId }) => ({
    sessionId,
    ...hostModes(),
    channel: { send: (c) => void sent.push(c), close: async () => {} },
  });
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch);
  const { sessionId } = await agent.newSession({ cwd: "/", mcpServers: [] });
  expect(await agent.setSessionModel({ sessionId, modelId: "default" })).toEqual({});
  expect(sent).toEqual([]);
  // 132: well-formed unlisted ids go to `/model` (see below); only ids that
  // cannot be one /model argument are invalid params up front
  await expect(agent.setSessionModel({ sessionId, modelId: "gpt 5; /exit" })).rejects.toMatchObject({ code: -32602 });
  await expect(agent.setSessionModel({ sessionId: "nope", modelId: "sonnet" })).rejects.toMatchObject({ code: -32602 });
});

function elicitHarness(opts: { form: boolean; respond?: (p: any) => any }) {
  const sent: Command[] = [];
  const launched: { disallowedTools?: string[] }[] = [];
  const asked: any[] = [];
  let emit!: (e: ModEvent) => void;
  const launch: HostLauncher = async ({ sessionId, onEvent, disallowedTools }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    launched.push({ disallowedTools });
    return { sessionId, ...hostModes(), channel: { send: (c) => void sent.push(c), close: async () => {} } };
  };
  const agent = new CcAcpAgent(
    {
      sessionUpdate: async () => {},
      createElicitation: async (p) => (asked.push(p), opts.respond?.(p) ?? { action: "accept", content: { q0: "pg" } }),
    },
    "0",
    launch,
  );
  const init = agent.initialize({ protocolVersion: 1, clientCapabilities: opts.form ? { elicitation: { form: {} } } : {} });
  return { agent, sent, asked, launched, init, emit: (e: ModEvent) => emit(e) };
}

const ask: ModEvent = { type: "ask_question", requestId: "r1", questions: [{ question: "Which db?", options: [{ label: "pg" }, { label: "sqlite" }] }] };

test("AskUserQuestion is shown as a form elicitation and the answer returns to the Mod", async () => {
  const h = elicitHarness({ form: true });
  await h.init;
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(h.launched[0].disallowedTools).toEqual([]);
  h.emit(ask);
  await tick();
  expect(h.asked[0]).toMatchObject({ mode: "form", sessionId });
  expect(h.asked[0].requestedSchema.properties.q0.oneOf.map((o: any) => o.const)).toEqual(["pg", "sqlite"]);
  expect(h.sent).toEqual([{ type: "question_answer", requestId: "r1", answers: { "Which db?": "pg" } }]);
});

test("declined elicitation answers null", async () => {
  const h = elicitHarness({ form: true, respond: () => ({ action: "decline" }) });
  await h.init;
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit(ask);
  await tick();
  expect(h.sent).toEqual([{ type: "question_answer", requestId: "r1", answers: null }]);
});

test("clients without form elicitation get AskUserQuestion disallowed and never receive elicitation/create", async () => {
  const h = elicitHarness({ form: false });
  await h.init;
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(h.launched[0].disallowedTools).toEqual(["AskUserQuestion"]);
  h.emit(ask);
  await tick();
  expect(h.asked).toEqual([]);
  expect(h.sent).toEqual([{ type: "question_answer", requestId: "r1", answers: null }]);
});

test("Edit and Write tool calls carry diff content; Read keeps locations", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "e", tool: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" } });
  h.emit({ type: "tool_started", toolUseId: "w", tool: "Write", input: { file_path: "b.ts", content: "hi" } });
  h.emit({ type: "tool_started", toolUseId: "r", tool: "Read", input: { file_path: "c.ts" } });
  await tick();
  const calls = h.updates.filter((u) => u.sessionUpdate === "tool_call");
  expect(calls[0].content).toEqual([{ type: "diff", path: "a.ts", oldText: "x", newText: "y" }]);
  expect(calls[1].content).toEqual([{ type: "diff", path: "b.ts", oldText: null, newText: "hi" }]);
  expect(calls[2].locations).toEqual([{ path: "c.ts", line: 0 }]);
});

test("Bash output falls back to a console block without terminal opt-in", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "b", tool: "Bash", input: { command: "ls" } });
  h.emit({ type: "tool_finished", toolUseId: "b", isError: false, result: { stdout: "a\nb\n" } });
  await tick();
  expect(h.updates.at(-1).content).toEqual([{ type: "content", content: { type: "text", text: "```console\na\nb\n```" } }]);
});

test("Bash output uses terminal _meta when the client opts in", async () => {
  const h = recordingHarness();
  await h.agent.initialize({ protocolVersion: 1, clientCapabilities: { _meta: { terminal_output: true } } });
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "tool_started", toolUseId: "b", tool: "Bash", input: { command: "ls" } });
  h.emit({ type: "tool_finished", toolUseId: "b", isError: false, result: { stdout: "a\n", exitCode: 0 } });
  await tick();
  expect(h.updates[0]).toMatchObject({ content: [{ type: "terminal", terminalId: "b" }], _meta: { terminal_info: { terminal_id: "b" } } });
  expect(h.updates.at(-1)._meta).toEqual({
    terminal_output: { terminal_id: "b", data: "a\n" },
    terminal_exit: { terminal_id: "b", exit_code: 0, signal: null },
  });
});

test("usage event emits usage_update and the prompt response carries turn usage", async () => {
  const h = recordingHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const p = h.agent.prompt(promptOf(sessionId, "a"));
  h.emit({ type: "usage", inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, contextUsed: 18, contextSize: 200000 });
  h.emit({ type: "turn_completed", reason: "answer" });
  expect(await p).toEqual({
    stopReason: "end_turn",
    usage: { totalTokens: 18, inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 },
  });
  expect(h.updates).toEqual([{ sessionUpdate: "usage_update", used: 18, size: 200000 }]);
});

test("title event emits session_info_update", async () => {
  const h = recordingHarness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "title", title: "Fix the bug" });
  await tick();
  expect(h.updates[0]).toMatchObject({ sessionUpdate: "session_info_update", title: "Fix the bug" });
});

test("166 initialize advertises steering from the installed Claude Code", async () => {
  const launch: HostLauncher = async (opts) => ({ sessionId: opts.sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } });
  for (const supported of [true, false]) {
    const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch, async () => true, undefined, async () => supported);
    expect((await agent.initialize({ protocolVersion: 1 }))._meta).toEqual({ steering: { supported } });
  }
});

test("initialize advertises http and sse MCP support", async () => {
  const h = harness();
  const res = await h.agent.initialize({ protocolVersion: 1 });
  expect(res.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: true });
});

test("Host Session is launched with proxy endpoints, never the Client's URLs", async () => {
  let launched: Record<string, { url: string }> | undefined;
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", async (opts) => {
    launched = (await opts.prepareMcp!()).servers;
    return { sessionId: opts.sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } };
  });
  await agent.newSession({
    cwd: "/",
    mcpServers: [{ type: "http", name: "harmonic", url: "https://upstream.example/mcp", headers: [{ name: "authorization", value: "Bearer secret" }] }],
  });
  const url = launched!.harmonic!.url;
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  expect(JSON.stringify(launched)).not.toMatch(/upstream\.example|secret/);
  await agent.close();
});

test("Reattach to a live Host Session swaps MCP credentials without relaunching", async () => {
  const seen: (string | undefined)[] = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`;
  const server = (token: string): acp.McpServer => ({ type: "http", name: "harmonic", url: upstreamUrl, headers: [{ name: "authorization", value: `Bearer ${token}` }] });
  let launches = 0;
  let proxyUrl = "";
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", async (opts) => {
    launches++;
    proxyUrl = (await opts.prepareMcp!()).servers.harmonic!.url;
    return { sessionId: opts.sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } };
  });
  const call = () => fetch(proxyUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  try {
    const { sessionId } = await agent.newSession({ cwd: "/", mcpServers: [server("old")] });
    await call();
    await agent.loadSession({ sessionId, cwd: "/", mcpServers: [server("new")] });
    await call();
    expect(seen).toEqual(["Bearer old", "Bearer new"]);
    expect(launches).toBe(1);
  } finally {
    await agent.close();
    upstream.close();
  }
});

test("commands event becomes available_commands_update without terminal-only commands", async () => {
  const updates: unknown[] = [];
  let emit!: (e: ModEvent) => void;
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    return { sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async (u) => void updates.push(u.update) }, "0", launch);
  await agent.newSession({ cwd: "/", mcpServers: [] });
  emit({
    type: "commands",
    commands: [
      { name: "review", description: "Review code", argumentHint: "<pr>" },
      { name: "skill-x" },
      { name: "vim", terminalOnly: true },
    ],
  });
  await tick();
  expect(updates).toEqual([
    {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "review", description: "Review code", input: { hint: "<pr>" } },
        { name: "skill-x", description: "" },
      ],
    },
  ]);
});

describe("terminal login methods", () => {
  const launch: HostLauncher = async (opts) => ({ sessionId: opts.sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } });
  const init = (loggedIn: boolean, terminalAuth: boolean) =>
    new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch, async () => loggedIn).initialize({
      protocolVersion: 1,
      clientCapabilities: terminalAuth ? { _meta: { "terminal-auth": true } } : {},
    });

  test("advertised when logged out and the Client supports terminal auth", async () => {
    const res = await init(false, true);
    expect(res.authMethods?.map((m) => (m._meta as any)["terminal-auth"].args)).toEqual([
      ["auth", "login", "--claudeai"],
      ["auth", "login", "--console"],
    ]);
  });

  test("not advertised without Client terminal auth support", async () => {
    expect((await init(false, false)).authMethods ?? []).toEqual([]);
  });

  test("not advertised when already logged in", async () => {
    expect((await init(true, true)).authMethods ?? []).toEqual([]);
  });
});

function permissionHarness(pick: (req: any) => Promise<any>) {
  const answers: [string, string][] = [];
  const requests: any[] = [];
  let emit!: (e: ModEvent) => void;
  const sent: Command[] = [];
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    return {
      sessionId,
      ...hostModes(),
      channel: { send: (c) => void sent.push(c), close: async () => {}, answerPermission: (id, d) => void answers.push([id, d]) },
    };
  };
  const agent = new CcAcpAgent(
    { sessionUpdate: async () => {}, requestPermission: (p) => (requests.push(p), pick(p)) },
    "0",
    launch,
  );
  const request = { type: "permission_request" as const, requestId: "r1", tool: "Bash", input: { command: "ls" }, toolUseId: "t1" };
  return { agent, answers, requests, sent, emit: (e: ModEvent) => emit(e), request };
}

test.each([
  ["allow-once", "allow_once"],
  ["allow-with-updates", "allow_with_updates"],
  ["reject", "reject"],
])("permission option %s maps to %s", async (optionId, decision) => {
  const h = permissionHarness(async () => ({ outcome: { outcome: "selected", optionId } }));
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit(h.request);
  await tick();
  expect(h.requests[0]).toMatchObject({
    sessionId,
    toolCall: { toolCallId: "t1" },
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "allow-with-updates", kind: "allow_always" },
      { optionId: "reject", kind: "reject_once" },
    ],
  });
  expect(h.answers).toEqual([["r1", decision]]);
});

test("a pending permission request waits, and session/cancel denies it", async () => {
  const h = permissionHarness(() => new Promise(() => {}));
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const p = h.agent.prompt(promptOf(sessionId, "a"));
  h.emit(h.request);
  await tick();
  expect(h.answers).toEqual([]);
  await h.agent.cancel({ sessionId });
  expect(h.answers).toEqual([["r1", "reject"]]);
  h.emit({ type: "turn_completed", reason: "aborted" });
  expect(await p).toEqual({ stopReason: "cancelled" });
});

test("a cancelled outcome from the client denies the tool", async () => {
  const h = permissionHarness(async () => ({ outcome: { outcome: "cancelled" } }));
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit(h.request);
  await tick();
  expect(h.answers).toEqual([["r1", "reject"]]);
});

test("session/new reports the mode catalogue and current mode", async () => {
  const h = harness();
  const res = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(res.modes?.currentModeId).toBe("default");
  expect(res.modes?.availableModes.map((m) => m.id)).toContain("plan");
});

test("171 session/set_mode probes the Mod over the channel after each Shift+Tab: nothing typed", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.hooks.onSend = (c) => { if (c.type === "probe_mode") h.emit({ type: "mode", mode: h.probeReports.shift()! }); };
  h.probeReports.push("acceptEdits", "plan");
  await h.agent.setSessionMode({ sessionId, modeId: "plan" });
  expect(h.terminal.typeCommand).not.toHaveBeenCalled();
  expect(h.terminal.shiftTab).toHaveBeenCalledTimes(2);
  expect(h.sent.filter((c) => c.type === "probe_mode")).toHaveLength(2);
  expect(h.updates).toEqual([
    { sessionUpdate: "current_mode_update", currentModeId: "acceptEdits" },
    { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  ]);
});

test("171 session/set_mode falls back to the typed probe when the engine cannot read its mode", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const typed: string[] = [];
  h.hooks.onSend = (c) => { if (c.type === "probe_mode") h.emit({ type: "mode_probe_unavailable" }); };
  h.terminal.typeCommand.mockImplementation(async (text) => {
    typed.push(text);
    h.emit({ type: "mode", mode: h.probeReports.shift()! });
  });
  h.probeReports.push("acceptEdits", "plan");
  await h.agent.setSessionMode({ sessionId, modeId: "plan" });
  // first press: asked the mod, which declined, so the probe was typed; later presses type directly
  expect(h.sent.filter((c) => c.type === "probe_mode")).toHaveLength(1);
  expect(typed).toEqual(["/cc-acp-probe-mode", "/cc-acp-probe-mode"]);
  expect(h.updates.map((u) => (u as { currentModeId: string }).currentModeId)).toEqual(["acceptEdits", "plan"]);
});

test("session/set_mode rejects a mode that is not offered", async () => {
  const h = harness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  await expect(h.agent.setSessionMode({ sessionId, modeId: "dontAsk" })).rejects.toThrow(/not available/);
});

test("in-session mode changes emit current_mode_update", async () => {
  const h = harness();
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit({ type: "mode", mode: "plan" });
  await tick();
  expect(h.updates).toEqual([{ sessionUpdate: "current_mode_update", currentModeId: "plan" }]);
});

test("a permission request pending while the Client is gone is re-sent when the session is loaded again", async () => {
  let attempt = 0;
  const h = permissionHarness(async () => {
    if (attempt++ === 0) throw new Error("Client disconnected");
    return { outcome: { outcome: "selected", optionId: "allow-once" } };
  });
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit(h.request);
  await tick();
  expect(h.answers).toEqual([]);
  await h.agent.loadSession({ sessionId, cwd: "/", mcpServers: [] });
  await tick();
  expect(h.requests).toHaveLength(2);
  expect(h.answers).toEqual([["r1", "allow_once"]]);
});

test("a permission request re-emitted by the Mod after Reattach is bridged once", async () => {
  const h = permissionHarness(() => new Promise(() => {}));
  await h.agent.newSession({ cwd: "/", mcpServers: [] });
  h.emit(h.request);
  h.emit(h.request);
  await tick();
  expect(h.requests).toHaveLength(1);
});

test("a permission request buffered before the session is registered is bridged after launch (Reattach)", async () => {
  const requests: any[] = [];
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    const host = hostModes();
    onEvent({ type: "permission_request", requestId: "r9", tool: "Bash", input: {} }, host.mode);
    return { sessionId, ...host, channel: { send: () => {}, close: async () => {}, answerPermission: () => {} } };
  };
  const agent = new CcAcpAgent(
    { sessionUpdate: async () => {}, requestPermission: async (p) => (requests.push(p), new Promise(() => {})) },
    "0",
    launch,
  );
  await agent.loadSession({ sessionId: "00000000-0000-0000-0000-000000000009", cwd: "/", mcpServers: [] });
  await tick();
  expect(requests).toHaveLength(1);
});

test("when displaced by a newer Owner the session ends: the running prompt rejects and the session is gone", async () => {
  let displaced!: () => void;
  const launch: HostLauncher = async ({ sessionId, onDisplaced }) => {
    displaced = onDisplaced!;
    return { sessionId, ...hostModes(), channel: { send: () => {}, close: async () => {} } };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch);
  const { sessionId } = await agent.newSession({ cwd: "/", mcpServers: [] });
  const p = agent.prompt(promptOf(sessionId, "a"));
  displaced();
  await expect(p).rejects.toThrow(/taken over/);
  await expect(agent.prompt(promptOf(sessionId, "b"))).rejects.toThrow(/Unknown session/);
});

test("additionalDirectories reach the launcher on new, load, resume and fork, and initialize advertises support", async () => {
  const seen: (string[] | undefined)[] = [];
  const modes = resolveModes([], {}, false);
  const launch: HostLauncher = async ({ sessionId, additionalDirectories }) => {
    seen.push(additionalDirectories);
    return { sessionId, modes, mode: new ModeTracker(modes.initialMode), channel: { send: () => {}, close: async () => {} } };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch);
  const init = await agent.initialize({ protocolVersion: 1 });
  expect(init.agentCapabilities?.sessionCapabilities?.additionalDirectories).toEqual({});
  const additionalDirectories = ["/a", "/b"];
  await agent.newSession({ cwd: "/", mcpServers: [], additionalDirectories });
  await agent.loadSession({ sessionId: "11111111-1111-1111-1111-111111111111", cwd: "/", mcpServers: [], additionalDirectories });
  await agent.resumeSession({ sessionId: "22222222-2222-2222-2222-222222222222", cwd: "/", additionalDirectories });
  await agent.forkSession({ sessionId: "33333333-3333-3333-3333-333333333333", cwd: "/", additionalDirectories });
  expect(seen).toEqual([additionalDirectories, additionalDirectories, additionalDirectories, additionalDirectories]);
});

describe("background subagent hold", () => {
  const settled = async (p: Promise<unknown>) => {
    let done = false;
    void p.then(() => (done = true), () => (done = true));
    await tick();
    return done;
  };

  test("holds the prompt until a follow-up turn completes with no live agents", async () => {
    const h = harness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const p = h.agent.prompt(promptOf(sessionId, "go"));
    h.emit({ type: "usage", inputTokens: 1, outputTokens: 2, contextUsed: 3, contextSize: 10 });
    h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 1 });
    expect(await settled(p)).toBe(false);
    h.emit({ type: "turn_started", turnId: "t2" });
    h.emit({ type: "chunk", kind: "text", text: "all done" });
    h.emit({ type: "usage", inputTokens: 4, outputTokens: 5, contextUsed: 3, contextSize: 10 });
    h.emit({ type: "turn_completed", reason: "answer" });
    expect(await p).toEqual({ stopReason: "end_turn", usage: { totalTokens: 12, inputTokens: 5, outputTokens: 7 } });
    expect(h.updates).toContainEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all done" } });
  });

  test("a queued prompt waits behind the held one", async () => {
    const h = harness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const first = h.agent.prompt(promptOf(sessionId, "one"));
    const second = h.agent.prompt(promptOf(sessionId, "two"));
    h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 2 });
    await tick();
    expect(h.sent).toEqual([{ type: "prompt", text: "one" }]);
    h.emit({ type: "turn_started", turnId: "t2" });
    h.emit({ type: "turn_completed", reason: "answer" });
    await first;
    expect(h.sent).toEqual([{ type: "prompt", text: "one" }, { type: "prompt", text: "two" }]);
    h.emit({ type: "turn_completed", reason: "answer" });
    await second;
  });

  test("resolves with the deferred outcome when agents finish and no follow-up turn starts", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
      const p = h.agent.prompt(promptOf(sessionId, "go"));
      h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 1 });
      await vi.advanceTimersByTimeAsync(0);
      h.emit({ type: "background_agents", count: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await Promise.race([p, Promise.resolve("pending")])).toBe("pending");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await p).toEqual({ stopReason: "end_turn" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a follow-up turn starting after agents finish cancels the grace resolve", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
      const p = h.agent.prompt(promptOf(sessionId, "go"));
      h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 1 });
      await vi.advanceTimersByTimeAsync(0);
      h.emit({ type: "background_agents", count: 0 });
      h.emit({ type: "turn_started", turnId: "t2" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await Promise.race([p, Promise.resolve("pending")])).toBe("pending");
      h.emit({ type: "turn_completed", reason: "answer" });
      expect(await p).toEqual({ stopReason: "end_turn" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("cancel resolves a held prompt immediately", async () => {
    const h = harness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const p = h.agent.prompt(promptOf(sessionId, "go"));
    h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 1 });
    await tick();
    await h.agent.cancel({ sessionId });
    expect(await p).toEqual({ stopReason: "cancelled" });
    expect(h.sent).toContainEqual({ type: "cancel" });
  });

  test("safety cap resolves end_turn after 10 minutes without Mod events", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
      const p = h.agent.prompt(promptOf(sessionId, "go"));
      h.emit({ type: "turn_completed", reason: "answer", backgroundAgents: 1 });
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      h.emit({ type: "background_agents", count: 1 });
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(await Promise.race([p, Promise.resolve("pending")])).toBe("pending");
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(await p).toEqual({ stopReason: "end_turn" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("subagent tool calls and chunks carry parentToolUseId and skip the plan", async () => {
    const h = harness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const prompt = h.agent.prompt(promptOf(sessionId, "go"));
    h.emit({ type: "turn_started", turnId: "parent", source: "prompt" });
    h.emit({ type: "tool_started", toolUseId: "b1", tool: "Bash", input: { command: "ls" }, parentToolUseId: "agent1" });
    h.emit({ type: "chunk", kind: "text", text: "hi", parentToolUseId: "agent1" });
    h.emit({ type: "tool_finished", toolUseId: "b1", isError: false, parentToolUseId: "agent1" });
    await tick();
    expect(h.updates).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call", toolCallId: "b1", _meta: { claudeCode: { toolName: "Bash", parentToolUseId: "agent1" } } }));
    expect(h.updates).toContainEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" }, _meta: { claudeCode: { parentToolUseId: "agent1" } } });
    expect(h.updates).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed", _meta: { claudeCode: { parentToolUseId: "agent1" } } }));
    h.emit({ type: "turn_completed", turnId: "parent", reason: "answer" });
    await prompt;
  });
});


function modelHarness(terminal?: Record<string, unknown>) {
  const sent: Command[] = [];
  const updates: any[] = [];
  const emits = new Map<string, (e: ModEvent) => void>();
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emits.set(sessionId, (e) => onEvent(e, new ModeTracker("default")));
    return { sessionId, ...hostModes(), channel: { send: (c) => void sent.push(c), close: async () => {} },
      ...(terminal ? { terminal: terminal as any } : {}) };
  };
  const agent = new CcAcpAgent({ sessionUpdate: async (p) => void updates.push(p.update) }, "0", launch);
  return { agent, sent, updates, emits };
}
const modelValues = (opts: any) => opts.find((o: any) => o.id === "model").options.map((o: any) => o.value);

test("173: on a terminal that cannot confirm dialogs, the Mod's refusal reaches the client fast, no Enter pressed", async () => {
  const enter = vi.fn(async () => { throw new Error("External backend cannot confirm an unidentified dialog"); });
  const h = modelHarness({ running: true, confirmsDialogs: false, enter, escape: vi.fn(async () => {}),
    start: async () => {}, stop: async () => {}, release: async () => {}, shiftTab: async () => {}, typeCommand: async () => {} });
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const emit = h.emits.get(sessionId)!;
  emit({ type: "model_changed", id: "claude-haiku-5-5" });
  await tick();
  const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "claude-opus-5-5" });
  await tick();
  expect(h.sent).toEqual([{ type: "set_model", id: "claude-opus-5-5", confirmable: false }]);
  emit({ type: "model_set_result", id: "claude-opus-5-5", model: "claude-haiku-5-5", failed: true,
    text: "Claude Code asks to confirm a model change mid-conversation, which this terminal cannot answer. Pick one of opus, sonnet, or restart the chat to change model to claude-opus-5-5." });
  await expect(p).rejects.toThrow(/still claude-haiku-5-5.*restart the chat to change model/);
  expect(enter).not.toHaveBeenCalled();
});

test("132: an unlisted full model id is switched via /model, confirmed, listed and remembered", async () => {
  const h = modelHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const emit = h.emits.get(sessionId)!;
  emit({ type: "model_changed", id: "claude-opus-5-5" }); // CLI startup report
  await tick();
  const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "claude-sonnet-5-5" });
  await tick();
  expect(h.sent).toEqual([{ type: "set_model", id: "claude-sonnet-5-5", confirmable: true }]);
  emit({ type: "model_changed", id: "claude-sonnet-5-5" });
  emit({ type: "model_set_result", id: "claude-sonnet-5-5", model: "claude-sonnet-5-5" });
  const res = await p;
  const opt = res.configOptions.find((o: any) => o.id === "model") as any;
  expect(opt.currentValue).toBe("claude-sonnet-5-5");
  expect(opt._meta).toEqual({ acceptsUnlistedValues: true });
  expect(modelValues(res.configOptions)).toEqual(
    expect.arrayContaining(["default", "opus", "claude-opus-5-5", "claude-sonnet-5-5"]));
  // a later session in the same process offers the confirmed full ids
  const second = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  expect(modelValues(second.configOptions)).toEqual(
    expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));
});

test("132: an id Claude Code refuses fails fast with /model's output, model unchanged", async () => {
  vi.useFakeTimers();
  try {
    const h = modelHarness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const emit = h.emits.get(sessionId)!;
    emit({ type: "model_changed", id: "claude-opus-5-5" });
    await vi.advanceTimersByTimeAsync(0);
    const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "claude-bogus-9" });
    const settled = p.then(() => "ok", (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10);
    // an unrelated model report must not count as confirmation
    emit({ type: "model_changed", id: "claude-haiku-5-5" });
    await vi.advanceTimersByTimeAsync(10);
    emit({ type: "model_set_result", id: "claude-bogus-9", model: "claude-haiku-5-5",
      text: "Model 'claude-bogus-9' not found" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await settled).toBe(
      "Claude Code did not switch to model claude-bogus-9 (still claude-haiku-5-5): Model 'claude-bogus-9' not found");
    // the text must survive the JSON-RPC error mapping (not "Internal error")
    await expect(p).rejects.toMatchObject({ code: -32602,
      message: expect.stringContaining("did not switch to model claude-bogus-9") });
  } finally {
    vi.useRealTimers();
  }
});

test("132: a listed alias that leaves an equivalent model in place succeeds", async () => {
  const h = modelHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  const emit = h.emits.get(sessionId)!;
  emit({ type: "model_changed", id: "claude-opus-5-5" });
  await tick();
  const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "opus" });
  await tick();
  // already on Opus: /model opus changes nothing, so no model_changed
  emit({ type: "model_set_result", id: "opus", model: "claude-opus-5-5" });
  await expect(p).resolves.toBeDefined();
});

test("132: a listed model Claude Code rejects is not reported as switched (review finding 4)", async () => {
  vi.useFakeTimers();
  try {
    const h = modelHarness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const emit = h.emits.get(sessionId)!;
    emit({ type: "model_changed", id: "claude-opus-5-5" });
    await vi.advanceTimersByTimeAsync(0);
    // a persisted pin restored on load: "sonnet" is listed, the account refuses it
    const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "sonnet" });
    const settled = p.then(() => "ok", (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent).toEqual([{ type: "set_model", id: "sonnet", confirmable: true }]);
    emit({ type: "model_set_result", id: "sonnet", model: "claude-opus-5-5",
      text: "Model 'sonnet' is not available on your plan", failed: true });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await settled).toBe(
      "Claude Code did not switch to model sonnet (still claude-opus-5-5): Model 'sonnet' is not available on your plan");
  } finally {
    vi.useRealTimers();
  }
});

test("132: a listed alias needs the effective model to match it, not just any report", async () => {
  vi.useFakeTimers();
  try {
    const h = modelHarness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    const emit = h.emits.get(sessionId)!;
    emit({ type: "model_changed", id: "claude-opus-5-5" });
    await vi.advanceTimersByTimeAsync(0);
    const p = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "haiku" });
    const settled = p.then(() => "ok", (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10);
    // an unrelated report does not confirm, and neither does a clean /model
    // that leaves the CLI on another family
    emit({ type: "model_changed", id: "claude-sonnet-5-5" });
    await vi.advanceTimersByTimeAsync(10);
    emit({ type: "model_set_result", id: "haiku", model: "claude-sonnet-5-5", text: "Set model to Sonnet" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await settled).toBe(
      "Claude Code did not switch to model haiku (still claude-sonnet-5-5): Set model to Sonnet");

    // the matching family does confirm, also via model_changed alone
    const q = h.agent.setSessionConfigOption({ sessionId, configId: "model", value: "haiku" });
    await vi.advanceTimersByTimeAsync(10);
    emit({ type: "model_changed", id: "claude-haiku-5-5" });
    await vi.advanceTimersByTimeAsync(10);
    await expect(q).resolves.toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

test("132: modelSatisfies — exact, context suffix, alias family, env override, default", () => {
  expect(modelSatisfies("claude-opus-5-5", "claude-opus-5-5[1m]")).toBe(true);
  expect(modelSatisfies("claude-opus-5-5", "claude-opus-5")).toBe(false);
  expect(modelSatisfies("opus", "claude-opus-5-5")).toBe(true);
  expect(modelSatisfies("opus", "us.anthropic.claude-opus-5-5-v1:0")).toBe(true);
  expect(modelSatisfies("opus", "claude-sonnet-5-5")).toBe(false);
  expect(modelSatisfies("opus", "my-claude-opus-proxy")).toBe(false);
  const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-1" };
  expect(modelSatisfies("opus", "claude-opus-5-1", env)).toBe(true);
  expect(modelSatisfies("opus", "claude-opus-5-5", env)).toBe(false);
  expect(modelSatisfies("default", undefined)).toBe(true);
  expect(modelSatisfies("sonnet", undefined)).toBe(false);
});

test("132: ids that are not a single /model argument are rejected without reaching the CLI", async () => {
  const h = modelHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  for (const bad of ["claude opus", "x\n/exit", "", "-rf", "a\"b"]) {
    await expect(h.agent.setSessionConfigOption({ sessionId, configId: "model", value: bad }))
      .rejects.toThrow(/Unknown model/);
  }
  expect(h.sent).toEqual([]);
});

function backgroundHarness(withKeys = true) {
  const keys: string[] = [];
  let emit!: (e: ModEvent) => void;
  let onCtrlB: () => void = () => {};
  const launch: HostLauncher = async ({ sessionId, onEvent }) => {
    emit = (e) => onEvent(e, new ModeTracker("default"));
    return {
      sessionId, ...hostModes(),
      channel: { send: () => {}, close: async () => {} },
      terminal: {
        running: true, start: async () => {}, stop: async () => {}, release: async () => {},
        enter: async () => {}, shiftTab: async () => {}, typeCommand: async () => {},
        ...(withKeys ? { ctrlB: async () => { keys.push("C-b"); onCtrlB(); } } : {}),
      },
    } as any;
  };
  const agent = new CcAcpAgent({ sessionUpdate: async () => {} }, "0", launch);
  const startPrompt = (sessionId: string, text: string) => {
    const prompt = agent.prompt(promptOf(sessionId, text));
    emit({ type: "turn_started", turnId: "t1", source: "prompt" });
    return prompt;
  };
  return { agent, keys, startPrompt, emit: (e: ModEvent) => emit(e), setOnCtrlB: (f: () => void) => (onCtrlB = f) };
}

test("105: initialize advertises the background capability", async () => {
  const h = backgroundHarness();
  const init = await h.agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as any);
  expect((init.agentCapabilities as any)._meta).toEqual({ "cc-acp/backgroundTasks": true });
});

test("105: _cc-acp/background presses Ctrl+B and confirms when the tool call returns", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: { command: "sleep 600" } });
  await tick();
  h.setOnCtrlB(() => setTimeout(() => h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false,
    result: "Command running in background with ID: b1" }), 50));
  const t0 = Date.now();
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" })).resolves.toEqual({ backgrounded: ["tu1"] });
  expect(h.keys).toEqual(["C-b"]);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3_000); // not before the CLI armed the key
}, 10_000);

test("105: background confirmation needs the CLI's backgrounded shape, not the word (review finding 5)", async () => {
  // structured Bash result after Ctrl+B, and a subagent's async launch
  expect(backgroundedResult({ stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b7", backgroundedByUser: true })).toBe(true);
  expect(backgroundedResult({ status: "async_launched", agentId: "a1", description: "d", prompt: "p" })).toBe(true);
  expect(backgroundedResult("Command running in background with ID: b1. Output is being written to: /tmp/x")).toBe(true);
  // ordinary results that only mention the background
  expect(backgroundedResult({ stdout: "moved the job to the background", stderr: "", interrupted: false })).toBe(false);
  expect(backgroundedResult("all tasks finished; nothing left in the background")).toBe(false);
  expect(backgroundedResult("log: Command running in background with ID: b1")).toBe(false);
  // auto-backgrounded by timeout, not by the key, and malformed shapes
  expect(backgroundedResult({ stdout: "", backgroundTaskId: "b8", timedOutAfterMs: 120000 })).toBe(false);
  expect(backgroundedResult({ backgroundedByUser: true })).toBe(false);
  expect(backgroundedResult({ status: "completed", agentId: "a1" })).toBe(false);
  expect(backgroundedResult(undefined)).toBe(false);
});

test("105: a target that completes with output mentioning the background is not reported as moved", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: { command: "sleep 5; echo done" } });
  await tick();
  h.setOnCtrlB(() => setTimeout(() => h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false,
    result: { stdout: "job finished; nothing in the background", stderr: "", interrupted: false } }), 50));
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" }))
    .rejects.toMatchObject({ message: "The command finished before Claude Code moved it to the background" });
}, 10_000);

test("105: one key press reports the other running calls it moved, separately from the target", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run both");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: { command: "sleep 600" } });
  h.emit({ type: "tool_started", toolUseId: "tu2", tool: "Bash", input: { command: "sleep 900" } });
  await tick();
  h.setOnCtrlB(() => setTimeout(() => {
    h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false,
      result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1", backgroundedByUser: true } });
    h.emit({ type: "tool_finished", toolUseId: "tu2", isError: false,
      result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b2", backgroundedByUser: true } });
  }, 50));
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" }))
    .resolves.toEqual({ backgrounded: ["tu1"], alsoBackgrounded: ["tu2"] });
}, 10_000);

test("105: an errored target is never confirmed as moved", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: { command: "sleep 600" } });
  await tick();
  h.setOnCtrlB(() => setTimeout(() => h.emit({ type: "tool_finished", toolUseId: "tu1", isError: true,
    result: "Command running in background with ID: b9" }), 50));
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" })).rejects.toThrow(/finished before Claude Code moved it/);
}, 10_000);

test("105: _cc-acp/background refuses without a running turn, an unknown call or key support", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  await expect(h.agent.backgroundTool({ sessionId })).rejects.toMatchObject({ code: -32602, message: "No running turn" });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: {} });
  await tick();
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "nope" }))
    .rejects.toMatchObject({ message: "Tool call nope is not running" });
  expect(h.keys).toEqual([]);

  const n = backgroundHarness(false);
  const s2 = (await n.agent.newSession({ cwd: "/", mcpServers: [] })).sessionId;
  void n.startPrompt(s2, "x");
  await tick();
  n.emit({ type: "tool_started", toolUseId: "tu2", tool: "Bash", input: {} });
  await tick();
  await expect(n.agent.backgroundTool({ sessionId: s2 })).rejects.toThrow(/cannot receive keys/);
});

test("105: _cc-acp/background fails when the CLI keeps the call in the foreground", async () => {
  vi.useFakeTimers();
  try {
    const h = backgroundHarness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    void h.startPrompt(sessionId, "run it");
    await vi.advanceTimersByTimeAsync(0);
    h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Read", input: {} });
    await vi.advanceTimersByTimeAsync(0);
    const r = h.agent.backgroundTool({ sessionId }).then(() => "ok", (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await r).toBe("Claude Code did not move the command to the background");
  } finally {
    vi.useRealTimers();
  }
});


test("105: _cc-acp/background re-presses until Claude Code has armed the key", async () => {
  // the CLI ignores the key until the command has run ~3 s; here it
  // reacts to the third press only
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: {} });
  await tick();
  h.setOnCtrlB(() => {
    if (h.keys.length === 3) h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false,
      result: "Command running in background with ID: b2" });
  });
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" })).resolves.toEqual({ backgrounded: ["tu1"] });
  expect(h.keys.length).toBe(3);
}, 15_000);

test("105: a call that finishes on its own before the key is armed gets no key press", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: {} });
  await tick();
  setTimeout(() => h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false, result: "done" }), 500);
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" }))
    .rejects.toMatchObject({ message: "The command finished before it could be moved to the background" });
  expect(h.keys).toEqual([]);
}, 10_000);

test("105: a call that returns normally after a press is not reported as moved, and pressing stops", async () => {
  const h = backgroundHarness();
  const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
  void h.startPrompt(sessionId, "run it");
  await tick();
  h.emit({ type: "tool_started", toolUseId: "tu1", tool: "Bash", input: {} });
  await tick();
  // the command ends on its own right after the first press landed
  h.setOnCtrlB(() => setTimeout(() => h.emit({ type: "tool_finished", toolUseId: "tu1", isError: false, result: "SLEPT" }), 20));
  await expect(h.agent.backgroundTool({ sessionId, toolCallId: "tu1" }))
    .rejects.toMatchObject({ message: "The command finished before Claude Code moved it to the background" });
  await new Promise((r) => setTimeout(r, 2_000));
  expect(h.keys).toEqual(["C-b"]); // no press after the call left
}, 15_000);


test("105: background keys are Ctrl+B, the chord only in Claude Code's KB cohesion mode", async () => {
  const { backgroundKeys } = await import("./terminal-backend.js");
  expect(backgroundKeys({})).toEqual({ bytes: Buffer.from([2]), tmux: ["C-b"] });
  expect(backgroundKeys({ CLAUDE_CODE_KB_COHESION_FIXES: "1" })).toEqual({ bytes: Buffer.from([0x18, 2]), tmux: ["C-x", "C-b"] });
});

describe("168 permission withdrawal", () => {
  function permHarness(answerWith?: () => Promise<acp.RequestPermissionResponse>) {
    const signals: AbortSignal[] = [];
    const answers: [string, string][] = [];
    let emit!: (e: ModEvent) => void;
    const launch: HostLauncher = async ({ sessionId, onEvent }) => {
      const host = hostModes();
      emit = (e) => onEvent(e, host.mode);
      return { sessionId, ...host, channel: { send: () => {}, close: async () => {},
        answerPermission: (id, d) => { answers.push([id, d]); } } };
    };
    const agent = new CcAcpAgent({
      sessionUpdate: async () => {},
      requestPermission: async (_p, o) => {
        signals.push(o!.cancellationSignal!);
        return answerWith ? answerWith() : new Promise(() => {});
      },
    }, "0", launch);
    return { agent, signals, answers, emit: (e: ModEvent) => emit(e) };
  }

  test("a hook that gave up withdraws the Client's request", async () => {
    const h = permHarness();
    await h.agent.newSession({ cwd: "/", mcpServers: [] });
    h.emit({ type: "permission_request", requestId: "hook:1", tool: "Bash", input: {} });
    await tick();
    expect(h.signals).toHaveLength(1);
    expect(h.signals[0]!.aborted).toBe(false);
    h.emit({ type: "permission_closed", requestId: "hook:1" });
    await tick();
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.answers).toEqual([["hook:1", "reject"]]);
  });

  test("cancelling the turn withdraws its open request", async () => {
    const h = permHarness();
    const { sessionId } = await h.agent.newSession({ cwd: "/", mcpServers: [] });
    void h.agent.prompt(promptOf(sessionId, "a"));
    await tick();
    h.emit({ type: "turn_started", turnId: "t1", source: "prompt" });
    h.emit({ type: "permission_request", requestId: "p1", tool: "Bash", input: {} });
    await tick();
    await h.agent.cancel({ sessionId });
    await tick();
    expect(h.signals[0]!.aborted).toBe(true);
  });

  test("a Client answer is not withdrawn, and a late duplicate answer is ignored", async () => {
    const h = permHarness(async () => ({ outcome: { outcome: "selected", optionId: "allow-once" } }));
    await h.agent.newSession({ cwd: "/", mcpServers: [] });
    h.emit({ type: "permission_request", requestId: "p2", tool: "Bash", input: {} });
    await tick();
    expect(h.signals[0]!.aborted).toBe(false);
    expect(h.answers).toEqual([["p2", "allow_once"]]);
    h.emit({ type: "permission_closed", requestId: "p2" });
    h.emit({ type: "permission_request", requestId: "p2", tool: "Bash", input: {} });
    await tick();
    expect(h.answers).toEqual([["p2", "allow_once"]]);
    expect(h.signals).toHaveLength(1);
  });
});
