import { randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import { claudeLoggedIn, terminalAuthMethods } from "./auth.js";
import { formAnswers, questionForm } from "./ask-user-question.js";
import { McpProxy, type HostMcpServer } from "./mcp-proxy.js";
import { launchHostSession, switchModel, MODE_PROBE_COMMAND, type HostSession, type ModeTracker } from "./host-session.js";
import { claudeSteeringAvailable } from "./launch.js";
import { MODEL_CONFIG_ID, buildModelList, initialModelId, isModelId, modelSatisfies, resolveModelId, type ModelInfo } from "./models.js";
import { switchMode, toAcpModeState } from "./modes.js";
import { SessionAttachments, promptText } from "./prompt-content.js";
import { TaskPlan, bashOutput, diffContent, planEntries, toolInfo } from "./tool-mapping.js";
import { findTranscript, listTranscripts, readTranscript } from "./transcript.js";
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { TerminalBackend } from "./terminal-backend.js";
import type { ModEvent, PermissionDecision, SlashCommand, TurnReason } from "./protocol.js";

export interface UpdateSink {
  sessionUpdate(params: acp.SessionNotification): Promise<void>;
  createElicitation?(params: acp.CreateElicitationRequest): Promise<acp.CreateElicitationResponse>;
  requestPermission?(
    params: acp.RequestPermissionRequest,
    options?: { cancellationSignal?: AbortSignal },
  ): Promise<acp.RequestPermissionResponse>;
}

export type HostLauncher = (opts: {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  env?: NodeJS.ProcessEnv;
  disallowedTools?: string[];
  mcpServers?: Record<string, HostMcpServer>;
  resume?: boolean;
  forkFrom?: string;
  onEvent: (event: ModEvent, mode: ModeTracker) => void;
  onDisplaced?: () => void;
  backend?: TerminalBackend;
  prepareMcp?: (port?: number, relayURL?: string, relaySocket?: string) => Promise<{ servers: Record<string, HostMcpServer>; port: number }>;
  hasMcp?: boolean;
}) => Promise<Pick<HostSession, "sessionId" | "modes" | "mode"> & Partial<Pick<HostSession, "steering" | "terminal">> & { channel: Pick<HostSession["channel"], "send" | "close"> & Partial<Pick<HostSession["channel"], "answerPermission">> }>;

interface QueuedPrompt {
  text: string;
  resolve: (result: PromptOutcome) => void;
  reject: (err: Error) => void;
  cancelRequested: boolean;
}

interface Hold {
  outcome: PromptOutcome;
  count: number;
  turnRunning: boolean;
  cap?: NodeJS.Timeout;
  grace?: NodeJS.Timeout;
}

type PromptOutcome = {
  stopReason: acp.StopReason;
  usage?: acp.Usage;
  _meta?: { cliHostNeedsRestart?: boolean; "_cc-acp/nativeTurnActive"?: false };
};

interface Session {
  mcpProxy: McpProxy;
  /** 171: the engine cannot read its mode, so mode probes are typed into the TUI */
  typedModeProbe?: boolean;
  hold?: Hold;
  host: Awaited<ReturnType<HostLauncher>>;
  queue: QueuedPrompt[];
  intake?: Promise<void>;
  taskPlan: TaskPlan;
  tools: Map<string, { tool: string; input: Record<string, unknown>; startedAt?: number }>;
  /** 105: calls a `_cc-acp/background` request waits on, and their results */
  backgroundWaits?: Map<string, { result?: unknown } | undefined>;
  current?: QueuedPrompt;
  promptTurnId?: string;
  nativeTurnId?: string;
  hostWatch?: NodeJS.Timeout;
  promptStartWatch?: NodeJS.Timeout;
  cancelWatch?: NodeJS.Timeout;
  checkingHost?: boolean;
  stopping?: boolean;
  turnUsage?: acp.Usage;
  models: ModelInfo[];
  currentModel: string;
  modelWaiters: Map<string, (model: string) => void>;
  /** Pending `set_model` outcomes, keyed by the requested id. */
  modelResults: Map<string, (result: { model?: string; text?: string; failed?: boolean }) => void>;
  effort: string;
  fast: string;
  configWaiters: Map<string, () => void>;
  /** 166: pending `steer` commands, keyed by id. */
  steerResults: Map<string, (result: Extract<ModEvent, { type: "steer_result" }>) => void>;
  attachments: SessionAttachments;
  commands?: SlashCommand[];
  pendingPermissions: Map<string, PendingPermission>;
  answeredPermissions: Set<string>;
  drain: () => Promise<void>;
}

interface PendingPermission {
  reject: () => void;
  ask: () => Promise<void>;
}

export const EFFORT_CONFIG_ID = "effort";
export const FAST_CONFIG_ID = "fast";
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const FAST_VALUES = ["off", "on"];
const SET_CONFIG_TIMEOUT_MS = 30_000;
/** 166: below the portal's 10 s `_session/steering` rpc timeout. */
const STEER_TIMEOUT_MS = 8_000;
const CANCEL_GRACE_MS = 3_000;
export const PROMPT_START_TIMEOUT_MS = 30_000;
export const HOLD_CAP_MS = 10 * 60_000;
export const HOLD_GRACE_MS = 5_000;

function addUsage(a: acp.Usage | undefined, b: acp.Usage | undefined): acp.Usage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x?: number | null, y?: number | null) => (x == null && y == null ? undefined : (x ?? 0) + (y ?? 0));
  const cachedReadTokens = sum(a.cachedReadTokens, b.cachedReadTokens);
  const cachedWriteTokens = sum(a.cachedWriteTokens, b.cachedWriteTokens);
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
  };
}

