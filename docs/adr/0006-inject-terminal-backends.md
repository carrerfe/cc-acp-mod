# Keep tmux as the default and allow explicitly supervised terminal backends

The Adapter owns the ACP connection, but a supervisor may need to keep the
interactive CLI alive independently of it. Keep tmux as the default and inject
an external backend only with an explicitly configured private Unix socket.
The provider owns process lifetime and fences writes by claim generation and
host instance; the Mod still supplies all responses and events (ADR-0003).
The package does not include a provider.

MCP remains proxied by the Adapter (ADR-0004). Live reclaim with MCP requires
the same endpoints and route names; a provider can supply a stable loopback
relay and rebind it to the replacement Adapter's private generation socket.
Without that capability, the external backend refuses live MCP reclaim rather
than starting a duplicate host or silently changing its endpoints.
