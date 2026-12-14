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
  shiftTab(): Promise<void>;
  typeCommand(text: string): Promise<void>;
}

export interface TerminalBackend {
  readonly requiresTrustedDirectory?: boolean;
  check(env: NodeJS.ProcessEnv): Promise<void>;
  claim(sessionId: string): Promise<TerminalClaim>;
}