function subagentMeta(parentToolUseId: string | undefined) {
  return parentToolUseId ? { parentToolUseId } : {};
}

function configOptions(session: Session): acp.SessionConfigOption[] {
  return [
    modelOption(session),
    {
      id: EFFORT_CONFIG_ID,
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: session.effort,
      options: EFFORT_LEVELS.map((v) => ({ value: v, name: v })),
    },
    {
      id: FAST_CONFIG_ID,
      name: "Fast mode",
      type: "select",
      currentValue: session.fast,
      options: FAST_VALUES.map((v) => ({ value: v, name: v })),
    },
  ];
}

function modelOption(session: Pick<Session, "models" | "currentModel">): acp.SessionConfigOption {
  return {
    id: MODEL_CONFIG_ID,
    name: "Model",
    category: "model",
    type: "select",
    currentValue: session.currentModel,
    options: session.models.map((m) => ({ value: m.id, name: m.name, description: m.description })),
    // The list is not exhaustive: any id Claude Code accepts can be set
    // (confirmed by the CLI). Clients that validate against `options` should
    // let unlisted values through and show the agent's error instead.
    _meta: { acceptsUnlistedValues: true },
  };
}

/** Advertised in agentCapabilities._meta: `_cc-acp/background` is available. */
export const BACKGROUND_CAPABILITY = "cc-acp/backgroundTasks";
export const BACKGROUND_METHOD = "_cc-acp/background";
const BACKGROUND_CONFIRM_MS = 15_000;
const BACKGROUND_POLL_MS = 100;
// Claude Code arms task:background only once a command has run ~3 s (its
// "(ctrl+b to run in background)" hint, lab 2.1.333): the first press waits
// for that, and a press is never sent once the call has returned (it would
// reach the composer). Bounded re-presses cover a slow repaint.
const BACKGROUND_ARMED_MS = 3_200;
const BACKGROUND_REPRESS_MS = 1_500;
const BACKGROUND_MAX_PRESSES = 3;

const MODE_REPORT_TIMEOUT_MS = 5_000;
const KEY_SETTLE_MS = 150;
const PROBE_DRAIN_MS = 500;

const STOP_REASONS: Partial<Record<TurnReason, acp.StopReason>> = {
  answer: "end_turn",
  aborted: "cancelled",
  max_tokens: "max_tokens",
  refusal: "refusal",
};

function sessionState(session: Session) {
  return {
    modes: toAcpModeState(session.host.modes, session.host.mode.current),
    configOptions: configOptions(session),
    _meta: { steering: { supported: session.host.steering === true } },
  };
}

function availableCommands(commands: SlashCommand[]): acp.AvailableCommand[] {
  return commands
    .filter((c) => !c.terminalOnly)
    .map((c) => ({
      name: c.name,
      description: c.description ?? "",
      ...(c.argumentHint ? { input: { hint: c.argumentHint } } : {}),
    }));
}

/**
 * Whether a tool result is Claude Code's "moved to the background" result
 * (review finding 5: shape, not wording). Claude Code 2.1.333:
 * - Bash after Ctrl+B: `BashOutput` with `backgroundedByUser: true` and a
 *   `backgroundTaskId`;
 * - Agent/subagent: `{ status: "async_launched", agentId }`;
 * - a text result (older hooks): exactly the CLI's own sentence, anchored at
 *   the start, with a task id — never any text that merely mentions it.
 */
export function backgroundedResult(result: unknown): boolean {
  if (typeof result === "string") {
    return /^(Command running in background|Command was manually backgrounded by user) with ID: [A-Za-z0-9_-]+(\.|$)/.test(result);
  }
  if (typeof result !== "object" || result === null || Array.isArray(result)) return false;
  const r = result as Record<string, unknown>;
  if (r.backgroundedByUser === true && typeof r.backgroundTaskId === "string" && r.backgroundTaskId !== "") return true;
  return r.status === "async_launched" && typeof r.agentId === "string" && r.agentId !== "";
}

export class CcAcpAgent {
  private readonly sessions = new Map<string, Session>();
  /** Full model ids Claude Code confirmed in this process; offered to every later session. */
  private readonly learnedModels = new Map<string, ModelInfo>();
  private formElicitation = false;
  private terminalOutput = false;
  private readonly starting = new Set<string>();

  constructor(
    private readonly client: UpdateSink,
    private readonly version: string,
    private readonly launch: HostLauncher = launchHostSession,
    private readonly loggedIn: () => Promise<boolean> = claudeLoggedIn,
    private readonly backend?: TerminalBackend,
    private readonly steeringAvailable: () => Promise<boolean> =
      () => claudeSteeringAvailable(process.env.CLAUDE_CODE_EXECUTABLE || "claude"),
  ) {}

