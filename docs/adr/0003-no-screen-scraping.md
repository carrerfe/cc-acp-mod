# Content comes only from the Mod; tmux is used for keystrokes, never screen scraping

Where the mod API lacks a control action (e.g. switching permission mode, dismissing a dialog), the Adapter may fall back to `tmux send-keys`. It must never derive conversation content or state from `tmux capture-pane`: TUI rendering is unstable across releases and lossy, whereas mod hooks deliver structured events. A feature that can only be built by scraping the screen is dropped rather than built that way.

An external Host Provider may report a fixed blocker classification to stop a
stalled host safely. The Adapter does not request screen content or use it to
approve a tool. Standard plugin hooks supply the structured permission and
mode events when the runtime suppresses their in-process counterparts.
