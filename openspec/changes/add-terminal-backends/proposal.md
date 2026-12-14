# Change: Add pluggable Terminal Backends

## Why

Supervisors need to retain an interactive Host Session across Adapter
replacement without relying on tmux to own the process.

## What Changes

- Keep tmux as the default and add an opt-in external Host Provider.
- Fence provider operations by claim generation and host instance.
- Preserve live MCP endpoints only when the backend supports continuity.

## Impact

- Affected specs: `host-session`, `mcp-proxy`
- No change to ACP client configuration or package identity.
