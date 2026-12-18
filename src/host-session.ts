import { dirname, join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionChannel, waitFor } from "./channel.js";
import type { HostMcpServer } from "./mcp-proxy.js";
import { checkClaudeVersion, trustDirectory } from "./launch.js";
import { socketDir } from "./paths.js";
import { initialModelId } from "./models.js";
import { PROTOCOL_VERSION, type Hello, type ModEvent } from "./protocol.js";
import { readPermissionSettings, resolveModes, type ModeCatalogue } from "./modes.js";
import type { TerminalBackend, TerminalClaim } from "./terminal-backend.js";
import { forwardedEnv, tmuxBackend } from "./tmux.js";
import { findTranscript } from "./transcript.js";

export const MOD_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "mod");

export const MOD_PROBE_FILE = join(MOD_DIR, ".claude-plugin", "plugin.json");
export const MODE_PROBE_COMMAND = "cc-acp-probe-mode";
const STARTUP_TIMEOUT_MS = 60_000;
const REATTACH_TIMEOUT_MS = 15_000;
const BUFFERED_DRAIN_TIMEOUT_MS = 5_000;

export class ModeTracker {
  private readonly waiters: Array<(mode: string | undefined) => void> = [];
  constructor(public current: string) {}

  update(mode: string): boolean {
    const changed = mode !== this.current;
    this.current = mode;
    for (const w of this.waiters.splice(0)) w(mode);
    return changed;
  }

  waitForReport(timeoutMs: number): Promise<string | undefined> {
    return waitFor(this.waiters, timeoutMs, undefined);
  }
}

export interface HostSession {
  sessionId: string;
  channel: SessionChannel;
  steering: boolean;
  modes: ModeCatalogue;
  mode: ModeTracker;
  terminal: TerminalClaim;
}

export async function launchHostSession(opts: {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  env?: NodeJS.ProcessEnv;
  disallowedTools?: string[];
  mcpServers?: Record<string, HostMcpServer>;
  prepareMcp?: (port?: number, relayURL?: string, relaySocket?: string) => Promise<{ servers: Record<string, HostMcpServer>; port: number }>;
  hasMcp?: boolean;
  resume?: boolean;
  forkFrom?: string;
  onEvent: (event: ModEvent, mode: ModeTracker) => void;
  onDisplaced?: () => void;
  startupTimeoutMs?: number;
  reattachTimeoutMs?: number;
  backend?: TerminalBackend;
}): Promise<HostSession> {
  const env = opts.env ?? process.env;
  const executable = env.CLAUDE_CODE_EXECUTABLE || "claude";
  const backend = opts.backend ?? tmuxBackend;
  await backend.check(env);
  await checkClaudeVersion(executable, env);
  await trustDirectory(opts.cwd, env, backend.requiresTrustedDirectory);

  const permissionSettings = await readPermissionSettings(opts.cwd, env);
  if (backend.requiresTrustedDirectory) permissionSettings.push({ permissions: { disableBypassPermissionsMode: "disable" } });
  const modes = resolveModes(permissionSettings, env);
  const mode = new ModeTracker(modes.initialMode);
  const terminal = await backend.claim(opts.sessionId);
  const dir = terminal.channelDirectory ?? socketDir(env);
  const channel = new SessionChannel(join(dir, `${opts.sessionId}.sock`), undefined, opts.sessionId, backend.requiresTrustedDirectory);
  channel.onEvent = (event) => opts.onEvent(event, mode);
  channel.onDisplaced = opts.onDisplaced ?? (() => {});
  let started = false;
  try {
    if (terminal.running && (!opts.resume || opts.forkFrom)) throw new Error("Host already running");
    const wantsMcp = opts.hasMcp || Object.keys(opts.mcpServers ?? {}).length > 0;
    const reclaimPort = terminal.running && env.CC_ACP_STABLE_MCP === "1" ? terminal.mcpPort : undefined;
    if (terminal.running && (terminal.mcpConfigured !== false || wantsMcp)
        && ((!reclaimPort && !terminal.relayURL) || !wantsMcp || !opts.prepareMcp)) {
      throw new Error("Live reclaim with MCP is not supported; close the host before resuming");
    }
    await channel.listen();
    const mcp = await opts.prepareMcp?.(reclaimPort, terminal.relayURL, terminal.relaySocket);
    if (wantsMcp && terminal.relayURL) {
      if (!mcp || !terminal.bindMcp || !terminal.relaySocket) throw new Error("Missing MCP relay binding");
      await terminal.bindMcp(Object.keys(mcp.servers));
    }

    let resume = opts.resume;
    if (backend.requiresTrustedDirectory && !terminal.running && resume && !opts.forkFrom) {
      try {
        resume = !!await findTranscript(opts.sessionId, env, true);
      } catch {
        throw RequestError.internalError(undefined, "Could not verify Claude session history; refusing to start a replacement.");
      }
    }
    const argv = [executable, "--plugin-dir", MOD_DIR, ...sessionArgs({ ...opts, resume })];
    argv.push("--permission-mode", modes.initialMode);
    if (modes.bypassOffered && !backend.requiresTrustedDirectory) argv.push("--allow-dangerously-skip-permissions");
    argv.push(...modelArgs(env));
    argv.push(...mcpArgs(mcp?.servers ?? opts.mcpServers));
    argv.push(...addDirArgs(opts.additionalDirectories));
    if (opts.disallowedTools?.length) argv.push("--disallowed-tools", opts.disallowedTools.join(","));

    let hello: Hello;
    if (terminal.running) {
      hello = await channel.waitForHello(opts.reattachTimeoutMs ?? REATTACH_TIMEOUT_MS);
      await channel.waitForBuffered(BUFFERED_DRAIN_TIMEOUT_MS);
    } else {
      await terminal.start({
        cwd: opts.cwd,
        argv,
        env: {
          ...forwardedEnv(env),
          CC_ACP_SOCKET_DIR: dir,
          CC_ACP_PROBE_FILE: MOD_PROBE_FILE,
          CC_ACP_PROBE_COMMAND: MODE_PROBE_COMMAND,
          CC_ACP_MCP_CONFIGURED: wantsMcp ? String(mcp?.port ?? "legacy") : "0",
        },
      });
      started = true;
      hello = await waitForStartup(channel, terminal, opts.startupTimeoutMs ?? STARTUP_TIMEOUT_MS, wantsMcp);
    }
    if (hello.protocolVersion !== PROTOCOL_VERSION) throw new Error("Mod protocol version skew");
    return { sessionId: opts.sessionId, channel, steering: hello.steering === true, modes, mode, terminal };
  } catch (err) {
    try {
      if (started) await terminal.stop();
    } catch {
      throw RequestError.internalError(undefined, "Claude Code startup failed and the host could not be stopped safely.");
    } finally {
      try {
        await channel.close();
      } finally {
        await terminal.release();
      }
    }
    throw err;
  }
}

