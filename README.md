# DevGen Lite — Android MCP Server

[![CI](https://github.com/neuraforge-dev/devgen-lite/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/neuraforge-dev/devgen-lite/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/node-%5E22.13.0%20%7C%7C%20%3E%3D24.0.0-339933?logo=node.js&logoColor=white)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![neuraforge-dev/devgen-lite MCP server](https://glama.ai/mcp/servers/neuraforge-dev/devgen-lite/badges/score.svg)](https://glama.ai/mcp/servers/neuraforge-dev/devgen-lite)

**DevGen Lite** is a local, stateless Android UI automation and sensory-motor [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server over `stdio`. It gives MCP-compatible AI coding agents direct ADB access to live Android UI hierarchies, screen captures, requested gesture dispatch, pixel-based motion profiling, and `dumpsys` app telemetry — without baking in subjective UX verdicts, report generators, or hidden state.

> **Pure complementarity:** DevGen Lite *perceives physical facts and dispatches requested contacts*. Your AI client interprets observations, decides scope, manages approvals, and evaluates outcomes.

---

## Who It Is For

- Developers pairing an MCP-capable AI client with a physical Android device or emulator over ADB.
- Engineers who want deterministic, auditable tool responses (`DISPATCHED` vs `NOT_CONFIRMED`, `NOT_VERIFIED` outcomes, explicit missing-metric reasons) instead of heuristic pass/fail verdicts.
- Teams building or inspecting Android UI flows who need clean separation between observation, gesture dispatch, and source-code edits.

---

## Key Capabilities

| Area | Capability |
| --- | --- |
| **Structural Observation** | Reads live Android accessibility hierarchy labels (including visible `TYPE_APPLICATION` split-pane / multi-window roots on API 34), clickables (`[disabled]`/`[checked]`/`[selected]`/`[hidden]` exception tags), editable inputs, scroll containers, keyboard geometry, and honest display rotation (omitted when unavailable) via `devgen_lite_inspect_screen`. |
| **Visual Observation** | Captures full-screen or cropped Base64 PNG images (`devgen_lite_capture_screen`) with `isBlank` detection, clamped crop bounds, scaling, and pre-decode deduplication, plus `devgen_lite_capture_motion_reel` (deterministic 60fps `DevGenSlice` MP4 Contact Sheet PNG with 2-step AI workflow: Step 1 single-pass `MediaCodec` raw YUV `16×16` telemetry + overview capture returning `clipId`, `decodeEngine`, `telemetry`, `telemetryUnionBounds`, `fps`, and `physicalSize`, followed by Step 2 adaptive `timestampsMs[]` or window `clipId` re-slice). |
| **Interaction & Input** | Dispatches `tap`, `press_and_hold`, `swipe`, `scroll`, `fling`, and dual-pointer `pinch` via `devgen_lite_dispatch_gesture` (with post-gesture settle `initialDumpSource` + `AbortSignal` parity, `pinch` freshness invalidation, explicit PID tracking in parallel-swipe `pinch` fallback, and exit-0 `stdout`/`stderr` error checks via `executeShellChecked`/`runCheckedShell`), and `text` (ASCII direct + Unicode clipboard fallback), hardware `key`, and `dismiss_keyboard` via `devgen_lite_input_keyboard`. |
| **Settling & Change Detection** | Waits for screen settlement and diffs added/removed clickables, inputs (`addedInputs`/`removedInputs`), and texts (`devgen_lite_wait_for_change`) with `dumpSource`-switch false-positive protection, empty-dump guards, `deadlineAt`/`AbortSignal` enforcement, and `settledFreshnessMap` invalidation. |
| **OS Telemetry** | Queries `dumpsys` RAM (MB), CPU %, process-lifetime frame/jank metrics, optional `dumpsys gfxinfo framestats` percentiles (`p50`/`p90`/`p95`/`p99`), bottlenecks, and `PROFILEDATA` refresh-rate budgets (`includeGfxStats`, `resetGfxStats`), and cancellable cold/warm launch latency via `am start -W` (`devgen_lite_get_app_telemetry`). |
| **Concurrency & Diagnostics** | Strict per-device FIFO queue with trimmed `serial` keys and queued-request `AbortSignal` cancellation (distinct serials run in parallel), disconnect/unreachable cache pruning, `16 MiB` stream caps, non-blind screenshot retries, package/component shell validation, redacted/pseudonymized `stderr` diagnostics (zero disk writes), and boundary-aware logcat crash/ANR radar. |

---

## Architecture

```mermaid
flowchart LR
  Client["MCP Client (AI Agent / IDE)"] <-->|"JSON-RPC over stdio"| Server["DevGenLiteMcpServer (src/mcp/server.ts)"]
  Server --> Queue["Per-Device FIFO Queue"]
  Queue --> Handlers["Handlers (src/mcp/handlers/*)"]
  Handlers --> Touch["TouchEngine & UiNodeFinder"]
  Handlers --> Vision["ScreenCapture & Motion Engines"]
  Handlers --> Telemetry["TelemetryService & LaunchSpeedometer"]
  Touch --> Dex["DexDeployer (DevGenClip / Inspect / Pinch / Slice)"]
  Touch --> Adb["AdbBridge (src/device/adb-bridge.ts)"]
  Vision --> Adb
  Telemetry --> Adb
  Dex --> Adb
  Adb --> Device["Android Device / Emulator (ADB)"]
  Server --> Journal["FrictionLogger (stderr JSON diagnostics)"]
```

- **Stateless execution:** No persistent app topology cache, operational modes, or disk-backed route graph. Calls targeting the same device `serial` execute strictly FIFO to prevent touch interleaving; distinct serials execute in parallel.
- **On-device helpers:** Four single-class `.dex` helpers (`devgen.DevGenClip`, `devgen.DevGenInspect`, `devgen.DevGenPinch`, `devgen.DevGenSlice`) are deployed to `/data/local/tmp/` with read-only permissions (`chmod 444`) and SHA-256 verification via `sha256sum`, and run via `app_process` under shell UID (2000). Legacy embedded helpers fall back to strict `wc -c` byte-size verification only when `sha256sum` is unavailable. All four clean-room helpers (`DevGenClip`, `DevGenInspect`, `DevGenPinch`, `DevGenSlice`) use immutable SHA-256-derived remote paths and enforce `requireSha256: true` (strict single-line `sha256sum` verification with **no** `wc -c` fallback): `DevGenClip` also requires ADB `shell_v2` and fails closed on non-API-34 or non-`shell_v2` devices (no silent legacy fallback), `DevGenInspect` and `DevGenPinch` are promoted active targets on Android 14 (API 34) and route non-API-34 (including API 35+) and unknown SDK levels safely to `legacyEmbedded`, and `DevGenSlice` extracts `screenrecord` MP4 Contact Sheet PNGs for `devgen_lite_capture_motion_reel`. See [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json) for exact DEX versions, byte sizes, SHA-256 digests, and CI provenance.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for the full sequence diagram, module responsibilities, error handling, and security boundaries.

---

## Prerequisites

- **Node.js:** `^22.13.0 || >=24.0.0` (compatibility floor declared in `package.json`; use the latest security patch of a supported release line).
- **ADB (Android Debug Bridge):** Available on `PATH` or configured via `ADB_PATH`.
- **Android device or emulator:** USB debugging (or authorized wireless ADB) enabled and authorized. A single connected online device is adopted automatically; pass `serial` when targeting a specific device among multiple.

---

## Verified Compatibility & Validation Scope

| Layer | Status / Evidence |
| --- | --- |
| **CI (device-independent)** | Validated on `ubuntu-latest` with Node.js `22.x` and `24.x` (`npm ci`, `npm audit --omit=dev --audit-level=high`, `npm run check:privacy`, `npm run check`, `npm run test-mcp -- --protocol-only`). |
| **Physical device validation** | Xiaomi Pad 6 (`23043RP34I`), Android 14 / API 34, HyperOS `OS2.0`: clean-room `DevGenClip` over ADB `shell_v2`, clean-room `DevGenInspect` (direct `app_process` and post-merge live stdio MCP `devgen_lite_inspect_screen` smoke check), and clean-room `DevGenPinch` (physical-device acceptance passed prior to `v1.0.4` release). |
| **Unsupported / not yet validated** | Clean-room non-ASCII clipboard input enforces Android 14 (API 34) and ADB `shell_v2` fail-closed (`UNSUPPORTED_API_LEVEL` / `SHELL_V2_UNAVAILABLE`). Clean-room `DevGenInspect` and `DevGenPinch` route non-API-34 (including API 35+) and unknown SDK levels to `legacyEmbedded`. Other Android API levels, OEM ROMs, emulators, and cross-client `npx` installs are not yet validated. |

---

## Installation & Setup

### Quickstart (`npx`)

Confirm prerequisites first:

```bash
node -v        # requires ^22.13.0 || >=24.0.0
adb devices    # must show an authorized device (state: device)
```

Add DevGen Lite to your MCP client configuration (see [`.agents/mcp_config.example.json`](.agents/mcp_config.example.json)):

```json
{
  "mcpServers": {
    "devgen-lite": {
      "command": "npx",
      "args": ["-y", "devgen-lite"],
      "env": {}
    }
  }
}
```

- **Windows fallback:** If your MCP client cannot spawn `npx` directly, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "devgen-lite"]`.
- **Local clone caveat:** Do not run `npx -y devgen-lite` from inside a local clone of this repository — the local package name shadows the published npm package.
- **Read-only CLI helpers:** Run `npx -y devgen-lite --help`, `--version`, `doctor`, or `doctor --print-config [standard|vscode|kilo]` to check Node, ADB, and device readiness without starting the MCP server or writing any files.

### Build from Source / Development

```bash
git clone https://github.com/neuraforge-dev/devgen-lite.git
cd devgen-lite
npm ci
# Compile the stdio server entrypoint (dist/mcp/index.js):
npm run build
# Confirm an authorized Android device or emulator is attached:
adb devices
# Optional: run the full quality gate and device-independent test suite (also rebuilds dist/):
npm run check
```

Point your MCP client at the compiled `dist/mcp/index.js` using the local-build snippet under [Configuration](#configuration).

Run the server directly from the compiled output (`dist/mcp/index.js`):

```bash
npm run mcp
# or during local TypeScript development:
npm run mcp:dev
```

---

## Configuration

See [.env.example](.env.example) for the supported environment variables:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ADB_PATH` | No | `adb` on `PATH` | Custom path to the `adb` executable. |
| `DEVGEN_SLOW_TOOL_MS` | No | `5000` | Latency threshold (ms) above which a tool call emits a `LATENCY_SPIKE` diagnostic line to `stderr`. |
| `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT` | No | Disabled | Set to `1` or `true` to include raw Logcat crash excerpts (up to 4,000 chars) in local MCP crash alerts. Do **not** enable with remote/cloud MCP clients, as raw logcat can contain user text, tokens, or file paths. |

**MCP client configuration:** For the published `npx -y devgen-lite` snippet, see [Quickstart (`npx`)](#quickstart-npx) and [`.agents/mcp_config.example.json`](.agents/mcp_config.example.json).

Local build (from a cloned repository):

```json
{
  "mcpServers": {
    "devgen-lite": {
      "command": "node",
      "args": ["<absolute-path-to-this-repository>/dist/mcp/index.js"],
      "env": {}
    }
  }
}
```

Published package integrity is verified on npm (`devgen-lite`, GitHub Actions OIDC SLSA provenance); client-specific configuration and cross-client `npx` compatibility require separate validation.

---

## Registered Tools & Prompt

The runtime `tools/list` catalogue is authoritative. There are **7 tools**; `devgen_lite_hardware_instrument` is an MCP prompt, not a tool.

| Category | Name | Summary & Key Parameters |
| --- | --- | --- |
| Observation | `devgen_lite_inspect_screen` | Live accessibility hierarchy labels, clickables, inputs, scroll containers, and keyboard geometry (`includeIcons`, `allTexts`, `verbose`, `trackLayoutShift`, `sampleWindowMs`, `targetPackage`, `fresh`, `forceFresh`, `serial`). |
| Observation | `devgen_lite_capture_screen` | Base64 PNG capture for holistic inspection (`targetPackage`, `crop` or `x`/`y`/`width`/`height`, `scale`, `maxDimension`, `force`, `serial`). Caps the long edge at 1440 px when neither `scale` nor `maxDimension` is set. |
| Observation | `devgen_lite_capture_motion_reel` | Deterministic 2-step 60fps `screenrecord` + clean-room `DevGenSlice` single-pass `MediaCodec` YUV telemetry & MP4 Contact Sheet PNG (`MediaMetadataRetriever` fallback, zero heuristics, `actualPtsMs` badges, multi-sheet spill with zero silent dropping): Step 1 is called **without `crop`** (full-frame overview + raw telemetry; defaults `durationMs: 1200` (`1000–5000`), `frameCount: 12` (`2–30`), `tileMaxDim: 720` (`120–1080`)), returning `decodeEngine`, `clipId`, `videoDurationMs`, `fps` (nullable), `physicalSize`, `recordingSize`, `telemetrySchema`, `telemetryGrid`, physical-px `telemetryUnionBounds` (when `none`/sub-threshold, directs inspecting the Step 1 overview directly), per-frame `telemetry` tuples (`[tMs, pkDelta, blk1, blk2, blk4, blk10, x, y, w, h]`), `effectiveIntervalMs` (labeled `avg requested gap` in text), and `frames[].actualPtsMs`; Step 2 re-slices `clipId` (`telemetry=false` automatically) with `crop` (Step-2-only, physical-px, derived from `telemetryUnionBounds`), optional `maxPerSheet` (`1–30`), and primary `timestampsMs` (`1–30` exact ms targets picked from Step 1 encoded `tMs` rows, sorted/deduped, mutually exclusive with `startMs`/`endMs`/`intervalMs`/`frameCount` — preferred over `intervalMs` (`16–500`) and `startMs`/`endMs`, whose uniform targets can snap to duplicate PTS frames on VFR `screenrecord` clips). Step 2 binds `clipId` to per-serial `{ physicalSize, recordingSize }` metadata and fails closed (requiring a fresh Step 1 capture) if orientation/dimensions changed or metadata is missing/evicted. Defaults to `1920px @ 12 Mbps` capture (`<=640px` native recording up to `2880px @ 20 Mbps` via `wantsNativeResolution` applies only to a new Step 1 re-record without `clipId` after `telemetryUnionBounds` confirms the full footprint fits within `<=640px`). Reports `usedSyncFallback`/`syncFallbackCount`, `isDuplicateOfPrevious`/`exactDuplicateOf`/`duplicateFrameCount`, `videoDurationMs === 0` static-screen notice, `isBlank` flag, `AbortSignal`, `triggerAction` (`tap`\|`swipe`\|`key`) & `triggerDelayMs` (`timingSource: "host_adb_dispatch"`), and invalidates settled freshness when `triggerAction` runs. |
| Observation | `devgen_lite_wait_for_change` | Waits for settling from a fresh baseline and reports added/removed clickables, editable inputs (`addedInputs`/`removedInputs`), texts, and measured latency (`maxWaitMs`, `timeoutMs`, `serial`). Guards against empty dumps and `devgen_inspect` ↔ `uiautomator` `dumpSource`-switch false positives via semantic delta comparison, propagates `deadlineAt`/`AbortSignal` across dump tiers, invalidates settled freshness on exit, and notes hierarchy-only scope when static. |
| Interaction | `devgen_lite_dispatch_gesture` | Physical pointer/touch gestures (`action`: `tap`, `press_and_hold`, `swipe`, `scroll`, `scroll_up`, `scroll_down`, `scroll_left`, `scroll_right`, `fling`, `pinch`). Supports coordinates/selectors (`x`/`y`, `x1`/`y1`, `x2`/`y2`), motion options (with an ignored-parameter notice on cardinal `fling`/`scroll_*`, which report `action: "flick"` in runtime responses), observation options (`settle` with `initialDumpSource` + `AbortSignal` parity, `settleTimeoutMs`, `inspectFeedback`, `radius`), `pinch` freshness invalidation, `input swipe` stdout error checks, `targetPackage`, and `serial`. |
| Interaction | `devgen_lite_input_keyboard` | Text entry, hardware key events, and soft-keyboard dismissal (`action`: `text`, `key`, `dismiss_keyboard`). Supports `text`, `keyCode`, `autoFocus` (with focus selectors `targetLabel`, `desc`, `resourceId`, `targetTag`, `className`), `clearFirst`, `clearCount`, `submit`, `dismissKeyboard`, `verifyDelivery`, `settle`, `settleTimeoutMs`, `targetPackage`, and `serial`. For unlabeled coordinate-only fields, tap via `devgen_lite_dispatch_gesture` first and pass `autoFocus: false`. |
| Telemetry | `devgen_lite_get_app_telemetry` | `dumpsys` RAM (MB), CPU %, frames, janky frames, process-lifetime jank %, optional `dumpsys gfxinfo framestats` percentiles/bottlenecks/refresh-rate budget counts (`includeGfxStats`), optional post-read cumulative counter reset (`resetGfxStats`), and optional cancellable `am start -W` launch latency (`targetPackage`/`packageName`/`package`, `measureLaunchSpeed`, `iterations` clamped 1–3, `serial`). |
| Prompt | `devgen_lite_hardware_instrument` | Returns runtime observation, gesture, motion, and evidence-boundary guidelines. |

---

## Usage Examples

**1. Inspect the active screen (text only, no image payload):**

```json
{
  "name": "devgen_lite_inspect_screen",
  "arguments": {
    "targetPackage": "com.example.app",
    "fresh": true
  }
}
```

*Illustrative example text response (not a captured live device run; matches `formatInspectionEvidence()` output format):*

```text
📱 **Active App:** `com.example.app/MainActivity`

> 🛡️ Observation boundary: HOST_READ_COMPLETED is host hierarchy-read completion, not device render time. Defect, compliance and intended user outcome: NOT_VERIFIED.

🔘 **Clickable Elements (1):**
- "Continue" @ (540, 1820) [btn_continue] [120,1760,960,1880]

📝 **Editable Inputs (1):**
- [input_email] @ (540, 620) [input_email] [120,560,960,680]

📄 **Visible Text (2):**
"Sign in", "Continue"
```

**2. Capture a full-screen screenshot capped at 1280 px on the long edge:**

```json
{
  "name": "devgen_lite_capture_screen",
  "arguments": {
    "maxDimension": 1280,
    "targetPackage": "com.example.app"
  }
}
```

**3. Tap by accessibility label and wait for settling:**

```json
{
  "name": "devgen_lite_dispatch_gesture",
  "arguments": {
    "action": "tap",
    "targetLabel": "Continue",
    "settle": true,
    "targetPackage": "com.example.app"
  }
}
```

**4. Enter text into the focused field and submit:**

```json
{
  "name": "devgen_lite_input_keyboard",
  "arguments": {
    "action": "text",
    "text": "hello world",
    "clearFirst": true,
    "submit": true
  }
}
```

**5. Collect RAM/CPU/jank telemetry and launch latency (2 iterations):**

```json
{
  "name": "devgen_lite_get_app_telemetry",
  "arguments": {
    "targetPackage": "com.example.app",
    "measureLaunchSpeed": true,
    "iterations": 2
  }
}
```

---

## Validation

| Command | Purpose |
| --- | --- |
| `npm run check` | Runs `check:arch`, `verify:dex`, `test:dex`, `tsc --noEmit`, `eslint src`, clean `build`, and device-independent unit suites (`test:context`, `test:visual`, `test:protocol:unit`). |
| `npm run check:privacy` | Scans for common credential patterns, private connection strings, internal IDE paths, and non-placeholder local home paths without printing matched values. |
| `npm run test:all` | Runs `check:arch`, `test:context`, `test:visual`, and `test:protocol` (rebuilds first, then runs protocol unit tests). |
| `npm run check:arch` | Enforces architectural invariants, tool surface/schema parity, and documentation contracts. |
| `npm run verify:dex` | Verifies embedded DEX payloads against `android-helpers/dex-manifest.json` and clean-room policy invariants (included in `npm run check`). |
| `npm run build:dex` | Double-builds clean-room `.java` helpers under `android-helpers/src/devgen/` via `javac` + `d8` (`android-helpers/build.mjs --check-reproducible`). Requires pinned JDK 17, `android-34`, and `build-tools;35.0.0`. |
| `npm run test-mcp -- --protocol-only` | Smoke-tests the compiled stdio server handshake and 7-tool catalogue without device calls. |

The default device harness (`npm run test-mcp`) uses a reviewed no-touch request allowlist; `--interactions` explicitly enables state-changing device tests. Live-device behavior, timing/fidelity, dependency security, installation, and client compatibility require separate evidence. Passing checks is not release certification.

---

## Capabilities, Evidence Limits & Known Limitations

- **Task boundaries:** White-box/black-box visibility is independent of reference/target role and editing authority. Source availability grants neither interaction nor editing permission. Evidence comparison is not clone certification. Contracts guide the agent; they are not a global tool lock or external editor permission enforcement.
- **Structural inspection:** Structural responses avoid image payloads but still consume text tokens and device-read latency. Hierarchy coverage is incomplete and does not verify visual appearance or intended outcomes.
- **Visual & motion captures:** `devgen_lite_capture_motion_reel` samples frames deterministically from `screenrecord` (default `1920px @ 12 Mbps`, called **without `crop`** on Step 1 so expanding menus, sheets, and ripples are never clipped; `crop` is Step-2-only with `clipId`, derived from `telemetryUnionBounds`, and `<=640px` native resolution up to `2880px @ 20 Mbps` via `wantsNativeResolution` applies only to a new Step 1 re-record without `clipId` after `telemetryUnionBounds` confirms the full footprint fits within `<=640px`; Step 2 binds `clipId` to per-serial `{ physicalSize, recordingSize }` metadata and fails closed—requiring Step 1 re-capture—if orientation/dimensions changed or metadata is missing/evicted) into Contact Sheet PNGs sized from active display dimensions (`dumpsys window displays` `cur=`, or `wm size` `Override` > `Physical` with rotation swap on landscape tablets), spilling cleanly across multiple sheets whenever requested frames exceed single-sheet crispness/pixel limits (`MIN_CRISP_TILE_LONG_EDGE=240`/fallback `180`, `MAX_SHEET_DIM_PX=4096`, `MAX_SHEET_PIXELS=12_000_000`) — never silently dropping frames. Contact-sheet tiles do not prove settlement, frame rate, smoothness, or original source animation tokens. Standalone `devgen_lite_capture_screen` captures without explicit resolution cap the long edge at 1440 px; pass `scale` (including `scale: 1`) or `maxDimension` to state resolution explicitly.
- **Touch & input:** Contacts have no heuristic keyboard interlock — inspect available geometry and dismiss the keyboard explicitly. Scroll/flick directions (`scroll_up`, `scroll_down`, `scroll_left`, `scroll_right`, `direction`) specify **finger movement**, not viewport scroll direction: `scroll_down` swipes the finger downward (dragging content down to reveal items above/toward the top), while `scroll_up` swipes the finger upward (dragging content up to reveal items below/toward the bottom). Cardinal `fling`/`scroll_*` paths (runtime response `action: "flick"`) surface an ignored-parameter notice if `durationMs`, `velocity`, `curved`, or `arcFactor` is supplied; `input swipe` checks stdout for explicit error tokens even on exit code `0`. Android `input text` treats `%s` as a space; non-ASCII text routes to clean-room `devgen.DevGenClip`, which strictly enforces **Android 14 (API 34) and ADB `shell_v2` fail-closed** — unsupported API levels return `UNSUPPORTED_API_LEVEL` and devices lacking `shell_v2` return `SHELL_V2_UNAVAILABLE`, with no silent fallback to legacy `DEX 035`.
- **Action verification & atomicity:** Interaction responses report `Action Dispatch` (`DISPATCHED` or `NOT_CONFIRMED`), `Post-action Observation` (`UNAVAILABLE`, `UNCONFIRMED`, or `READ`), and `Intended User Outcome: NOT_VERIFIED`. Missing indicators and modal-absence-only checks remain unverified. Execution is not transactional; partial effects can remain on failure.
- **Discovery & statelessness:** Eligible-label exhaustion does not prove full app coverage. Exploration can activate state-changing controls; no semantic safety screening is performed. Traversal stack and attempted labels are call-local: automatic frontier resume is not supported. New explorations start fresh.
- **Motion evidence:** Reports raw YUV `16×16` block-mean delta telemetry, encoded `actualPtsMs` tile badges, duplicate-frame flags, and host dispatch timestamps (`timingSource: "host_adb_dispatch"`) without inferring easing curves, springs, physical displacement, or original animation parameters. Correspondence, build freshness, and visual/behavioral parity remain unverified.
- **Telemetry:** `NOMINAL` means implemented checks reported no deviations; coverage is incomplete. Missing metrics are reported as not measured with their reason, never as `0`. Default `gfxinfo` jank percentages reflect cumulative **process-lifetime** totals; optional `includeGfxStats` adds HWUI/Compose RenderThread-only `framestats` percentiles, bottleneck counters, and `PROFILEDATA` refresh-rate budgets (excluding `SurfaceView`, ExoPlayer, WebGL, and compositor-only animations; adaptive/VRR panels may vary from cached refresh rate), and `resetGfxStats` clears cumulative `gfxinfo` counters for the package after reading. `CrashRadar` uses boundary-aware package matching to avoid prefix false positives (e.g., `com.app` vs `com.app.pro`). Launch-speed benchmarking force-stops the target package and stops cleanly on `AbortSignal`.
- **Cancellation, streams & cache hygiene:** `AbortSignal` propagates across the per-device FIFO queue, `wait_for_change` dump tiers, gesture/settle paths (`tapWithFeedback`), `ScreenCaptureService` (`captureRegion`, `captureFrame`, `detectLayoutShift`), `DexDeployer.ensureDeployed`, `LaunchSpeedometer`, and `devgen_lite_capture_motion_reel` (`SliceHelper` with unsignaled cleanup). `AdbBridge` caps raw binary streams at `16 MiB` by default, strips daemon banners and clears caches on unreachable errors, and prunes disconnected serials across both `AdbBridge` and MCP server caches (`settledFreshnessMap`, `lastScreenVisualHash`). `ScreenCaptureService.captureFrame()` retries only on stale-device/disconnect errors—not timeouts, aborts, `maxBytes` overflows, or empty/invalid PNGs. `serial` arguments are trimmed consistently across queue locking and handler caches.
- **Embedded DEX binaries & clean-room source:** All four clean-room Apache-2.0-licensed helpers under `android-helpers/src/devgen/` (`DevGenClip.java`, `DevGenInspect.java`, `DevGenPinch.java`, `DevGenSlice.java`) build reproducibly in CI and pass static `dexdump -d` policy scans (`src/touch/clean-room-clip-dex.ts`, `src/touch/clean-room-inspect-dex.ts`, `src/touch/clean-room-pinch-dex.ts`, `src/touch/clean-room-slice-dex.ts`), each with SHA-256 verification and `requireSha256: true`. AST policy verification in `scripts/verify-dex.mjs` and negative mutation tests in `scripts/test-dex-integrity.mjs` enforce helper policy wiring for `DevGenInspect`, `DevGenPinch`, and `DevGenSlice` (alongside `DevGenClip` allowlist/API 34/`shell_v2` checks). After a verified clean-room deployment, `DexDeployer` runs best-effort pruning of superseded same-helper `devgen-lite-*-cleanroom-*.dex` files on device while preserving legacy `devgen-lite-{clip,inspect,pinch}.dex` fallbacks. `DevGenClip`, `DevGenInspect`, and `DevGenPinch` are promoted active production targets on Android 14 (API 34) with single-digest pinned allowlists, while `DevGenSlice` powers on-device MP4 Contact Sheet extraction for `devgen_lite_capture_motion_reel`. Exact DEX versions, byte sizes, SHA-256 digests, status flags, and CI provenance run IDs live solely in [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json). Legacy embedded `DEX 035` binaries are retained for rollback and fallback: `DevGenClip` fails closed on non-API-34 or non-`shell_v2` devices (legacy reachable only via explicit internal programmatic opt-out), while `DevGenInspect` and `DevGenPinch` route non-API-34 (including API 35+) and unknown SDK levels safely to `legacyEmbedded` without deploying clean-room DEX. On the inspect path, `AdbBridge.dumpUiHierarchy()` and pre-contact `readInteractionSource()` surface `DexDeploymentError` and abort errors explicitly, post-contact handler callers preserve already-dispatched contact results and report observation as `UNAVAILABLE` on failure, and structurally complete `<hierarchy>...</hierarchy>` XML is required before accepting or caching dumps. See [`android-helpers/README.md`](android-helpers/README.md) and `npm run build:dex`.

---

## Troubleshooting & FAQ

- **`device unauthorized` / no devices found:** Enable USB debugging on the device, unlock the screen, accept the RSA fingerprint prompt, and verify `adb devices` shows `device`. Set `ADB_PATH` if `adb` is not on `PATH`.
- **Multiple devices connected:** Pass `"serial": "<device-serial>"` explicitly on tool calls.
- **Where are failure/latency logs emitted?** Redacted, pseudonymized JSON diagnostic lines are written to `stderr` only — DevGen Lite performs **zero** disk writes for diagnostics. Device serials are always pseudonymized (`device:<12-hex-sha256>`), request args retain only reviewed numeric/boolean metadata, and `targetPackage` plus `APP_CRASH` `details` are always omitted from `stderr` diagnostics. See [SECURITY.md](SECURITY.md) for crash-alert privacy warnings (`DEVGEN_INCLUDE_RAW_CRASH_EXCERPT`).
- **Why does `npm ci` warn about `esbuild` install script?** `esbuild` is a dev-only dependency pulled in by `tsx`. Its platform binary is installed via `optionalDependencies`, so blocking the `postinstall` script does not affect builds or tests.
- **Wireless ADB feels slow:** Wireless hierarchy dumps can take ~0.5 s each; raise `DEVGEN_SLOW_TOOL_MS` if routine calls emit latency-spike diagnostics to `stderr`.
- **Does DevGen Lite work as a published npm package (`npx -y devgen-lite`)?** Yes. `devgen-lite` is published on npm via GitHub Actions OIDC Trusted Publishing (SLSA provenance, `latest` dist-tag, verified tarball and `bin.devgen-lite` pointing to `dist/mcp/index.js`). Cross-client `npx` configuration and compatibility outside verified local environments still require separate validation; local clones can run `dist/mcp/index.js` directly.

---

## Community, Security & License

- **Contributing & Release Process:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Code of Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security Policy:** [SECURITY.md](SECURITY.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Developer Invariants:** [AGENTS.md](AGENTS.md) and [instructions.md](instructions.md)
- **License:** [Apache-2.0](LICENSE) · [NOTICE](NOTICE) · [TRADEMARKS.md](TRADEMARKS.md) (releases `v2.0.4` and earlier remain under the MIT License)
