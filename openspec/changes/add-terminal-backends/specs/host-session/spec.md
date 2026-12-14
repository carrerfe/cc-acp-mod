## ADDED Requirements

### Requirement: Opt-in Host Provider
The Adapter SHALL use tmux by default and SHALL use an external Host Provider
only when explicitly configured. The Mod remains the source of session events.

#### Scenario: Claim through an external provider
- **WHEN** an external Host Provider is configured with a private socket and a valid owner credential
- **THEN** the Adapter claims before binding the Mod socket and routes lifecycle and input requests through that claim

#### Scenario: Stale owner
- **WHEN** the prior Adapter attempts to write after a newer claim
- **THEN** the Host Provider SHALL reject the stale generation without writing to the Host Session

### Requirement: Preserve the ID when reopening a stopped external session
The Adapter SHALL reopen using the original session UUID and SHALL NOT
interpret an unsuccessful transcript lookup as an empty session.

#### Scenario: No transcript exists
- **WHEN** reopening a stopped external session and transcript absence is verified
- **THEN** the Adapter launches with `--session-id` and that session's UUID instead of `--resume`

#### Scenario: Provider reports an MCP approval blocker
- **WHEN** startup is waiting for the Mod and the provider reports `mcp-approval`
- **THEN** the Adapter reports the blocker to the Client without approving the dialog

### Requirement: Structured external permissions and bounded cancellation
The Adapter SHALL forward external standard permission hooks as ACP requests
without bypassing the host's permission checks.

#### Scenario: The runtime suppresses in-process permission hooks
- **WHEN** a standard plugin hook receives a permission request for the bound session
- **THEN** it relays the request to the Client and returns only the Client's decision

#### Scenario: Cancellation is unacknowledged
- **WHEN** the external host does not settle a cancelled turn after the grace period
- **THEN** the Adapter stops the claimed host and signals that a restart is required without sending queued input to it
