#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { once } from "node:events";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const echoMcp = fileURLToPath(new URL("./echo-mcp.mjs", import.meta.url));
const TURN_TIMEOUT_MS = 180_000;

class AdapterClient {
  nextId = 1;
  pending = new Map();
  updates = [];
  permissions = [];

  constructor() {
    this.child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "inherit"], env: process.env });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.#onLine(line));
  }

  #send(msg) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  }

  #onLine(line) {
    const msg = JSON.parse(line);
    if (msg.method === "session/update") this.updates.push(msg.params.update);
    else if (msg.method === "session/request_permission") {
      this.permissions.push(msg.params);
      const allow = msg.params.options.find((o) => o.kind === "allow_once");
      this.#send({ id: msg.id, result: { outcome: allow
        ? { outcome: "selected", optionId: allow.optionId }
        : { outcome: "cancelled" } } });
    } else if (msg.method && msg.id !== undefined) {
      this.#send({ id: msg.id, error: { code: -32601, message: "unsupported by e2e client" } });
    } else if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message}${msg.error.data ? ` ${JSON.stringify(msg.error.data)}` : ""}`));
      else p.resolve(msg.result);
    }
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      this.pending.set(id, {
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.#send({ id, method, params });
    });
  }

  agentText() {
    return this.updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text")
      .map((u) => u.content.text)
      .join("");
  }

  async stop(signal = "SIGTERM") {
    if (this.child.exitCode !== null || this.child.signalCode) return [];
    const exited = once(this.child, "exit");
    this.child.kill(signal);
    return exited;
  }
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}: ${err.message}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
const say = (text) => [{ type: "text", text }];

async function checkMcpReclaim() {
  assert(process.env.CC_ACP_SUBSCRIPTION_LAB === "1", "approved subscription lab required");
  const run = promisify(execFile);
  const { stdout } = await run("claude", ["auth", "status", "--json"]);
  const auth = JSON.parse(stdout);
  assert(auth.loggedIn && auth.apiProvider === "firstParty" && auth.subscriptionType && !auth.apiKeySource, "subscription route not verified");
  process.env.CC_ACP_STABLE_MCP = "1";
  const cwd = await mkdtemp(join(tmpdir(), "cc-acp-reclaim-"));
  await mkdir(join(cwd, ".claude"));
  await writeFile(join(cwd, ".claude/settings.json"), JSON.stringify({
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable" },
  }));
  const counter = join(cwd, "fixture-count");
  const mcpServers = (generation) => [{ name: "echo", command: process.execPath, args: [echoMcp], env: [
    { name: "GATE_B_COUNTER", value: counter }, { name: "GATE_B_GENERATION", value: generation },
  ] }];
  let client = new AdapterClient();
  let sessionId;
  let phase = "start";
  const initialize = () => client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const pane = async () => (await run("tmux", ["-L", "cc-acp", "list-panes", "-t", `=cc-acp-${sessionId}`, "-F", "#{pane_id}:#{pane_pid}"])).stdout.trim();
  const prompt = async (text) => {
    client.updates.length = 0;
    const turn = await client.request("session/prompt", { sessionId, prompt: say(
      `Call the echo MCP server's echo tool with text ${text}. Report its actual result. Do not use any other tool.`,
    ) }, TURN_TIMEOUT_MS);
    assert(turn.stopReason === "end_turn" && client.agentText().includes(`echo:${text}`), "MCP turn failed");
  };
  try {
    await initialize();
    ({ sessionId } = await client.request("session/new", { cwd, mcpServers: mcpServers("A") }, 120_000));
    const originalPane = await pane();
    assert(/%\d+:\d+/.test(originalPane), "expected a lab pane");
    phase = "baseline turn";
    await prompt("before-reclaim");
    assert(await readFile(counter, "utf8") === "A\n", "original fixture generation missing");
    console.log("baseline MCP turn reached fixture A");

    phase = "reclaim";
    const [, signal] = await client.stop("SIGKILL");
    assert(signal === "SIGKILL" && await pane() === originalPane, "host did not survive adapter-only SIGKILL");
    client = new AdapterClient();
    await initialize();
    await client.request("session/load", { sessionId, cwd, mcpServers: mcpServers("B") }, 120_000);
    assert(await pane() === originalPane, "reclaim replaced the CLI pane");

    phase = "post-crash turn";
    await prompt("after-reclaim");
    assert(await readFile(counter, "utf8") === "A\nB\n", "replacement fixture generation missing");
    console.log("same CLI reclaimed after SIGKILL; real MCP turn reached fixture B");
    await client.request("session/close", { sessionId });
    sessionId = undefined;
  } catch {
    throw new Error(`bounded MCP test stopped at ${phase}`);
  } finally {
    await client.stop();
    if (sessionId) await run("tmux", ["-L", "cc-acp", "kill-session", "-t", `cc-acp-${sessionId}`]).catch(() => {});
  }
}

