export interface TerminalStart {
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}

export interface TerminalClaim {
  readonly running: boolean;
  readonly mcpConfigured?: boolean;
  readonly mcpPort?: number;
  readonly channelDirectory?: string;
  readonly relayURL?: string;
  readonly relaySocket?: string;
  bindMcp?(names: string[]): Promise<void>;
  startupStatus?(): Promise<{ state: string; startupIssue?: string }>;
  start(opts: TerminalStart): Promise<void>;
  stop(): Promise<void>;
  release(): Promise<void>;
  enter(): Promise<void>;
  /**
   * 173: whether `enter()` can confirm `/model`'s mid-conversation dialog
   * (false: the backend refuses to press Enter into a dialog it cannot see).
   */
  readonly confirmsDialogs?: boolean;
  /** 173: dismiss an open dialog (a timed-out `/model` must not block the chat). */
  escape?(): Promise<void>;
  shiftTab(): Promise<void>;
  /**
   * Claude Code's `task:background` (moves its in-flight foreground Bash
   * commands and subagents to the background): Ctrl+B, or the chord
   * Ctrl+X Ctrl+B when CLAUDE_CODE_KB_COHESION_FIXES disables the single key
   * (2.1.333 Task keybindings). Only sent while a call is running and armed.
   */
  ctrlB?(): Promise<void>;
  typeCommand(text: string): Promise<void>;
}

export interface TerminalBackend {
  readonly requiresTrustedDirectory?: boolean;
  check(env: NodeJS.ProcessEnv): Promise<void>;
  claim(sessionId: string): Promise<TerminalClaim>;
}

/** 105: the bytes / tmux keys for Claude Code's task:background. */
export function backgroundKeys(env: NodeJS.ProcessEnv = process.env): { bytes: Buffer; tmux: string[] } {
  return env.CLAUDE_CODE_KB_COHESION_FIXES
    ? { bytes: Buffer.from("\x18\x02"), tmux: ["C-x", "C-b"] }
    : { bytes: Buffer.from("\x02"), tmux: ["C-b"] };
}
