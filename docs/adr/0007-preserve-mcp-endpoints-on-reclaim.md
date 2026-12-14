# Preserve the Host Session's MCP endpoints across live reclaim

A running Host Session keeps the MCP URLs it was launched with (ADR-0004).
Do not substitute new URLs on Reattach. The experimental tmux path can
rebind the original loopback port; it fails if that port is unavailable.
An external Host Provider can instead own a stable loopback relay and
bind its routes to the replacement Adapter's private generation socket.
The provider fences stale generations and is responsible for rejecting
incompatible route names.

Without a supported continuity path, refuse live MCP reclaim without
stopping the existing Host Session. Endpoint continuity does not promise
delivery while the Adapter is down or replay of interrupted MCP requests.