async function checkSteering(client, sessionId, initial) {
  assert(initial._meta?.steering?.supported === true, "session advertises no steering: CLI chats would fall back to queue-only");
  const idle = await client.request("_session/steering", { sessionId, prompt: say("idle"), _meta: { steering: { idleBehavior: "promptRequired" } } });
  assert(idle.outcome === "promptRequired", `idle steer outcome ${JSON.stringify(idle)}`);
  client.updates.length = 0;
  const turn = client.request("session/prompt", { sessionId, prompt: say(
    "Use the Bash tool to run exactly `sleep 15; echo slept-ok`. After it finishes, reply with one short line: the command output followed by any extra words I asked you to include. No other tools.",
  ) }, TURN_TIMEOUT_MS);
  const deadline = Date.now() + 90_000;
  while (!client.updates.some((u) => u.sessionUpdate === "tool_call") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const steered = await client.request("_session/steering", { sessionId, prompt: say("Please also include the word KUMQUAT in your reply.") }, 15_000);
  assert(steered.outcome === "injected", `mid-tool steer outcome ${JSON.stringify(steered)}`);
  const r = await turn;
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"), "steer interrupted the tool");
  assert(/KUMQUAT/i.test(client.agentText()), `steer not read: "${client.agentText()}"`);
}

if (process.argv.includes("--steering-only")) {
  // 166: subscription route only; one short turn
  const run = promisify(execFile);
  const auth = JSON.parse((await run("claude", ["auth", "status", "--json"])).stdout);
  assert(auth.loggedIn && auth.apiProvider === "firstParty" && auth.subscriptionType && !auth.apiKeySource, "subscription route not verified");
  const cwd = await mkdtemp(join(tmpdir(), "cc-acp-steer-"));
  await mkdir(join(cwd, ".claude"));
  await writeFile(join(cwd, ".claude/settings.json"), JSON.stringify({
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable" },
  }));
  const client = new AdapterClient();
  let sessionId;
  try {
    const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await step("166 initialize advertises steering (the portal reads it there)", async () => {
      assert(init._meta?.steering?.supported === true, `initialize _meta ${JSON.stringify(init._meta)}`);
    });
    const initial = await client.request("session/new", { cwd, mcpServers: [] }, 120_000);
    sessionId = initial.sessionId;
    await step("166 steering: advertised, idle promptRequired, mid-tool steer reaches the turn", () => checkSteering(client, sessionId, initial));
    await client.request("session/close", { sessionId }).catch(() => {});
    sessionId = undefined;
  } finally {
    await client.stop();
    if (sessionId) await run("tmux", ["-L", "cc-acp", "kill-session", "-t", `cc-acp-${sessionId}`]).catch(() => {});
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

async function checkCancel(client, sessionId) {
  client.updates.length = 0;
  const turn = client.request("session/prompt", { sessionId, prompt: say(
    "Without using any tools, write a numbered list of 150 distinct fruits, one per line, with a one-sentence description each.",
  ) }, TURN_TIMEOUT_MS);
  const deadline = Date.now() + 90_000;
  while (client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").length < 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const t = Date.now();
  client.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }) + "\n");
  const r = await turn;
  const ms = Date.now() - t;
  assert(r.stopReason === "cancelled", `stopReason ${r.stopReason}`);
  // the portal's terminal backend stops the host when a cancel takes over 3 s
  assert(ms < 3_000, `cancel took ${ms} ms to settle`);
  assert(r._meta?.cliHostNeedsRestart !== true, "cancel asked for a host restart");
  const next = await client.request("session/prompt", { sessionId, prompt: say("Reply with exactly the word PONG.") }, TURN_TIMEOUT_MS);
  assert(next.stopReason === "end_turn", `follow-up stopReason ${next.stopReason}`);
}

if (process.argv.includes("--cancel-only")) {
  // 167: subscription route only; one cut-short turn and one tiny turn
  const run = promisify(execFile);
  const auth = JSON.parse((await run("claude", ["auth", "status", "--json"])).stdout);
  assert(auth.loggedIn && auth.apiProvider === "firstParty" && auth.subscriptionType && !auth.apiKeySource, "subscription route not verified");
  const cwd = await mkdtemp(join(tmpdir(), "cc-acp-cancel-"));
  await mkdir(join(cwd, ".claude"));
  await writeFile(join(cwd, ".claude/settings.json"), JSON.stringify({
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable" },
  }));
  const client = new AdapterClient();
  let sessionId;
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    sessionId = (await client.request("session/new", { cwd, mcpServers: [] }, 120_000)).sessionId;
    await step("167 cancel settles within 3 s and the host takes the next prompt", () => checkCancel(client, sessionId));
    await client.request("session/close", { sessionId }).catch(() => {});
    sessionId = undefined;
  } finally {
    await client.stop();
    if (sessionId) await run("tmux", ["-L", "cc-acp", "kill-session", "-t", `cc-acp-${sessionId}`]).catch(() => {});
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

// 171: set_mode reaches the target through the control-channel probe, with no
// /cc-acp-probe-mode typed into the TUI or written to the transcript
async function checkSetMode(client, sessionId, initial) {
  const start = initial.modes.currentModeId;
  const target = initial.modes.availableModes.map((m) => m.id).find((m) => m !== start);
  for (const modeId of [target, start]) {
    client.updates.length = 0;
    await client.request("session/set_mode", { sessionId, modeId }, 60_000);
    assert(client.updates.some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === modeId), `no current_mode_update for ${modeId}`);
  }
  // one tiny turn so the transcript is written
  const r = await client.request("session/prompt", { sessionId, prompt: say("Reply with exactly the word PONG.") }, TURN_TIMEOUT_MS);
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  let transcript;
  for (const dir of await readdir(root)) {
    const f = join(root, dir, `${sessionId}.jsonl`);
    if (existsSync(f)) transcript = f;
  }
  assert(transcript, "session transcript not found");
  const text = await readFile(transcript, "utf8");
  assert(!text.includes("cc-acp-probe-mode"), "the mode probe was typed into the session (found in its transcript)");
}

if (process.argv.includes("--set-mode-only")) {
  const run = promisify(execFile);
  const auth = JSON.parse((await run("claude", ["auth", "status", "--json"])).stdout);
  assert(auth.loggedIn && auth.apiProvider === "firstParty" && auth.subscriptionType && !auth.apiKeySource, "subscription route not verified");
  const cwd = await mkdtemp(join(tmpdir(), "cc-acp-mode-"));
  await mkdir(join(cwd, ".claude"));
  await writeFile(join(cwd, ".claude/settings.json"), JSON.stringify({
    permissions: { defaultMode: "default", disableBypassPermissionsMode: "disable" },
  }));
  const client = new AdapterClient();
  let sessionId;
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const initial = await client.request("session/new", { cwd, mcpServers: [] }, 120_000);
    sessionId = initial.sessionId;
    await step("171 set_mode over the control channel: mode reached, nothing typed", () => checkSetMode(client, sessionId, initial));
    await client.request("session/close", { sessionId }).catch(() => {});
    sessionId = undefined;
  } finally {
    await client.stop();
    if (sessionId) await run("tmux", ["-L", "cc-acp", "kill-session", "-t", `cc-acp-${sessionId}`]).catch(() => {});
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (process.argv.includes("--mcp-reclaim-only")) {
  await checkMcpReclaim();
  process.exit(0);
}

const cwd = await mkdtemp(join(tmpdir(), "cc-acp-e2e-"));
await writeFile(join(cwd, "hello.txt"), "e2e-file-contents\n");
let client = new AdapterClient();
let sessionId;
let initial;

await step("initialize", async () => {
  const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert(init.agentCapabilities?.loadSession === true, "loadSession capability not advertised");
});

await step("session/new with a Client MCP server", async () => {
  initial = await client.request(
    "session/new",
    { cwd, mcpServers: [{ name: "echo", command: process.execPath, args: [echoMcp], env: [] }] },
    120_000,
  );
  sessionId = initial.sessionId;
  assert(initial.modes?.availableModes?.length > 0, "no modes offered");
  assert(initial.configOptions?.some((o) => o.category === "model" && o.options.length > 0), "no models offered");
});

await step("prompt: streamed text", async () => {
  const r = await client.request("session/prompt", { sessionId, prompt: say("Reply with exactly the word PONG and nothing else.") }, TURN_TIMEOUT_MS);
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.agentText().includes("PONG"), `no PONG in "${client.agentText()}"`);
});

await step("prompt: tool call", async () => {
  client.updates.length = 0;
  client.permissions.length = 0;
  const r = await client.request(
    "session/prompt",
    { sessionId, prompt: say("Use the Bash tool to run `echo e2e-bash-ok`, then tell me what it printed.") },
    TURN_TIMEOUT_MS,
  );
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.updates.some((u) => u.sessionUpdate === "tool_call"), "no tool_call update");
  assert(client.agentText().includes("e2e-bash-ok"), "tool output not reported");
});

