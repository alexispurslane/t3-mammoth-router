---
id: tmr-sn6j
status: closed
deps: []
links: []
created: 2026-11-28T16:22:42Z
type: bug
priority: 2
assignee: Alexis Purslane
---
# Relay worker commands as native ACP command activity

Preserve command identity, output, and status from the worker through the ACP session.


## Notes

**2026-11-28T16:25:32Z**

Verified exact ACP command updates, including live and failed output, in the ACP client test. Rebuilt and smoke-tested the installed executable. The running router process will pick up the binary when T3 Code next starts it.
