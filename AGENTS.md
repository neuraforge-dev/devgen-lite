# DevGen Lite — Core Architecture & Agent Invariants

## 1. Project Identity & Complementarity Boundary
- **Role:** Strictly a **Local MCP Server** providing Android hardware bridge capabilities (Touch Physics, Live Display Stream, Accessibility UI Hierarchy, and OS Telemetry) for any MCP-compatible AI client.
- **Pure Complementarity:** DevGen Lite *perceives physical facts*; the connected AI client *reasons, judges, and evaluates*.
- **Strictly Prohibited:** No HTML/report exporters, no heuristic bug checkers, no general shell wrappers, no session cleanup tools, and no heuristic safety interlocks.
- **Tool Contract Discipline:** Use the registered tool definitions (`src/mcp/server.ts` or runtime `tools/list`) rather than probing machine-specific local configuration files.

## 2. Engineering Quality Gates (Automated Enforcement)
- **Mandatory Quality Gate:** After every code change, execute `npm run check` (`check:arch && verify:dex && test:dex && tsc --noEmit && eslint src && npm run build && test:context && test:visual && test:protocol:unit`) with zero errors.
- **Zero Dead Code & Strict DRY:** Purge unused imports, dead variables, obsolete types, and duplicate logic. Keep architecture simple (KISS & YAGNI).
- **Zero Markdown Bloat:** Rely on programmatic tests, type contracts, and runtime telemetry rather than repetitive markdown logs.
- **Language Convention:** All code symbols, docstrings, documentation, and Git commit messages should be in clear Standard English.

## 3. Grounding & Communication Standards
- **Evidence-First:** Ground assertions in live device screen hierarchy (`devgen_lite_inspect_screen`) and hardware telemetry during target app interaction, and in verified source/command output during server development.
- **Direct Reporting:** Report factual outcomes, observed screen evidence, and verified diffs without ungrounded speculation or fabricated metrics.
- **Read-Only Target Guard:** Do not modify target application source code without explicit authorization from the project owner.

## 4. Universal Sensory & Perception Standards
- **Hierarchy & Structural Inspection:** Live hierarchy inspection (`devgen_lite_inspect_screen`); text tokens and device-read latency remain. Clean-room `DevGenInspect` emits `visible-to-user` (exception-only `[hidden]` tag when `false`) and actual display rotation (omitted when unavailable).
- **Dynamic Motion, Transitions & Physics:** Multi-frame temporal motion reel (`devgen_lite_capture_motion_reel`) supporting `mode: "burst"` (default `screencap` burst, `frameCount` 2–8, `maxDimension: 1024`, single-pass scale, dedup; `effectiveFps: null` when timestamps do not advance) and `mode: "high_fps"` (60fps `screenrecord` + clean-room `DevGenSlice` single Contact Sheet PNG, `tileMaxDim` 120–720, optional `crop`, `usedSyncFallback`/`syncFallbackCount`, `isDuplicateOfPrevious`/`duplicateFrameCount`, factual `videoDurationMs === 0` notice), plus optional `triggerAction` / `triggerDelayMs` (`timingSource: "host_adb_dispatch"`, distinct from MP4 `requestedMs`). Raw pixel-diff timeline sampling (`devgen_lite_extract_motion_physics`) reports `CHANGE_SAMPLED` / `NO_CHANGE_SAMPLED` under `HOST_WALL_CLOCK_MS` with `isBlank` detection and no preset/easing recovery.
- **Holistic Visual & Aesthetic Auditing:** Full-screen capture (`devgen_lite_capture_screen`). Treat `isBlank: true` factually (near-black/uniform pixels, display off, or `FLAG_SECURE`) without speculating about hidden UI content.

## 5. Pure Stateless Hardware Bridge & Execution Architecture

### 5.1 Pure Stateless Hardware Bridge
- **No Operational Modes:** DevGen Lite is strictly a stateless hardware bridge providing 7 atomic MCP tools. All artificial operational modes, memory engines, crawlers, and blueprint extractors are eliminated.
- **Direct Task Execution:** Execute requested tasks directly using the registered MCP tools against live screen evidence without intermediate mode selection.
- **Pure Complementarity:** DevGen Lite perceives physical facts; the connected AI client reasons, judges, and evaluates.

### 5.2 Boundary: Server Development vs Target App Interaction
- **Target App Interaction & Testing (Black-Box Execution):** Treat DevGen Lite as an external MCP tool and ground decisions on live screen evidence from tool responses.
- **Server Codebase Development:** Inspect local repository files only when modifying or debugging DevGen Lite itself, and enforce Section 2 quality gates (`npm run check` and `npm run check:privacy`).