await step("166 steering: advertised, idle promptRequired, mid-tool steer reaches the turn", () => checkSteering(client, sessionId, initial));

await step("permission request in default mode", async () => {
  await client.request("session/set_mode", { sessionId, modeId: "default" });
  client.permissions.length = 0;
  const r = await client.request(
    "session/prompt",
    { sessionId, prompt: say("Use the Write tool to create perm-check.txt in the current directory containing the word granted, then say done.") },
    TURN_TIMEOUT_MS,
  );
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.permissions.length > 0, "no session/request_permission was sent");
  assert(existsSync(join(cwd, "perm-check.txt")), "file not written after permission was granted");
  initial.modes.currentModeId = "default";
});

await step("set_mode", async () => {
  const modes = initial.modes.availableModes.map((m) => m.id);
  const target = modes.find((m) => m !== initial.modes.currentModeId);
  await client.request("session/set_mode", { sessionId, modeId: target });
  assert(client.updates.some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === target), `no current_mode_update for ${target}`);
});

await step("MCP tool call via proxy", async () => {
  client.updates.length = 0;
  const r = await client.request(
    "session/prompt",
    { sessionId, prompt: say("Call the echo MCP server's tool with the text e2e-mcp-ok and report what it returned verbatim.") },
    TURN_TIMEOUT_MS,
  );
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.agentText().includes("echo:e2e-mcp-ok"), "MCP result not reported");
});

await step("restart and session/load", async () => {
  await client.request("session/close", { sessionId });
  await client.stop();
  client = new AdapterClient();
  await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  await client.request("session/load", { sessionId, cwd, mcpServers: [] }, 120_000);
  assert(client.updates.some((u) => u.sessionUpdate === "user_message_chunk"), "history not replayed");
  const r = await client.request("session/prompt", { sessionId, prompt: say("What exact word did I ask you to reply with in my first message? One word.") }, TURN_TIMEOUT_MS);
  assert(r.stopReason === "end_turn", `stopReason ${r.stopReason}`);
  assert(client.agentText().includes("PONG"), "context lost across load");
});

if (sessionId) await client.request("session/close", { sessionId }).catch(() => {});
await client.stop();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
