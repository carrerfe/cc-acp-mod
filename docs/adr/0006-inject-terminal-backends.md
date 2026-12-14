# Keep tmux as the default and allow explicitly supervised terminal backends

The Adapter owns the ACP connection, but a supervisor may need to keep the
interactive CLI alive independently of it. Keep tmux as the default and inject
an external backend only with an explicitly configured private Unix socket.
The provider owns process lifetime and fences writes by claim generation and
host instance; the Mod still supplies all responses and events (ADR-0003).
The package does not include a provider.

The provider RPC contract is documented in [External terminal backend](../terminal-backend.md).
MCP endpoint continuity is a separate capability (ADR-0007).

If a stopped external session was never persisted by Claude Code, reopen
it with its original UUID rather than asking Claude Code to resume a
missing transcript. A failed history lookup is not proof of absence.
Report recognized startup blockers without interacting with approval dialogs.
Use standard plugin hooks for externally supervised permission requests and
mode probes. If cancellation does not settle, stop the owned host and
require an explicit restart instead of sending more input.
