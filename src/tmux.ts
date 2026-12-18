import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { run } from "./process.js";
import { backgroundKeys, type TerminalBackend } from "./terminal-backend.js";

export const TMUX_SOCKET = "cc-acp";

const tmux = (...args: string[]) => run("tmux", ["-L", TMUX_SOCKET, ...args]);

export const sessionName = (sessionId: string) => `cc-acp-${sessionId}`;

const FORWARDED_ENV = /^(ANTHROPIC_|CLAUDE_|CC_ACP_|IS_SANDBOX$|MAX_THINKING_TOKENS$|HOME$|PATH$|XDG_RUNTIME_DIR$|TMPDIR$|LANG$|LC_)/;

export function forwardedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && FORWARDED_ENV.test(key) && !/^CC_ACP_(HOST_|MOD_)/.test(key)) out[key] = value;
  }
  return out;
}

export async function startSession(opts: {
  sessionId: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}): Promise<string> {
  const envArgs = Object.entries(opts.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const { stdout } = await tmux(
    "new-session", "-d", "-P", "-F", "#{session_id}",
    "-s", sessionName(opts.sessionId),
    "-c", opts.cwd,
    "-x", "200", "-y", "50",
    ...envArgs,
    "--", ...opts.argv,
  );
  const target = stdout.trim();
  if (!/^\$\d+$/.test(target)) throw new Error("tmux did not report a session instance");
  return target;
}

export async function pressShiftTab(sessionId: string): Promise<void> {
  await tmux("send-keys", "-t", sessionName(sessionId), "BTab");
}

export async function pressCtrlB(sessionId: string): Promise<void> {
  // send-keys bypasses the tmux prefix
  await tmux("send-keys", "-t", sessionName(sessionId), ...backgroundKeys().tmux);
}

export async function typeCommand(sessionId: string, text: string): Promise<void> {
  const target = sessionName(sessionId);
  await tmux("send-keys", "-t", target, "-l", text);
  await sleep(200);
  await tmux("send-keys", "-t", target, "Enter");
}

export async function killSession(sessionId: string): Promise<void> {
  await tmux("kill-session", "-t", sessionName(sessionId)).catch(() => {});
}

export async function sendEnter(sessionId: string): Promise<void> {
  await tmux("send-keys", "-t", sessionName(sessionId), "Enter");
}

export async function sendEscape(sessionId: string): Promise<void> {
  await tmux("send-keys", "-t", sessionName(sessionId), "Escape");
}

export async function hasSession(sessionId: string): Promise<boolean> {
  return tmux("has-session", "-t", `=${sessionName(sessionId)}`).then(
    () => true,
    () => false,
  );
}

export async function checkTmux(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await run("tmux", ["-V"], { env });
  } catch {
    throw new Error("tmux is required by cc-acp but was not found on PATH");
  }
}

export const tmuxBackend: TerminalBackend = {
  check: checkTmux,
  async claim(sessionId) {
    const running = await hasSession(sessionId);
    const marker = running
      ? await tmux("show-environment", "-t", `=${sessionName(sessionId)}`, "CC_ACP_MCP_CONFIGURED").then(
        ({ stdout }) => stdout.trim(), () => undefined)
      : undefined;
    const port = /^CC_ACP_MCP_CONFIGURED=([1-9]\d{0,4})$/.exec(marker ?? "");
    return {
      running,
      mcpConfigured: marker === "CC_ACP_MCP_CONFIGURED=0" ? false : undefined,
      mcpPort: port && Number(port[1]) <= 65535 ? Number(port[1]) : undefined,
      async start(opts) {
        const instance = randomUUID();
        const target = await startSession({ sessionId, ...opts, env: { ...opts.env, CC_ACP_TMUX_INSTANCE: instance } });
        try {
          await tmux("set-option", "-t", target, "@cc-acp-instance", instance);
        } catch (err) {
          await tmux("kill-session", "-t", target).catch(() => {});
          throw err;
        }
      },
      stop: () => killSession(sessionId),
      release: async () => {},
      enter: () => sendEnter(sessionId),
      confirmsDialogs: true,
      escape: () => sendEscape(sessionId),
      shiftTab: () => pressShiftTab(sessionId),
      ctrlB: () => pressCtrlB(sessionId),
      typeCommand: (text) => typeCommand(sessionId, text),
    };
  },
};
