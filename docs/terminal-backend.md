# External terminal backend (experimental, v1)

The default is tmux. To use an external provider, the supervisor sets
`CC_ACP_HOST_SOCKET` (absolute path) and `CC_ACP_HOST_OWNER` (adapter-specific
bearer credential). The socket and its immediate parent must be private to,
and owned by, the adapter account. Use one directory per chat. The stable
Mod listener is in its `mod` subdirectory. The external mode requires
existing Claude cwd trust; it does not create trust or offer bypass mode.

The adapter sends one JSON-RPC 2.0 request per HTTP `POST /rpc`, with a
unique `id` and parameters `version`, `requestId`, and `sessionId`.
Additional parameters by method:

| Method | Parameters and result |
| --- | --- |
| `host/claim` | Returns `version`, `generation`, `state` (`absent`, `running`, or `exited`), and the current `hostId` when running. `mcpConfigured: false` must be explicit for a live non-MCP reclaim. A provider with an MCP relay may return `relayURL`. |
| `host/start` | `generation`, `executable`, `argv` (excluding executable), `cwd`, filtered `env`, `cols`, `rows`; returns `hostId`. |
| `host/status` | `generation`, `hostId`; returns `state` and optionally `startupIssue` (`mcp-approval`, `missing-session`, or `interactive-dialog`). The last classification can also be reported during a turn. |
| `host/write` | `generation`, `hostId`, `data` (base64); acknowledges the raw write. |
| `host/stop` | `generation`, `hostId`; waits for writer exit. |
| `host/mcp` | `generation`, sorted `names`; binds the provider's stable loopback relay to the adapter's generation-specific Unix socket. |
| `host/release` | `generation` and `hostId` if known; preserves the host. |

Complete replies use HTTP 200. RPC codes `-32001` through `-32006` are busy,
stale, unavailable, version mismatch, denied, and uncertain outcome. Frames
are limited to 64 KiB and writes to 16 KiB. There are no automatic retries
after ambiguous I/O. The provider must independently enforce peer UID, chat
and native UUID, supervisor-confirmed process lifetime, generation, and
instance checks. The adapter claims before any Mod socket rebind and does
not kill a surviving host on a failed attach. The package does not supply
the provider; its test fixture is not a production server.

The provider injects `CC_ACP_MOD_CONTROL_SOCKET` and `CC_ACP_MOD_HOST_ID`
into the host, not the adapter's owner credential. This separate narrow
endpoint accepts only `mod/escape` and `mod/reap` with `version`,
`sessionId`, `requestId`, and `hostId`. The provider must validate instance
identity and current ownership and independently enforce idle/unowned
conditions before reap. No generic write or lifecycle RPC goes to the Mod.
The tmux backend implements the equivalent callbacks using a per-instance
option and exact tmux target. External model confirmations do not send blind
Enter.

## Reopening a stopped session

When reopening an external session, the Adapter uses `--resume` if a
transcript exists. If it can verify there is no transcript, it starts
Claude Code with `--session-id` and the original UUID. If the lookup
fails, it reports the error rather than assuming the session is empty.
Live reclaim does not relaunch the CLI.

If the provider reports a startup blocker before the Mod connects, the
Adapter reports it to the Client. It never approves an MCP startup
dialog automatically.

## Permissions and cancellation

External hosts forward standard `PermissionRequest` hooks over the private,
session-bound Adapter socket. This works when Claude Code's guard suppresses
user Mod `classic.*` handlers and does not change any `PreToolUse` decisions.
`AskUserQuestion` remains on its dedicated elicitation path. A `PostToolUse`
hook reports permission mode only for the configured Read probe.

The Adapter tries normal cancellation first. If the turn has not settled
after three seconds, it stops the claimed host and tells the Client that a
restart is required. During a turn, PTY dialog classifications are diagnostic
hints only: they can outlive the rendered dialog or match ordinary output.
The Adapter fails an active turn if the provider confirms the host exited,
but does not stop a running host based on a text match or silence. Use the
Client's Stop action if a terminal-only interaction cannot be resolved.
No terminal prompt is auto-approved and queued input is not sent to a
stopped host.

## MCP reclaim

Reclaim with MCP is refused by default. The lab-only
`CC_ACP_STABLE_MCP=1` enables the tmux path: the adapter binds its session's
original loopback port or fails instead of substituting a new one. There is
no listener while the adapter is dead; the unchanged Claude CLI can reach
the replacement once it has reclaimed. Supply the same MCP names on reclaim.

External providers can opt in by returning a stable relay URL in the form
`http://127.0.0.1:<port>/<48 lowercase hex digits>`. The adapter listens on
`mcp-<generation>.sock` beside the provider socket, registers the client
routes there, then calls `host/mcp` with the sorted route names. The
provider owns the stable URL and must fence stale generations and reject
route changes on a live host. Without that relay, live external MCP
reclaim is refused.

On an approved isolated subscription lab, with paid fallback disabled and
the private tmux wrapper on `PATH`, run
`CC_ACP_SUBSCRIPTION_LAB=1 node e2e/run.mjs --mcp-reclaim-only` after building.
It issues two turns and checks the same pane after adapter-only `SIGKILL`
and synthetic fixture generations A then B. If the lab's security plugin
intercepts the ACP permission, approve only the identified fixture call
once in that lab pane. Do not turn off the security plugin or bypass mode.
