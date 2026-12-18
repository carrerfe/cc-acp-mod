import { expect, test } from "vitest";
import { replayUpdates, summariseTranscript } from "./transcript.js";

// 171: synthetic records Claude Code 2.1.333 writes into a session's JSONL.
// Shapes copied from real transcripts (contents made up).
const line = (o: Record<string, unknown>) => JSON.stringify(o);
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: "user", isSidechain: false, promptId: "p", message: { role: "user", content }, ...extra });
const assistant = (text: string) =>
  line({ type: "assistant", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text }] } });

const SUMMARY = "This session is being continued from a previous conversation that ran out of context. Summary: ...";
const synthetic = [
  // compaction summary (the 171 bubble)
  user(SUMMARY, { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
  // background task notification
  user("<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    { origin: { kind: "task-notification", producer: "session-task", runId: "r1" } }),
  // the same notification from an engine older than the origin field
  user([{ type: "text", text: "<task-notification>\n<task-id>b2</task-id>\n<status>failed</status>\n</task-notification>" }]),
  // skill body injected by the engine
  user([{ type: "text", text: "Base directory for this skill: /tmp/skill" }], { isMeta: true }),
  // transcript-only record without the compaction flag
  user("visible in transcript only", { isVisibleInTranscriptOnly: true }),
  // mode probe (2.1.333 records local commands as system records)
  line({ type: "system", subtype: "local_command", isMeta: false,
    content: "<command-name>/cc-acp-probe-mode</command-name>\n<command-message>cc-acp-probe-mode</command-message>\n<command-args></command-args>" }),
  line({ type: "system", subtype: "local_command", isMeta: false, content: "<local-command-stdout>cc-acp-mod: </local-command-stdout>" }),
  // older engines: the same probe as a user record
  user("<command-name>/cc-acp-probe-mode</command-name>\n<command-message>cc-acp-probe-mode</command-message>\n<command-args></command-args>"),
  user("<local-command-stdout>cc-acp-mod: </local-command-stdout>"),
];

const userTexts = (jsonl: string) =>
  replayUpdates(jsonl).filter((u) => u.sessionUpdate === "user_message_chunk")
    .map((u) => ((u as { content: { text: string } }).content.text));

test("171 replay: synthetic user records never become user bubbles", () => {
  const jsonl = [
    user("first real prompt"),
    assistant("answer one"),
    ...synthetic,
    // a prompt sent by the cc-acp mod on the user's behalf is a real prompt
    user("second real prompt", { origin: { kind: "plugin", name: "cc-acp-mod", asUser: true } }),
    assistant("answer two"),
  ].join("\n");
  expect(userTexts(jsonl)).toEqual(["first real prompt", "second real prompt"]);
});

test("171 title: a compaction summary or task notification is never the first prompt", () => {
  const jsonl = [...synthetic, user("the real first prompt")].join("\n");
  expect(summariseTranscript(jsonl).title).toBe("the real first prompt");
});