  async initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
    this.terminalOutput = (params.clientCapabilities?._meta as Record<string, unknown> | undefined)?.terminal_output === true;
    this.formElicitation = params.clientCapabilities?.elicitation?.form != null && this.client.createElicitation !== undefined;
    const terminalAuth = (params.clientCapabilities?._meta as Record<string, unknown> | undefined)?.["terminal-auth"] === true;
    const authMethods = terminalAuth && !(await this.loggedIn()) ? terminalAuthMethods() : [];
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      authMethods: authMethods as acp.InitializeResponse["authMethods"],
      agentInfo: { name: "cc-acp", title: "Claude Code (cc-acp)", version: this.version },
      // 166: the portal reads steering from initialize (OpenCode's placement);
      // each session's reply still says whether its own host can steer.
      _meta: { steering: { supported: await this.steeringAvailable() } },
      agentCapabilities: { _meta: { [BACKGROUND_CAPABILITY]: true }, loadSession: true, sessionCapabilities: { fork: {}, list: {}, resume: {}, close: {}, delete: {}, additionalDirectories: {} }, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true } },
    };
  }

  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    const sessionId = randomUUID();
    const session = await this.startSession(sessionId, params.cwd, params.mcpServers, false, undefined, params.additionalDirectories);
    return { sessionId, ...sessionState(session) };;
  }

  async loadSession(params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse> {
    const { sessionId } = params;
    this.checkSessionId(sessionId);
    for (const update of await readTranscript(sessionId, process.env)) await this.client.sessionUpdate({ sessionId, update });
    const live = this.sessions.get(sessionId);
    if (live) live.mcpProxy.setClient(sessionId, params.mcpServers);
    const session = live ?? (await this.startSession(sessionId, params.cwd, params.mcpServers, true, undefined, params.additionalDirectories));
    return this.reattach(session, live);
  }

  async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
    return listTranscripts({ cwd: params.cwd, cursor: params.cursor });
  }

  async resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
    const { sessionId } = params;
    this.checkSessionId(sessionId);
    const live = this.sessions.get(sessionId);
    const session = live ?? (await this.startSession(sessionId, params.cwd, params.mcpServers ?? [], true, undefined, params.additionalDirectories));
    return this.reattach(session, live);
  }

  private async reattach(session: Session, live: Session | undefined) {
    await session.drain();
    if (live) for (const pending of [...live.pendingPermissions.values()]) void pending.ask();
    return sessionState(session);
  }

  async closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
    await this.release(params.sessionId);
    return {};
  }

  async deleteSession(params: acp.DeleteSessionRequest): Promise<acp.DeleteSessionResponse> {
    this.checkSessionId(params.sessionId);
    await this.release(params.sessionId);
    const file = await findTranscript(params.sessionId, process.env);
    if (file) await rm(file, { force: true });
    return {};
  }

  private async release(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    await session.host.terminal?.stop();
    await this.displaced(sessionId);
  }

  async forkSession(params: acp.ForkSessionRequest): Promise<acp.ForkSessionResponse> {
    this.checkSessionId(params.sessionId);
    const sessionId = randomUUID();
    const session = await this.startSession(sessionId, params.cwd, params.mcpServers ?? [], false, params.sessionId, params.additionalDirectories);
    for (const update of await readTranscript(params.sessionId, process.env)) await this.client.sessionUpdate({ sessionId, update });
    return { sessionId, ...sessionState(session) };;
  }

  private checkSessionId(id: string): void {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw acp.RequestError.invalidParams();
  }

  private async startSession(sessionId: string, cwd: string, clientServers: acp.McpServer[], resume: boolean, forkFrom?: string, additionalDirectories?: string[]): Promise<Session> {
    const env = process.env;
    let events: Promise<void> = Promise.resolve();
    const earlyPermissions: ModEvent[] = [];
    const pendingCommands = new Map<string, SlashCommand[]>();
    if (this.starting.has(sessionId)) throw new Error("Session launch already in progress");
    this.starting.add(sessionId);
    const mcpProxy = new McpProxy(cwd);
    const host = await this.launch({
      sessionId,
      cwd,
      additionalDirectories,
      env,
      hasMcp: clientServers.length > 0,
      prepareMcp: async (reclaimPort, relayURL, relaySocket) => {
        if (!clientServers.length) return { port: 0, servers: {} };
        const port = await mcpProxy.start(reclaimPort, relaySocket);
        const servers = mcpProxy.register(sessionId, clientServers.map((s) => s.name), relayURL);
        mcpProxy.setClient(sessionId, clientServers);
        return { port, servers };
      },
      resume,
      forkFrom,
      backend: this.backend,
      disallowedTools: this.formElicitation ? [] : ["AskUserQuestion"],
      onEvent: (event, mode) => {
        if (event.type === "ask_question") return void this.askQuestion(sessionId, event);
        if (event.type === "commands" && !this.sessions.has(sessionId)) return void pendingCommands.set(sessionId, event.commands);
        if (event.type === "permission_request" && !this.sessions.has(sessionId)) return void earlyPermissions.push(event);
        events = events.then(() => this.onEvent(sessionId, event, mode)).catch(() => {});
      },
      onDisplaced: () => void this.displaced(sessionId),
    }).catch(async (err) => {
      await mcpProxy.close();
      throw err;
    }).finally(() => {
      this.starting.delete(sessionId);
    });
    const session: Session = {
      mcpProxy,
      host,
      queue: [],
      taskPlan: new TaskPlan(),
      tools: new Map(),
      models: buildModelList(env, this.learnedModels.values()),
      currentModel: initialModelId(env),
      modelWaiters: new Map(),
      modelResults: new Map(),
      effort: "high",
      fast: "off",
      configWaiters: new Map(),
      steerResults: new Map(),
      attachments: new SessionAttachments(sessionId, env),
      pendingPermissions: new Map(),
      answeredPermissions: new Set(),
      drain: () => events,
    };
    session.commands = pendingCommands.get(sessionId);
    pendingCommands.delete(sessionId);
    this.sessions.set(sessionId, session);
    for (const event of earlyPermissions) events = events.then(() => this.onEvent(sessionId, event, host.mode)).catch(() => {});
    if (session.commands) setTimeout(() => void this.sendCommands(sessionId, session.commands!).catch(() => {}), 0);
    return session;
  }

  async setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    if (params.configId === EFFORT_CONFIG_ID || params.configId === FAST_CONFIG_ID) {
      await this.setEffortOrFast(session, params.configId, String(params.value));
      return { configOptions: configOptions(session) };
    }
    if (params.configId !== MODEL_CONFIG_ID) throw new Error(`Unknown config option ${params.configId}`);
    const id = String(params.value);
    // Any id Claude Code accepts: listed ids switch as before; others go to
    // `/model <id>` and must be confirmed by the CLI (see applyModel).
    const listed = session.models.some((m) => m.id === id);
    if (!listed && !isModelId(id)) throw new acp.RequestError(-32602, `Unknown model ${id}`);
    await this.applyModel(session, id, !listed);
    return { configOptions: configOptions(session) };
  }

  /**
   * `_cc-acp/background`: press Ctrl+B in the CLI, which moves every in-flight
   * foreground Bash command and subagent to the background (the CLI has no
   * per-call variant, so this is not isolated to one call). `toolCallId`
   * names the call the client expects to move; it must be running.
   * Confirmed only by the CLI's own backgrounded result shape for that call
   * (`backgroundedResult`), never by output text that merely mentions the
   * background. `backgrounded` lists the confirmed targets; `alsoBackgrounded`
   * the other running calls the same key press moved.
   */
  async backgroundTool(params: { sessionId: string; toolCallId?: string }): Promise<{ backgrounded: string[]; alsoBackgrounded?: string[] }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, `Unknown session ${params.sessionId}`);
    if (!session.current) throw new acp.RequestError(-32602, "No running turn");
    const running = [...session.tools.keys()];
    const targets = params.toolCallId === undefined ? running : running.filter((id) => id === params.toolCallId);
    if (targets.length === 0) {
      throw new acp.RequestError(-32602, params.toolCallId === undefined
        ? "No running tool call to move to the background"
        : `Tool call ${params.toolCallId} is not running`);
    }
    const terminal = session.host.terminal;
    if (!terminal?.ctrlB) throw new acp.RequestError(-32603, "This Claude Code terminal cannot receive keys");
    const waits = (session.backgroundWaits ??= new Map());
    // watch every running call: the key moves all eligible ones
    for (const id of running) waits.set(id, undefined);
    const stillRunning = () => targets.every((id) => session.tools.has(id));
    try {
      const deadline = Date.now() + BACKGROUND_CONFIRM_MS;
      let presses = 0;
      let nextPress = 0;
      while (Date.now() < deadline && stillRunning()) {
        const startedAt = Math.max(...targets.map((id) => session.tools.get(id)?.startedAt ?? 0));
        if (presses < BACKGROUND_MAX_PRESSES && Date.now() >= Math.max(nextPress, startedAt + BACKGROUND_ARMED_MS)) {
          if (!stillRunning()) break; // re-checked right before writing
          await terminal.ctrlB();
          presses++;
          nextPress = Date.now() + BACKGROUND_REPRESS_MS;
        }
        await sleep(BACKGROUND_POLL_MS);
      }
      const left = targets.filter((id) => !session.tools.has(id));
      if (left.length === 0) throw new acp.RequestError(-32603, "Claude Code did not move the command to the background");
      // a call that returned on its own is not "moved": only the CLI's
      // backgrounded result shape counts
      const moved = left.filter((id) => backgroundedResult(waits.get(id)?.result));
      if (moved.length === 0) {
        throw new acp.RequestError(-32602, presses === 0
          ? "The command finished before it could be moved to the background"
          : "The command finished before Claude Code moved it to the background");
      }
      const also = running.filter((id) => !targets.includes(id) && backgroundedResult(waits.get(id)?.result));
      return { backgrounded: moved, ...(also.length ? { alsoBackgrounded: also } : {}) };
    } finally {
      for (const id of running) waits.delete(id);
    }
  }

  async setSessionModel(params: { sessionId: string; modelId: string }): Promise<Record<string, never>> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw acp.RequestError.invalidParams(undefined, `Unknown session ${params.sessionId}`);
    const listedId = resolveModelId(session.models, params.modelId);
    const id = listedId ?? (isModelId(params.modelId) ? params.modelId : undefined);
    if (!id) throw acp.RequestError.invalidParams(undefined, `Unknown model ${params.modelId}`);
    await this.applyModel(session, id, !listedId);
    return {};
  }

  /**
   * The switch succeeds only when the model Claude Code is on afterwards is
   * the requested one (`modelSatisfies`: same id, a `[1m]`-style suffix, or a
   * proven alias target), and never when `/model` itself failed. The Mod's
   * `model_set_result` reports the effective model and `/model`'s output, so
   * a refused id fails fast with Claude Code's own message.
   * `strict`: the id is not in the offered list (only Claude Code can say
   * whether it is valid), so an early `model_changed` does not count — only
   * the result report does. A listed id may also be confirmed by a
   * `model_changed` that satisfies it.
   */
  private async applyModel(session: Session, id: string, strict = false): Promise<void> {
    if (id === session.currentModel) return;
    this.requireExternalIdle(session);
    const ok = (model: string | undefined) => modelSatisfies(id, model, process.env);
    const changed = new Promise<void>((resolve, reject) => {
      if (!strict && id !== "default") session.modelWaiters.set(id, (model) => { if (ok(model)) resolve(); });
      session.modelResults.set(id, ({ model, text, failed }) => {
        if (!failed && ok(model)) return resolve();
        const now = model ? ` (still ${model})` : "";
        // a RequestError keeps the text in `message` (a plain Error would
        // reach the client as a bare "Internal error")
        reject(new acp.RequestError(-32602, `Claude Code did not switch to model ${id}${now}${text ? `: ${text}` : ""}`));
      });
    });
    try {
      const terminal = session.host.terminal;
      await switchModel(session.host, id, changed, async () => { await terminal?.enter(); }, {
        confirmable: terminal?.confirmsDialogs !== false,
        escape: terminal?.escape ? () => terminal.escape!() : undefined,
        idle: () => session.current === undefined && session.nativeTurnId === undefined,
      });
    } finally {
      session.modelWaiters.delete(id);
      session.modelResults.delete(id);
    }
  }

  private async setEffortOrFast(session: Session, option: "effort" | "fast", value: string): Promise<void> {
    const allowed = option === "effort" ? EFFORT_LEVELS : FAST_VALUES;
    if (!allowed.includes(value)) throw new Error(`Unknown ${option} value ${value}`);
    if (value === session[option]) return;
    this.requireExternalIdle(session);
    const key = `${option}:${value}`;
    let timer: NodeJS.Timeout | undefined;
    const applied = new Promise<void>((resolve, reject) => {
      session.configWaiters.set(key, resolve);
      timer = setTimeout(() => reject(new Error(`${option} did not change to ${value}`)), SET_CONFIG_TIMEOUT_MS);
    });
    try {
      session.host.channel.send(option === "effort" ? { type: "set_effort", value } : { type: "set_fast", value });
      await applied;
    } finally {
      clearTimeout(timer);
      session.configWaiters.delete(key);
    }
  }

  /**
   * `_session/steering` (the OpenCode extension the portal speaks): the reply is
   * `{ outcome: "injected" }` once Claude Code took the text into the running
   * turn, or `{ outcome: "promptRequired", reason: "noRunningTurn" }` when no
   * turn runs, so the client sends a normal prompt instead and nothing is lost.
   */
  async steer(params: { sessionId: string; prompt: acp.ContentBlock[] }): Promise<{ outcome: "injected" | "promptRequired"; reason?: string }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    if (!session.host.steering) throw acp.RequestError.methodNotFound("_session/steering");
    if (!session.current) return { outcome: "promptRequired", reason: "noRunningTurn" };
    const converted = promptText(params.prompt, session.attachments);
    const text = typeof converted === "string" ? converted : await converted;
    const id = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const result = new Promise<Extract<ModEvent, { type: "steer_result" }>>((resolve, reject) => {
      session.steerResults.set(id, resolve);
      timer = setTimeout(() => reject(new Error("Claude Code did not confirm the steering message")), STEER_TIMEOUT_MS);
    });
    try {
      session.host.channel.send({ type: "steer", text, id });
      const r = await result;
      if (r.outcome === "injected") return { outcome: "injected" };
      if (r.outcome === "promptRequired") return { outcome: "promptRequired", reason: r.reason ?? "noRunningTurn" };
      throw new acp.RequestError(-32603, `Claude Code refused the steering message${r.reason ? `: ${r.reason}` : ""}`);
    } finally {
      clearTimeout(timer);
      session.steerResults.delete(id);
    }
  }


  async setSessionMode(params: acp.SetSessionModeRequest): Promise<acp.SetSessionModeResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    this.requireExternalIdle(session);
    const { host } = session;
    if (!host.modes.availableModes.some((m) => m === params.modeId)) {
      throw new Error(`Mode "${params.modeId}" is not available for this session`);
    }
    await switchMode({
      target: params.modeId,
      current: () => host.mode.current,
      pressShiftTab: async () => { await host.terminal?.shiftTab(); },
      waitForChange: async () => {
        await sleep(KEY_SETTLE_MS);
        const report = host.mode.waitForReport(MODE_REPORT_TIMEOUT_MS);
        // 171: ask the mod over the control channel: nothing is typed into the
        // TUI or recorded in the transcript. Engines that cannot read their
        // mode answer mode_probe_unavailable and get the typed probe instead.
        const typed = session.typedModeProbe === true;
        if (typed) await this.typeModeProbe(session);
        else host.channel.send({ type: "probe_mode" });
        const mode = await report;
        if (typed || session.typedModeProbe) await sleep(PROBE_DRAIN_MS);
        return mode;
      },
    });
    return {};
  }

  async prompt(params: acp.PromptRequest, signal?: AbortSignal): Promise<acp.PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error(`Unknown session ${params.sessionId}`);
    const requirePromptable = () => {
      if (session.stopping) throw acp.RequestError.internalError({ errorKind: "cli_host_needs_restart" }, "Claude host stopped or blocked. Restart this chat before sending another prompt.");
    };
    requirePromptable();
    const converted = promptText(params.prompt, session.attachments);
    const text = typeof converted === "string" && !session.intake ? converted : await this.afterIntake(session, converted);
    requirePromptable();
    return await new Promise<PromptOutcome>((resolve, reject) => {
      const entry: QueuedPrompt = { text, resolve, reject, cancelRequested: false };
      session.queue.push(entry);
      signal?.addEventListener("abort", () => this.cancelPrompt(session, entry), { once: true });
      this.startNext(session);
    });
  }

  private afterIntake(session: Session, converted: string | Promise<string>): Promise<string> {
    const ready = Promise.all([converted, session.intake]).then(([text]) => text);
    const intake = ready.then(() => {}, () => {});
    session.intake = intake;
    void intake.then(() => {
      if (session.intake === intake) session.intake = undefined;
    });
    return ready;
  }

  async cancel(params: { sessionId: string }): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    if (session?.current) this.cancelPrompt(session, session.current);
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(async (s) => {
      this.clearTurnWatch(s);
      this.clearHold(s);
      await s.host.channel.close();
      await s.host.terminal?.release();
      await s.mcpProxy.close();
      await s.attachments.cleanup();
    }));
    this.sessions.clear();
  }

  private startNext(session: Session): void {
    if (session.current || session.stopping) return;
    const next = session.queue.shift();
    if (!next) return;
    session.current = next;
    session.promptTurnId = undefined;
    session.promptStartWatch = setTimeout(() => {
      if (session.current !== next || session.promptTurnId !== undefined || session.hold) return;
      // The Mod may still consume this submission. Fence the queue instead of
      // sending a new prompt whose completion could be confused with this one.
      void this.stopBlockedTurn(session,
        "Claude Code did not report a matching turn for this prompt. It may have run. Restart this chat before retrying.",
        false, false);
    }, PROMPT_START_TIMEOUT_MS).unref();
    session.host.channel.send({ type: "prompt", text: next.text });
    const terminal = session.host.terminal;
    if (terminal?.startupStatus) {
      session.hostWatch = setInterval(() => {
        if (session.checkingHost || session.current !== next || session.stopping) return;
        session.checkingHost = true;
        void terminal.startupStatus!().then((status) => {
          if (session.current !== next || session.stopping) return;
          // PTY classifications are historical hints, not evidence of a
          // currently blocked host, even after an ACP permission closes.
          if (status.state === "exited" || status.state === "absent") {
            void this.stopBlockedTurn(session, "Claude Code exited before the turn finished. Restart this chat to resume.");
          }
        }).catch(() => {}).finally(() => { session.checkingHost = false; });
      }, 500);
      session.hostWatch.unref();
    }
  }

  private requireExternalIdle(session: Session): void {
    if (session.host.terminal?.startupStatus && (session.current || session.stopping)) {
      throw acp.RequestError.internalError(undefined, "Claude Code is busy or blocked. Stop the turn or restart the chat before changing settings.");
    }
  }

  private clearTurnWatch(session: Session): void {
    clearInterval(session.hostWatch);
    clearTimeout(session.cancelWatch);
    clearTimeout(session.promptStartWatch);
    session.hostWatch = session.cancelWatch = session.promptStartWatch = undefined;
  }

  private async stopBlockedTurn(session: Session, message: string, cancel = false, stopHost = true): Promise<void> {
    if (session.stopping) return;
    session.stopping = true;
    const current = session.current;
    session.current = undefined;
    this.clearTurnWatch(session);
    this.clearHold(session);
    for (const pending of [...session.pendingPermissions.values()]) pending.reject();
    const queued = session.queue.splice(0);
    let stopped = false;
    try {
      if (stopHost) {
        await session.host.terminal!.stop();
        stopped = true;
      }
    } catch {}
    const error = acp.RequestError.internalError({ errorKind: "cli_host_needs_restart" }, stopped || !stopHost ? message : "Claude Code did not respond and its exit could not be verified. Use Restart before retrying.");
    for (const toolCallId of session.tools.keys()) {
      void this.client.sessionUpdate({
        sessionId: session.host.sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId, status: "failed" },
      }).catch(() => {});
    }
    session.tools.clear();
    if (cancel && stopped) current?.resolve({ stopReason: "cancelled", _meta: { cliHostNeedsRestart: true } });
    else current?.reject(error);
    for (const prompt of queued) prompt.reject(error);
  }

  private cancelPrompt(session: Session, entry: QueuedPrompt): void {
    if (entry === session.current) {
      if (entry.cancelRequested) return;
      entry.cancelRequested = true;
      for (const pending of [...session.pendingPermissions.values()]) pending.reject();
      session.host.channel.send({ type: "cancel" });
      if (session.host.terminal?.startupStatus) {
        session.cancelWatch = setTimeout(() => {
          if (session.current === entry) {
            void this.stopBlockedTurn(session, "Claude Code was stopped. Restart this chat before sending another prompt.", true);
          }
        }, CANCEL_GRACE_MS);
        session.cancelWatch.unref();
      } else if (session.hold) {
        this.settleHold(session, { stopReason: "cancelled" });
      }
      return;
    }
    const index = session.queue.indexOf(entry);
    if (index === -1) return;
    session.queue.splice(index, 1);
    entry.resolve({ stopReason: "cancelled" });
  }

  private clearHold(session: Session): void {
    if (!session.hold) return;
    clearTimeout(session.hold.cap);
    clearTimeout(session.hold.grace);
    session.hold = undefined;
  }

  private settleHold(session: Session, outcome?: PromptOutcome): void {
    const hold = session.hold;
    const done = session.current;
    this.clearHold(session);
    this.clearTurnWatch(session);
    session.current = undefined;
    if (done && hold) done.resolve(outcome ?? hold.outcome);
    this.startNext(session);
  }

  private armHoldCap(session: Session): void {
    const hold = session.hold;
    if (!hold) return;
    clearTimeout(hold.cap);
    hold.cap = setTimeout(() => this.settleHold(session, { ...hold.outcome, stopReason: "end_turn" }), HOLD_CAP_MS);
    hold.cap.unref?.();
  }

  private async askQuestion(sessionId: string, event: Extract<ModEvent, { type: "ask_question" }>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    let answers: Record<string, string> | null = null;
    if (this.formElicitation) {
      try {
        const res = await this.client.createElicitation!({
          mode: "form",
          sessionId,
          message: "Claude has a question",
          requestedSchema: questionForm(event.questions),
        });
        if (res.action === "accept") answers = formAnswers(event.questions, res.content as Record<string, unknown> | null | undefined);
      } catch {}
    }
    session.host.channel.send({ type: "question_answer", requestId: event.requestId, answers });
  }

  private sendCommands(sessionId: string, commands: SlashCommand[]): Promise<void> {
    return this.client.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands: availableCommands(commands) },
    });
  }

  private async bridgePermission(
    sessionId: string,
    session: Session,
    event: Extract<ModEvent, { type: "permission_request" }>,
  ): Promise<void> {
    if (session.pendingPermissions.has(event.requestId) || session.answeredPermissions.has(event.requestId)) return;
    let answered = false;
    // 168: aborting sends $/cancel_request, so a Client never keeps showing a
    // request this adapter has already settled (turn cancelled or ended, host
    // stopped, hook timed out); a late Client answer is then ignored
    const withdraw = new AbortController();
    const answer = (decision: PermissionDecision, fromClient = false) => {
      if (answered) return;
      answered = true;
      session.pendingPermissions.delete(event.requestId);
      session.answeredPermissions.add(event.requestId);
      session.host.channel.answerPermission?.(event.requestId, decision);
      if (!fromClient) withdraw.abort();
    };
    const ask = async () => {
      if (!this.client.requestPermission) return answer("reject");
      if (answered) return;
      const toolCallId = event.toolUseId ?? event.requestId;
      try {
        const res = await this.client.requestPermission({
          sessionId,
          toolCall: { toolCallId, ...toolInfo(event.tool, event.input), rawInput: event.input },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow-with-updates", name: "Always allow", kind: "allow_always" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        }, { cancellationSignal: withdraw.signal });
        const optionId = res.outcome.outcome === "selected" ? res.outcome.optionId : undefined;
        answer(optionId === "allow-once" ? "allow_once" : optionId === "allow-with-updates" ? "allow_with_updates" : "reject", true);
      } catch {
      }
    };
    session.pendingPermissions.set(event.requestId, { reject: () => answer("reject"), ask });
    if (session.current?.cancelRequested || session.stopping) {
      answer("reject");
      return;
    }
    await ask();
  }

  private async displaced(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.clearTurnWatch(session);
    await session.mcpProxy.close();
    const error = new Error("Session taken over by another Adapter");
    const prompts = [...(session.current ? [session.current] : []), ...session.queue.splice(0)];
    session.current = undefined;
    this.clearHold(session);
    for (const prompt of prompts) prompt.reject(error);
    await session.host.channel.close().catch(() => {});
    await session.host.terminal?.release();
    await session.attachments.cleanup();
  }

  private async typeModeProbe(session: Session): Promise<void> {
    await session.host.terminal?.typeCommand(`/${MODE_PROBE_COMMAND}`);
  }

  private async onEvent(sessionId: string, event: ModEvent, mode: ModeTracker): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session?.hold) this.armHoldCap(session);
    if (event.type === "mode_probe_unavailable") {
      if (session) {
        session.typedModeProbe = true;
        await this.typeModeProbe(session);
      }
    } else if (event.type === "mode") {
      if (mode.update(event.mode)) {
        await this.client.sessionUpdate({
          sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: event.mode },
        });
      }
    } else if (event.type === "chunk") {
      await this.client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: event.kind === "thinking" ? "agent_thought_chunk" : "agent_message_chunk",
          content: { type: "text", text: event.text },
          ...(event.parentToolUseId ? { _meta: { claudeCode: subagentMeta(event.parentToolUseId) } } : {}),
        },
      });
    } else if (event.type === "model_changed" && session) {
      for (const check of session.modelWaiters.values()) check(event.id);
      if (event.id === session.currentModel) return;
      session.currentModel = event.id;
      if (!session.models.some((m) => m.id === event.id)) session.models.push({ id: event.id, name: event.id });
      if (!this.learnedModels.has(event.id) && isModelId(event.id)) this.learnedModels.set(event.id, { id: event.id, name: event.id });
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: configOptions(session) },
      });
    } else if (event.type === "model_set_result" && session) {
      session.modelResults.get(event.id)?.({ model: event.model, text: event.text, failed: event.failed });
    } else if (event.type === "permission_closed" && session) {
      session.pendingPermissions.get(event.requestId)?.reject();
    } else if (event.type === "steer_result" && session) {
      session.steerResults.get(event.id)?.(event);
    } else if (event.type === "config_changed" && session) {
      session[event.option] = event.value;
      session.configWaiters.get(`${event.option}:${event.value}`)?.();
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: configOptions(session) },
      });
    } else if (event.type === "usage" && session) {
      session.turnUsage = {
        totalTokens: event.inputTokens + event.outputTokens + (event.cachedReadTokens ?? 0) + (event.cachedWriteTokens ?? 0),
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        ...(event.cachedReadTokens !== undefined ? { cachedReadTokens: event.cachedReadTokens } : {}),
        ...(event.cachedWriteTokens !== undefined ? { cachedWriteTokens: event.cachedWriteTokens } : {}),
      };
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "usage_update", used: event.contextUsed, size: event.contextSize },
      });
    } else if (event.type === "commands" && session) {
      session.commands = event.commands;
      await this.sendCommands(sessionId, event.commands);
    } else if (event.type === "title") {
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "session_info_update", title: event.title, updatedAt: new Date().toISOString() },
      });
    } else if (event.type === "permission_request" && session) {
      void this.bridgePermission(sessionId, session, event);
    } else if (event.type === "tool_started") {
      session?.tools.set(event.toolUseId, { tool: event.tool, input: event.input, startedAt: Date.now() });
      const info = toolInfo(event.tool, event.input);
      const bashTerminal = event.tool === "Bash" && this.terminalOutput;
      const content = bashTerminal ? [{ type: "terminal" as const, terminalId: event.toolUseId }] : diffContent(event.tool, event.input);
      await this.client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: event.toolUseId,
          status: "pending",
          rawInput: event.input,
          _meta: { claudeCode: { toolName: event.tool, ...subagentMeta(event.parentToolUseId) }, ...(bashTerminal ? { terminal_info: { terminal_id: event.toolUseId } } : {}) },
          ...(content ? { content } : {}),
          ...info,
        },
      });
      await this.client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: event.toolUseId, status: "in_progress" },
      });
      const entries = event.parentToolUseId ? undefined : planEntries(event.tool, event.input);
      if (entries) await this.client.sessionUpdate({ sessionId, update: { sessionUpdate: "plan", entries } });
    } else if (event.type === "tool_finished") {
      const started = session?.tools.get(event.toolUseId);
      const out = started?.tool === "Bash" && event.result !== undefined ? bashOutput(event.result) : undefined;
      const terminal = out && this.terminalOutput;
      await this.client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolUseId,
          status: event.isError ? "failed" : "completed",
          ...(out && !terminal && out.text ? { content: [{ type: "content", content: { type: "text", text: `\`\`\`console\n${out.text.trimEnd()}\n\`\`\`` } }] } : {}),
          ...(event.parentToolUseId && !terminal ? { _meta: { claudeCode: subagentMeta(event.parentToolUseId) } } : {}),
          ...(terminal
            ? {
                _meta: {
                  ...(event.parentToolUseId ? { claudeCode: subagentMeta(event.parentToolUseId) } : {}),
                  terminal_output: { terminal_id: event.toolUseId, data: out.text },
                  terminal_exit: { terminal_id: event.toolUseId, exit_code: out.exitCode ?? (event.isError ? 1 : 0), signal: null },
                },
              }
            : {}),
        },
      });
      if (session?.backgroundWaits?.has(event.toolUseId)) {
        session.backgroundWaits.set(event.toolUseId, { result: event.isError ? undefined : event.result });
      }
      session?.tools.delete(event.toolUseId);
      const entries = started && !event.isError && !event.parentToolUseId ? session?.taskPlan.apply(started.tool, started.input, event.result) : undefined;
      if (entries) await this.client.sessionUpdate({ sessionId, update: { sessionUpdate: "plan", entries } });
    } else if (event.type === "turn_started" && session) {
      if (event.source === "native" || (event.source === "prompt" && !session.current)) {
        session.nativeTurnId = event.turnId;
        await this.client.sessionUpdate({
          sessionId,
          update: { sessionUpdate: "session_info_update",
            _meta: { "_cc-acp/turn": { state: "started", turnId: event.turnId, reason: event.reason } } },
        });
      } else {
        if (event.source === "prompt") session.nativeTurnId = undefined;
        session.promptTurnId = event.turnId;
        clearTimeout(session.promptStartWatch);
        session.promptStartWatch = undefined;
      }
      if (session.hold) {
        session.hold.turnRunning = true;
        clearTimeout(session.hold.grace);
      }
    } else if (event.type === "background_agents" && session?.hold) {
      session.hold.count = event.count;
      if (event.count === 0 && !session.hold.turnRunning) {
        clearTimeout(session.hold.grace);
        const held = session.hold;
        held.grace = setTimeout(() => {
          if (session.hold === held && !held.turnRunning) this.settleHold(session);
        }, HOLD_GRACE_MS);
      }
    } else if (event.type === "turn_completed" && session) {
      if (event.turnId !== undefined && event.turnId === session.nativeTurnId) {
        session.nativeTurnId = undefined;
        await this.client.sessionUpdate({
          sessionId,
          update: { sessionUpdate: "session_info_update",
            _meta: { "_cc-acp/turn": { state: "ended", turnId: event.turnId, stopReason: STOP_REASONS[event.reason] ?? "error" } } },
        });
        if (!session.hold) {
          session.turnUsage = undefined;
          return;
        }
      } else if (event.turnId !== undefined && event.turnId !== session.promptTurnId) {
        return;
      }
      if (!session.current) return;
      const nativeTurnSettled = event.turnId !== undefined &&
        event.turnId === session.promptTurnId && session.nativeTurnId === undefined;
      session.promptTurnId = undefined;
      const done = session.current;
      clearTimeout(session.promptStartWatch);
      session.promptStartWatch = undefined;
      for (const pending of [...session.pendingPermissions.values()]) pending.reject();
      const stopReason = done.cancelRequested && event.reason !== "error" ? "cancelled" : STOP_REASONS[event.reason];
      const turnUsage = session.turnUsage;
      session.turnUsage = undefined;
      const usage = addUsage(session.hold?.outcome.usage, turnUsage);
      const count = event.backgroundAgents ?? 0;
      if (stopReason === "end_turn" && count > 0) {
        const hold = session.hold ?? { outcome: { stopReason }, count, turnRunning: false };
        clearTimeout(hold.grace);
        hold.outcome = { stopReason, ...(usage ? { usage } : {}) };
        hold.count = count;
        hold.turnRunning = false;
        session.hold = hold;
        this.armHoldCap(session);
        return;
      }
      this.clearHold(session);
      this.clearTurnWatch(session);
      session.current = undefined;
      if (stopReason) done.resolve({
        stopReason, ...(usage ? { usage } : {}),
        ...(nativeTurnSettled ? { _meta: { "_cc-acp/nativeTurnActive": false } } : {}),
      });
      else done.reject(new Error(`Turn ended with ${event.reason}`));
      this.startNext(session);
    }
  }
}