async function waitForStartup(channel: SessionChannel, terminal: TerminalClaim, timeout: number, wantsMcp: boolean): Promise<Hello> {
  const abort = new AbortController();
  const hello = channel.waitForHello(timeout, abort.signal);
  const status = terminal.startupStatus?.bind(terminal);
  const inspect = async (check: NonNullable<TerminalClaim["startupStatus"]>): Promise<never> => {
    for (;;) {
      await sleep(250, undefined, { signal: abort.signal });
      const result = await check().catch(() => undefined);
      const issue = result?.startupIssue;
      if (issue === "mcp-approval") {
        throw RequestError.internalError(undefined, "Claude Code is waiting for MCP approval. Review the project MCP configuration interactively as the account that runs Claude Code, then retry. No approval was sent.");
      }
      if (issue === "missing-session") {
        throw RequestError.internalError(undefined, "Claude Code could not resume the requested session. No replacement session was created.");
      }
      if (issue === "interactive-dialog") {
        throw RequestError.internalError(undefined, "Claude Code opened a terminal-only dialog during startup. No approval was sent.");
      }
      if (result?.state === "exited" || result?.state === "absent") {
        throw RequestError.internalError(undefined, "Claude Code exited before the Mod connected. Check startup as the account that runs Claude Code.");
      }
    }
  };
  try {
    return await (status ? Promise.race([hello, inspect(status)]) : hello);
  } catch (err) {
    if (err instanceof RequestError) throw err;
    if (!status) {
      throw new Error(`Host Session failed to start: ${(err as Error).message}. A startup dialog may be blocking Claude Code or the Mod failed to load.`);
    }
    throw RequestError.internalError(undefined, wantsMcp
      ? "Claude Code did not complete startup. Check for an MCP approval or other startup dialog in the project; no dialog was accepted."
      : "Claude Code did not complete startup. Check for an interactive startup dialog or Mod load failure.");
  } finally {
    abort.abort();
  }
}

export function sessionArgs(opts: { sessionId: string; resume?: boolean; forkFrom?: string }): string[] {
  if (opts.forkFrom) return ["--resume", opts.forkFrom, "--fork-session", "--session-id", opts.sessionId];
  return [opts.resume ? "--resume" : "--session-id", opts.sessionId];
}

export function modelArgs(env: NodeJS.ProcessEnv): string[] {
  const id = initialModelId(env);
  return id === "default" ? [] : ["--model", id];
}

export function addDirArgs(dirs: string[] | undefined): string[] {
  return (dirs ?? []).flatMap((dir) => ["--add-dir", dir]);
}

export function mcpArgs(servers: Record<string, HostMcpServer> | undefined): string[] {
  return servers && Object.keys(servers).length ? ["--mcp-config", JSON.stringify({ mcpServers: servers })] : [];
}

const CONFIRM_AFTER_MS = 1_000;
const SET_MODEL_TIMEOUT_MS = 30_000;

/** `/model` mid-conversation opens a confirmation dialog the Mod cannot dismiss, so press Enter until the Mod reports the change. */
export async function switchModel(
  host: { channel: Pick<HostSession["channel"], "send"> },
  id: string,
  changed: Promise<unknown>,
  enter: () => Promise<void>,
  opts: { confirmable?: boolean; escape?: () => Promise<void>; idle?: () => boolean } = {},
): Promise<void> {
  const confirmable = opts.confirmable !== false;
  host.channel.send({ type: "set_model", id, confirmable });
  const deadline = Date.now() + SET_MODEL_TIMEOUT_MS;
  let done = false;
  let failure: unknown;
  void changed.then(
    () => (done = true),
    (err: unknown) => {
      failure = err;
      done = true;
    },
  );
  while (!done && Date.now() < deadline) {
    await sleep(CONFIRM_AFTER_MS);
    if (!done && confirmable) await enter().catch(() => {});
  }
  if (failure) throw failure;
  if (!done) {
    // 173: a `/model` dialog left open would hold every later prompt and
    // command behind it; Escape cancels it (never confirms), and only while
    // no turn runs, where it could interrupt one
    if (opts.idle?.() !== false) await opts.escape?.().catch(() => {});
    throw new Error(`Model did not switch to ${id}`);
  }
}
