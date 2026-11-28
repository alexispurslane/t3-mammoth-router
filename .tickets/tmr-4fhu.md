---
id: tmr-4fhu
status: closed
deps: []
links: []
created: 2026-11-28T17:15:32Z
type: feature
priority: 2
assignee: Alexis Purslane
---
# Use T3 subscription snapshots and model preferences in routing

Read server.getConfig through authenticated WebSocket. Apply available quota windows and a saved Opus-over-Sol preference before routing. Keep T3 unchanged.


## Notes

**2026-11-28T17:25:14Z**

Verified 42 tests, typecheck, 9 of 9 targeted mutations, and ACP initialization with the compiled binary. The saved read-scoped credential retrieved Claude quota from the live local server. Managed Codex returned unsupported and Antigravity returned no native quota window, so both are treated as unknown. The rebuilt executable is installed for the next router launch.
