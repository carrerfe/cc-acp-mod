import type { AskQuestion } from "./ask-user-question.js";

export const PROTOCOL_VERSION = 1;

export interface Hello {
  protocolVersion: number;
  sessionId: string;
  modVersion: string;
  steering?: boolean;
  buffered?: number;
  busy?: boolean;
}

export type Command =
  | { type: "prompt"; text: string }
  | { type: "cancel" }
  /** 166: `id` correlates the Mod's `steer_result`. */
  | { type: "steer"; text: string; id?: string }
  /**
   * 173: `confirmable` says whether the Adapter can confirm `/model`'s
   * mid-conversation dialog (tmux presses Enter; the external backend cannot).
   */
  | { type: "set_model"; id: string; confirmable?: boolean }
  /** 171: report the permission mode without typing anything into the TUI */
  | { type: "probe_mode" }
  | { type: "set_effort"; value: string }
  | { type: "set_fast"; value: string }
  | { type: "question_answer"; requestId: string; answers: Record<string, string> | null };

export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  terminalOnly?: boolean;
}

export type PermissionDecision = "allow_once" | "allow_with_updates" | "reject";

export type TurnReason = "answer" | "aborted" | "max_tokens" | "refusal" | "error";

export type ModEvent =
  | { type: "turn_started"; turnId: string; source?: "prompt" | "native"; reason?: string }
  | { type: "chunk"; kind: "text" | "thinking"; text: string; parentToolUseId?: string }
  | { type: "tool_started"; toolUseId: string; tool: string; input: Record<string, unknown>; parentToolUseId?: string }
  | { type: "tool_finished"; toolUseId: string; isError: boolean; result?: unknown; parentToolUseId?: string }
  | { type: "turn_completed"; reason: TurnReason; backgroundAgents?: number; turnId?: string }
  | { type: "background_agents"; count: number }
  | { type: "model_changed"; id: string }
  /** Outcome of a `set_model` command: the model after `/model <id>` ran, and the command's output. */
  | { type: "model_set_result"; id: string; model?: string; text?: string; failed?: boolean }
  /**
   * 166: outcome of a `steer` command. `injected`: Claude Code accepted the
   * text into the running turn; `promptRequired`: no turn was running, nothing
   * was submitted; `failed`: Claude Code refused it.
   */
  | { type: "steer_result"; id: string; outcome: "injected" | "promptRequired" | "failed"; reason?: string }
  | { type: "config_changed"; option: "effort" | "fast"; value: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; cachedReadTokens?: number; cachedWriteTokens?: number; contextUsed: number; contextSize: number }
  | { type: "title"; title: string }
  | { type: "commands"; commands: SlashCommand[] }
  | { type: "ask_question"; requestId: string; questions: AskQuestion[] }
  | {
      type: "permission_request";
      requestId: string;
      tool: string;
      input: Record<string, unknown>;
      toolUseId?: string;
      suggestions?: unknown[];
    }
  | { type: "mode"; mode: string }
  /** 171: the engine cannot read its mode; the Adapter falls back to the typed probe command */
  | { type: "mode_probe_unavailable" }
  /**
   * 168: Claude Code's permission hook gave up (its 275 s window ran out or the
   * hook process went away); the request can no longer be answered.
   */
  | { type: "permission_closed"; requestId: string };

export const POLL_WINDOW_MS = 20_000;
