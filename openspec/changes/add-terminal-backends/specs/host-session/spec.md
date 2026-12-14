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
