## ADDED Requirements

### Requirement: Live MCP endpoint continuity
The Adapter SHALL preserve existing MCP URLs when reclaiming a live Host
Session, or refuse reclaim without stopping the existing session.

#### Scenario: External provider with a stable relay
- **WHEN** a replacement Adapter claims a live Host Session and the provider advertises a stable relay
- **THEN** it registers the client routes on a generation-specific socket and requests that the provider bind the unchanged relay to it

#### Scenario: No continuity capability
- **WHEN** a live Host Session needs MCP and the backend cannot provide its original endpoints
- **THEN** live reclaim fails without starting a second Host Session
