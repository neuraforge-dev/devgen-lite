# DevGen Lite — Core Architecture & Agent Invariants

- **Role:** Pure Stateless Hardware Bridge providing 7 atomic MCP tools for Android perception, touch actuation, and telemetry. No operational modes, memory engines, crawlers, or blueprint extractors.
- **Pure Complementarity:** DevGen Lite *perceives physical facts*; the connected AI client *reasons, judges, and evaluates*. No report exporters, heuristic bug checkers, general shell wrappers, session cleanup tools, or heuristic safety interlocks.
- **Tool Contract & Routing:** Rely on runtime `tools/list` (`src/mcp/server.ts`) instead of local config files. Default loop: `devgen_lite_inspect_screen` → `devgen_lite_dispatch_gesture` → escalate to `devgen_lite_capture_screen` / `devgen_lite_capture_motion_reel` only when visual evidence is needed.
- **Evidence & Read-Only Guard:** Ground assertions in live device evidence (or verified source/command output during server development). Treat `isBlank: true` factually without speculating about hidden UI. Do not modify target application source code without explicit owner authorization.
- **Server Development Gates:** Inspect local repo files only when modifying DevGen Lite itself. After every code change, run `npm run check` and `npm run check:privacy` with zero errors. Keep code DRY, minimal (KISS & YAGNI), zero dead code, zero markdown bloat, and clear Standard English.
