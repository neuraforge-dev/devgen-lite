# Changelog

All notable changes to **DevGen Lite** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and tagged releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.1] - 2026-12-29

### Fixed
- **Telemetry Validation, Reset Verification & Multi-Window `PROFILEDATA` (#121):**
  - Strictly validated `targetPackage`, `packageName`, and `package` aliases in `devgen_lite_get_app_telemetry` (`src/mcp/handlers/telemetry-handlers.ts`, static `args.<prop>` access only): rejects non-strings, empty/whitespace strings, and conflicting explicit aliases with `isError: true`, allows foreground fallback strictly when all three are `undefined`, and pins `launchSpeedometer.benchmark` to resolved `telemetry.packageName`.
  - Verified `dumpsys gfxinfo <pkg> reset` via `runCheckedShell` plus `No process found` / `Can't find service:` checks (`src/device/telemetry-service.ts`), preventing false `resetPerformed: true` on exit-0 errors while accepting empty and normal Android 14 stats dump output, preserving read-before-reset ordering, and never retrying ambiguous resets.
  - Updated `src/device/gfxinfo-parser.ts` to parse all `---PROFILEDATA---` sections across `ViewRootImpl` windows within the selected single-PID block (handling empty, malformed-header, and odd/unclosed trailing sections while preserving multi-PID isolation).
  - Classified explicit `gfxinfo` measurement failures (`No process found`, `Can't find service:`, `Permission denied`, `command not found`, `Unknown command:`, `Exception occurred while executing`, `Error:`, `Exception:`, `Usage:`) and corrupt `PROFILEDATA` headers without usable data as `UNAVAILABLE` with `failureReason` warnings (retaining plain summary fallback for `Unknown command: framestats`, skipping wasted fallback on fatal errors, and keeping valid `Total frames rendered: 0` as `NO_HWUI_FRAMES_OBSERVED`).

### Changed
- Bumped `package.json` and `package-lock.json` to `2.1.1` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Also included in `main` since `v2.1.0`: `glama.json` and `README.md` sync for `v2.1.0` (#119), plus verified Glama score/backlink badge (#120).

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check` (`370/370` automated tests passing), `npm run test-mcp -- --protocol-only` (`devgen-lite-mcp-server@2.1.1`, exact 7-tool catalogue), `npm pack --dry-run` (verifying `LICENSE`, `NOTICE`, and `TRADEMARKS.md`), and `npm audit --omit=dev` (`0` vulnerabilities). Live Android device smoke testing was **not** re-run for the patch release commit itself (underlying Android 14 `reset` and multi-window `PROFILEDATA` behavior was verified on Xiaomi Pad 6 `73de4a97` prior to #121).

## [2.1.0] - 2026-12-29

### Added
- **Frame Smoothness & Jank Telemetry (`devgen_lite_get_app_telemetry`, #116):**
  - Added optional `includeGfxStats` and `resetGfxStats` boolean parameters to `devgen_lite_get_app_telemetry` (preserving the exact 7-tool catalogue and backwards-compatible default `process lifetime` output when omitted or `false`).
  - Added pure `src/device/gfxinfo-parser.ts` parsing `dumpsys gfxinfo <pkg> framestats` summary percentiles (`p50`/`p90`/`p95`/`p99`), bottleneck counters, dynamic `---PROFILEDATA---` CSV rows (with `BigInt` ns sentinel filtering and multi-PID isolation), display refresh-rate frame budget (`1000 / refreshRateHz` with fallback disclosure), `NO_HWUI_FRAMES_OBSERVED` / `UNAVAILABLE` states, deterministic read-then-reset ordering, and `ℹ️ Evidence limits`.
  - Threaded optional `AbortSignal` through `AdbBridge.getFocusedApp()` and `AdbBridge.getDisplayRefreshRateInfo()`.

### Fixed
- **Actuation Reliability (#117):**
  - Added `execWithOutput()` / `executeShellWithOutput()` / `executeShellChecked()` (`src/device/adb-bridge.ts`) and DRY leaf helper `runCheckedShell()` (`src/device/runtime-constants.ts`) so actuation commands (`TouchEngine`, `SliceHelper.executeMotionTrigger`, `touch-handlers`, `dismissKeyboard`) inspect banner-stripped exit-0 `stderr` without polluting `stdout` parsers or leaking `sensitive = true` payloads.
  - Fixed `TouchEngine.pinch()` parallel-swipe fallback to track explicit PIDs (`p1=$!`, `p2=$!`, `wait $p1`, `wait $p2`) so Android `mksh` propagates non-zero exit codes without retrying partial gestures.

### Changed
- **Licensing & Brand Governance (#115):**
  - Transitioned prospectively from `MIT` to `Apache-2.0` with `NOTICE` (`Copyright 2026 Ayan Majumdar`), `TRADEMARKS.md` (Apache-2.0 Section 6 brand policy), updated clean-room Java SPDX headers, and `npm pack` legal-file assertions (`v2.0.4` and earlier remain under MIT).
- Bumped `package.json` and `package-lock.json` to `2.1.0` (derived dynamically into `MCP_SERVER_VERSION`), updated `SECURITY.md` supported versions to `2.1.x`, and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check` (`366/366` automated tests passing), `npm run test-mcp -- --protocol-only` (`devgen-lite-mcp-server@2.1.0`, exact 7-tool catalogue), `npm pack --dry-run` (verifying `LICENSE`, `NOTICE`, and `TRADEMARKS.md`), and `npm audit --omit=dev` (`0` vulnerabilities).
- Live physical-device smoke test performed on Xiaomi Pad 6 (`Android 14 / API 34`, HyperOS, `144Hz`) verifying `includeGfxStats`, `resetGfxStats`, `PROFILEDATA` (`117` profiled frames, `6.94ms` budget), `UNAVAILABLE` handling for a nonexistent package, and `executeShellChecked` scroll actuation.

## [2.0.4] - 2026-12-28

### Security & Privacy
- Added an optional `sensitive` flag to `assertShellOutputSucceeded()` (moved to the dependency-neutral leaf module `src/device/runtime-constants.ts` and re-exported from `src/device/adb-bridge.ts`, zero circular imports) and passed `sensitive = true` in `typeLinesWithEnter()` (`src/touch/touch-engine.ts`) so exit-0 error stdout from `input text` throws `Text input failed [sensitive payload omitted]` without leaking raw payload lines or substrings (#113).
- Added multiline per-line redaction defense-in-depth in `FrictionLogger.sanitizeError()` (`src/mcp/friction-logger.ts`), splitting on `/\r?\n/` with a trimmed minimum-length `>= 4` and enum-allowlist guard so short lines cannot corrupt ordinary error text (#113).
- Guarded `encodeURIComponent(value)` in `FrictionLogger.sanitizeError()` with `try/catch` so unpaired UTF-16 surrogates (`\uD800`, `\uDC00`) never throw `URIError` / JSON-RPC `-32603` or skip `FrictionLogger.record()` `stderr` logging, while preserving all other redaction variants (#113).

### Fixed
- **Motion Reel Trigger Verification (#113):** Applied `assertShellOutputSucceeded(triggerOut, 'Motion trigger')` in `executeMotionTrigger()` (`src/vision/slice-helper.ts`) so exit-0 shell error stdout triggers existing `screenrecord` cleanup and no-retry handling.

### Changed
- Bumped `package.json` and `package-lock.json` to `2.0.4` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Added regression tests in `src/testing/test-execution.ts`, `src/testing/test-mcp-safety.ts`, and `src/testing/test-visual-integrity.ts` (`358/358` automated tests passing) (#113).

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check`, stdio protocol handshake (`npm run test-mcp -- --protocol-only`), `npm pack --dry-run`, and `npm audit --omit=dev`. Live Android device smoke testing was **not** performed for this patch batch.

## [2.0.3] - 2026-12-28

### Security & Privacy
- Fixed serial redaction regression in `src/mcp/server.ts` by passing the trimmed explicit or auto-resolved concrete device serial (`resolvedSerialForLog`, excluding `'default'`) as `extraSensitiveValues` into `FrictionLogger.sanitizeError()`, preventing serial exposure in MCP error responses and `stderr` diagnostic JSON (#111).
- Fixed `FrictionLogger` allowlist lookup regression in `src/mcp/friction-logger.ts` by replacing plain-object `safeEnumValues` with a prototype-safe `Map<string, ReadonlySet<string>>`, preventing `TypeError` / JSON-RPC `-32603` errors when requests contain prototype property names (`constructor`, `toString`, `valueOf`, `__proto__`, `hasOwnProperty`) (#111).

### Fixed
- **Validation, Cancellation & Shell Verification (#111):**
  - Rejected explicit non-string `args.action` values (`null`, numbers, booleans, objects, arrays) in both `devgen_lite_dispatch_gesture` and `devgen_lite_input_keyboard` before any tap, autofocus, or text side effects, while preserving omitted-`action` (`undefined`) inference.
  - Threaded optional `AbortSignal` through `AdbBridge.getResolution()` and `AdbBridge.getKeyboardState()` (rethrowing abort errors even when `requireVisibilityEvidence` is `false`), forwarded `signal` to both probes in `dismissKeyboard()`, and added a post-`postState` abort check so cancelled dismissals never resolve as `dismissed`.
  - Moved `assertShellOutputSucceeded()` to `src/device/adb-bridge.ts` (re-exported from `touch-engine.ts`, zero circular imports) and applied exit-0 error-stdout verification consistently across `typeLinesWithEnter` (`input text` and `keyevent 66`), clipboard paste (`keyevent 279`), `clearFocusedInput` batches, auto-submit (`keyevent 66`), and `dismissKeyboard` (`keyevent 4`).

### Changed
- Bumped `package.json` and `package-lock.json` to `2.0.3` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Added regression tests in `src/testing/test-execution.ts` and `src/testing/test-mcp-safety.ts` (#111).

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check`, stdio protocol handshake (`npm run test-mcp -- --protocol-only`), `npm pack --dry-run`, and `npm audit --omit=dev`. Live Android device smoke testing was **not** performed for this patch batch.

## [2.0.2] - 2026-12-28

### Security & Privacy
- Replaced key-wide `action`/`direction`/`velocity` redaction exemptions in `FrictionLogger.sanitizeError()` with an explicit value allowlist (`safeEnumValues`) so valid enum literals remain readable (preserving the PR #101 `"in"` vs `"Invalid"` fix) while non-allowlisted strings are redacted in both exact-case and lowercased forms (#109).

### Fixed
- **Safety & Validation (#109):**
  - Validated `devgen_lite_dispatch_gesture` `action` against an explicit allowlist (`ALLOWED_GESTURE_ACTIONS`), throwing on unknown explicit actions (e.g., `double_tap`, `hover`) instead of silently falling through to `devgen_lite_tap`.
  - Moved `devgen_lite_input_keyboard` (`action: 'text'`) validation (`text`, `clearFirst`/`clearCount` coupling, and numeric/range checks) before the autofocus tap and 300ms sleep.
  - Enforced an explicit upper bound (`MAX_CLEAR_COUNT = 2000`) on `clearCount` in `clearFocusedInput()` and pre-autofocus validation (`0..2000` allowed).
  - Rejected non-string or whitespace-only `args.serial` before lock acquisition and pinned concrete resolved serials (`targetSerial !== 'default'`) onto shallow-cloned handler arguments so downstream `resolveActiveSerial()` calls stay bound to the locked device; hardened `AdbBridge.resolveActiveSerial()` to reject non-string/whitespace-only explicit values and trim valid ones.
  - Reused `assertShellOutputSucceeded()` on `devgen_lite_input_keyboard` (`action: 'key'`) to catch exit-0 error stdout from `input keyevent`.
- **Cancellation & Cache Reliability (#109):**
  - Threaded optional `AbortSignal` through `typeLinesWithEnter`, `clearFocusedInput`, `inputText` keyboard dismissal, and `AdbBridge.dismissKeyboard()` (using `sleepAbortable` and rethrowing aborts instead of swallowing into `unknown`).
  - Guarded `cachedClipBySerial.delete(serial)` in `SliceHelper` with `cachedClipBySerial.get(serial)?.clipId === clipId` so missing/expired `clipId` lookups never evict a different live clip's metadata on the same serial.

### Changed
- Bumped `package.json` and `package-lock.json` to `2.0.2` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Added regression tests across `src/testing/test-execution.ts`, `src/testing/test-mcp-safety.ts`, and `src/testing/test-visual-integrity.ts` (#109).

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check`, stdio protocol handshake (`npm run test-mcp -- --protocol-only`), `npm pack --dry-run`, and `npm audit --omit=dev`. Live Android device smoke testing was **not** performed for this patch batch.

## [2.0.1] - 2026-12-28

### Changed
- Unified MCP text-output formatting and added scannability icons across `devgen_lite_input_keyboard`, `devgen_lite_dispatch_gesture`, and `devgen_lite_capture_motion_reel` to match `devgen_lite_inspect_screen`'s clean section/bullet layout (#106, #107). Eliminated bracket-stuffed `Details` blobs and duplicate payload/dimension repetition; unified input observation vocabulary (`EXACT_MATCH`, `NORMALIZED_MATCH`, `MASKED_UNVERIFIABLE`, `UNVERIFIABLE`, `FAST_PATH_DISPATCHED`); added missing `> 🛡️` epistemic boundary lines across `key`, `dismiss_keyboard`, `press_and_hold`, `flick`, `swipe`, and `pinch`; standardized `Next Screen Elements` format (`- "Label" @ (x, y) [id]`); preserved `inspectFeedback`'s neutral-icon-only constraint (zero `✅`/`⚠️`) and machine-copyable motion-reel telemetry tokens (`clipId="..."`, `coordSpace=physical`, `telemetryUnionBounds=`, `schema=`, `telemetry=`). Left `devgen_lite_inspect_screen`, `devgen_lite_capture_screen`, `devgen_lite_wait_for_change`, and `devgen_lite_get_app_telemetry` byte-for-byte unchanged.
- Bumped `package.json` and `package-lock.json` to `2.0.1` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

### Docs
- Aligned `README.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`, `instructions.md`, `SKILL.md`, `android-helpers/README.md`, and PR/Release templates with `v2.0.0` (removed dead `evidenceBoundary`/`liveEvidence` references and stale architecture test assertion, documented PR #102 AST policy verification and PR #103 `clipId` metadata binding / `AbortSignal` paths) (#105). Syncs the updated `README.md` to the npm package page.

### Validation Notes
- Verified locally and in CI via `npm run check:privacy`, `npm run check`, stdio protocol handshake (`npm run test-mcp -- --protocol-only`), and `npm pack --dry-run`. Live Android device smoke testing was **not** performed for this patch batch.

## [2.0.0] - 2026-12-28

### Breaking Changes & Removed
- Removed `devgen_lite_extract_motion_physics` and `src/vision/motion-physics-engine.ts`; streamlined `devgen_lite_capture_motion_reel` schema prose and aligned architecture checks, docs, and tests to the 7-tool catalogue (`-1,048` net lines across 15 files) (#98).

### Changed
- Removed 4 post-refactor dead leftovers (`endX`/`endY` → `x2`/`y2` in `friction-logger.ts`, unused `MotionTracker.downscalePng`, unused decoded PNG capture fields, and orphaned `CLONING_EVIDENCE_BOUNDARIES`) (#100).
- Bumped `package.json` and `package-lock.json` to `2.0.0` (derived dynamically into `MCP_SERVER_VERSION`), updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`, and updated `SECURITY.md` supported version line from `1.1.x` to `2.0.x`.

### Fixed
- `devgen_lite_get_app_telemetry` / `TelemetryService`: invalidated settled freshness after `measureLaunchSpeed: true` (including on benchmark failure) and threw `AbortError` instead of returning `null` on a pre-aborted `AbortSignal` (#99).
- `ScreenCaptureService.captureRegion()`: scoped `lastCapturedFrames` per device serial (`Map`) and returned `parsedPng` directly from internal capture to eliminate cross-device crop races; wired `pruneCapturedFrames()` into `DevGenLiteMcpServer.pruneDeviceCaches()` (#101).
- Updated stale PR #96 references in `README.md` (capability row and Example #4), `ARCHITECTURE.md`, and `src/testing/test-execution.ts` to point `text`, `key`, and `dismiss_keyboard` to `devgen_lite_input_keyboard` (#101).
- `devgen_lite_input_text`: invalidated settled freshness before `clearFocusedInput()` when `clearFirst: true` so the post-clear settle baseline never reuses a pre-clear hierarchy (#101).
- `FrictionLogger.sanitizeError()`: excluded safe enum keys (`action`, `direction`, `velocity`) from substring redaction so values like `direction: "in"` do not corrupt words like `"Invalid"`, while keeping `text` and `extraSensitiveValues` strictly redacted (#101).
- Disconnect cache pruning: added optional per-serial `SliceHelper.clearDeploymentCache(serial?)` and `SubconsciousAnomalyRadar.clearIncidentCache(serial?)` / `pruneIncidentCache(activeSerials)` and wired them into `AdbBridge.listDevices()` and `clearDeviceCaches()` (#101).
- `SliceHelper` `clipId` scaling & metadata: gated `wantsNativeResolution` with `!reusedClip` to fix Step 2 small-crop scaling (`≤ 640px`) on `> 1920px` displays; bound per-serial `cachedClipBySerial` metadata (`physicalSize`, post-fallback `recordingSize`); failed cleanly on orientation change or missing metadata; pruned clip metadata on disconnect via `SliceHelper.pruneClipMetadata()` (#103).
- Cancellation forwarding: forwarded existing `AbortSignal`s to `DexDeployer.ensureDeployed`, `captureRegion`, `captureFrame`, `detectLayoutShift`, and `tapWithFeedback` (#103).
- Validation & diagnostics: rejected unknown keys in `parseTriggerAction()` matching `additionalProperties: false`; included `package` in `resolveDiagnosticTargetPackage()` and `settleTimeoutMs` in `computeSlowToolThreshold()` (#103).

### Security & CI
- Enforced AST security policy verification (`verifySliceHelperConsistency()`) and 9 negative mutation tests for `DevGenSlice` in `scripts/verify-dex.mjs` and `scripts/test-dex-integrity.mjs` without weakening `MAX_CLEAN_ROOM_HELPER_DEX_BYTES` (`32_768` B) for smaller helpers (#102).

### Validation Notes
- Live on-device smoke testing was **not** performed for this release batch; validation relies on device-independent automated checks, DEX reproducibility verification, and stdio protocol handshake testing.

## [1.1.5] - 2026-12-28

### Added
- Read-only CLI subcommands (`--help`, `--version`, `doctor`, and `doctor --print-config [standard|vscode|kilo]`) reusing `adb-bridge` helpers with zero disk writes and serial-redaction guidance (#94).
- MCP tool `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on all 8 registered tools (#95, #96).
- New `devgen_lite_input_keyboard` tool (`text`, `key`, `dismiss_keyboard`) split cleanly from `devgen_lite_dispatch_gesture` (total: 8 tools), with runtime `TOOL_ALLOWED_PROPERTIES` rejection coverage for removed/cross-tool keys (#96).

### Changed
- Promoted `npx -y devgen-lite` to a top-level README Quickstart (with Windows `cmd /c` fallback and local-clone shadowing warning), updated `.agents/mcp_config.example.json`, and updated `SECURITY.md` supported version line from `1.0.x` to `1.1.x` (#94).
- Rewrote tool descriptions with `adb`-replacement opening triggers, slimmed `initialize.instructions` (`3,274` → `1,174` chars on #95; `1,287` chars after #96), and kept full `OPERATIONAL_GUIDANCE` lazy-loaded inside the `devgen_lite_hardware_instrument` prompt (#95, #96).
- Bumped `package.json` and `package-lock.json` to `1.1.5` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

### Fixed
- `devgen_lite_input_keyboard`: `autoFocus: false` with a focus selector no longer forces `clearFirst = true` (#96).

### Breaking Changes & Migration
- **Tool split:** `text`, `key`, and `dismiss_keyboard` actions (and properties `text`, `keyCode`, `autoFocus`, `clearFirst`, `clearCount`, `submit`, `dismissKeyboard`, `verifyDelivery`) moved from `devgen_lite_dispatch_gesture` to `devgen_lite_input_keyboard`. Legacy `tap` + `text` fallback was removed; for unlabeled coordinate-only fields, tap via `devgen_lite_dispatch_gesture` first, then call `devgen_lite_input_keyboard` with `autoFocus: false`.
- **Removed duplicate aliases:** `endX`, `endY`, `toX`, `toY` → use `x2`, `y2`; `tag`, `testTag` → use `targetTag`; `pressEnter` → use `submit`.

## [1.1.4] - 2026-12-28

### Added
- `devgen_lite_capture_motion_reel` / `devgen.DevGenSlice`: single-pass `MediaExtractor` + `MediaCodec` YUV_420_888 raw `16×16` block-mean telemetry sensor and deterministic 2-step AI workflow (with `MediaMetadataRetriever` fallback), returning `clipId`, `decodeEngine`, `physicalSize`, `recordingSize`, `fps`, `telemetrySchema`, `telemetryGrid`, physical-px `telemetryUnionBounds`, verbatim `telemetry` tuples (`[tMs, pkDelta, blk1, blk2, blk4, blk10, x, y, w, h]`), and `frames[].actualPtsMs` badges (`DEX 038`, `42,072` B, SHA-256 `3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960`) (#86, #87, #88).
- `devgen_lite_capture_motion_reel`: adaptive `timestampsMs[]` (`1–30` sorted/deduped exact ms targets, mutually exclusive with `startMs`/`endMs`/`intervalMs`/`frameCount`), `clipId` caching with `startMs`/`endMs` window slicing, `intervalMs` (`16–500`), `maxPerSheet` (`1–30`) multi-sheet spill with zero silent dropping, and chunked Windows-safe `DexDeployer` base64 upload (#73, #74, #77, #80, #81, #87).
- `DexDeployer`: best-effort post-deploy pruning of superseded same-helper `devgen-lite-*-cleanroom-*.dex` files on device while preserving the active hashed file, other helpers, and legacy `devgen-lite-{clip,inspect,pinch}.dex` fallbacks (#91).

### Changed
- `devgen_lite_capture_motion_reel`: replaced heuristic auto-trim/auto-crop and eager Step 1 tile conversions with deterministic 2-step slicing — Step 1 full-frame uncropped overview + raw YUV telemetry, defaulting to `1920px @ 12 Mbps` capture (`<=640px` native `2880px @ 20 Mbps` remains an optional new re-record only after Step 1 `telemetryUnionBounds` confirms fit), and Step 2 `clipId` re-slice with `crop` and primary `timestampsMs[]` (#78, #82, #86, #88, #89).
- Exposed verbatim raw YUV `telemetry` rows and `telemetryUnionBounds=` in Step 1 MCP `content[0].text` (aligned with `structuredContent`) plus an inline `Next (Step 2):` cue (omitted on `reusedClip: true`), and tightened `DEVGEN_SERVER_INSTRUCTIONS`, `tools/list` descriptions (`crop` Step-2-only, `startMs`/`endMs` VFR `timestampsMs[]` note), `README.md`, `instructions.md`, and `SKILL.md` for naive-prompt reliability (#88, #89, #90, #91).
- Bumped `package.json` and `package-lock.json` to `1.1.4` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

### Fixed
- `devgen_lite_capture_motion_reel` / `motion-handlers.ts`: branched `Next (Step 2):` when `telemetryUnionBounds` is `none` (sub-threshold) to direct inspecting the Step 1 overview image directly, clarified `effectiveIntervalMs` text label as `avg requested gap`, and replaced internal `high_fps capture` wording in expired `clipId` errors with `devgen_lite_capture_motion_reel call` (#91).
- `devgen_lite_wait_for_change` & `AdbBridge`: guarded against `dumpSource`-switch false positives, empty dumps, deadline overruns, and stale freshness caching; propagated `AbortSignal` across FIFO queues, `LaunchSpeedometer`, motion tools, and `SliceHelper`; pruned disconnected serial caches; capped binary streams at `16 MiB`; fixed boundary-aware `CrashRadar` package matching, `pidof`, `serial` trimming, and landscape display-size resolution (#68, #69, #70, #71, #72).
- `devgen_lite_dispatch_gesture`: wired settle `initialDumpSource` + `AbortSignal` parity, `pinch` freshness invalidation, end-coordinate alias routing, and `input_text` deduplication (#69).

### Removed
- Removed internal `burst` fallback path and dead burst code from `devgen_lite_capture_motion_reel`, unifying on the single `screenrecord` + `DevGenSlice` pipeline (#79).
- Removed heuristic `autoTrim`, `autoCrop`, and `focusPoint` logic from `DevGenSlice` and `slice-helper.ts` in favor of deterministic 2-step AI slicing (#86).

## [1.1.3] - 2026-12-27

### Added
- `devgen.DevGenInspect` multi-window split-pane support (`DEX 038`, `12,232` B, SHA-256 `5d4325000935f3cb9349ddb735b48a8aa42d49263e5539e4a6e47ec2d02c2195`): enabled `AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS` and public `UiAutomation.getWindows()` to serialize visible `TYPE_APPLICATION` split-pane / multi-window roots deterministically (excluding `TYPE_SYSTEM`, `TYPE_INPUT_METHOD`, and overlay windows, recycling nodes/windows in `finally`, and falling back cleanly to `getRootInActiveWindow()`) (#66).

### Fixed
- `UiNodeFinder.parseDisplayDimensions()`: fixed unscoped multi-root union bounds calculation across sibling top-level `<node>` roots so split-pane and side-by-side split-screen hierarchies are no longer clipped to the first `[0,0]` root, with unit tests covering both same-package split-pane and cross-package split-screen XML (#66).

### Changed
- Lean MCP startup context & tool routing: reduced `tools/list` footprint by 47.3% (`~6,287` → `~3,316` est. tokens) and worst-case combined startup context by 55.6% (`~13,682` → `~6,079` est. tokens) without breaking any tool names, parameter aliases, or `structuredContent` outputs; removed `outputSchema` registration overhead on `devgen_lite_inspect_screen` (still validated in tests), deduplicated `AGENTS.md` / `instructions.md` / `SKILL.md`, fixed stale `DEVGEN_SERVER_INSTRUCTIONS`, and sharpened `Use when / Skip when` routing across overlapping tools (#65).
- Bumped `package.json` and `package-lock.json` to `1.1.3` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

## [1.1.2] - 2026-12-27

### Added
- `devgen_lite_inspect_screen` / `devgen.DevGenInspect`: exported `visible-to-user` via `AccessibilityNodeInfo.isVisibleToUser()`, added exception-only `[hidden]` tags and selector deprioritization (preserving lone hidden matches), and replaced hardcoded `rotation="0"` with real display rotation via `IWindowManager.getDefaultDisplayRotation()` (omitting `rotation` when unavailable). Reproducibly rebuilt `DEX 038` (`9,200` B, SHA-256 `d17e6caada528d1d8573b4e1748977f9f9dbe3c6fbc5268420814bff379901b5`) (#62).
- `devgen_lite_inspect_screen`: surfaced `dumpSource` (`devgen_inspect` | `uiautomator_compressed` | `uiautomator`) and `fallbackReason` provenance with an exception-only text notice on fallback, plus exception-only `[disabled]`/`[checked]`/`[selected]` clickable state tags (#61).

### Fixed
- `devgen_lite_extract_motion_physics`: single-pass native PNG decode (reusing decoded buffer + `rawHashMatch`), blank/`FLAG_SECURE` detection (`checkBlank: true` + exception-only notice), runtime `swipeDirection` validation, monotonic non-negative elapsed-time guard, aligned 3-decimal rounding and `"intermediate frame(s)"` labels, compact `Provenance:` line, and removed stale preset wording from `SKILL.md` (#60).
- UI inspection & `UiNodeFinder`: package-scoped `scrollAreas`, `getDiagnosticHint`, `computeTreeComplexity`, and `computeHierarchyDelta`; fixed multi-root sibling handling in `buildHierarchyTree`; honest default `getKeyboardState()` probe failures (`probeSucceeded: false`, `keyboardVisible: undefined`, `occludedY: null`); anchored attribute/bounds parsing; exact-match preference for `targetText`/`targetDesc` and `findElement` tie rejection; removed duplicate count-only `reportSections` headers; and updated docs parity (`README.md` 4 DEX helpers, `SKILL.md` disabled-control rule) (#61).
- Touch & gesture hardening: strict non-negative safe-integer `keyCode` validation + settled cache invalidation on `key`, safe `swipeCurve()` fallback with best-effort `CANCEL`/`UP` on post-`DOWN` error (never dispatching a duplicate `input swipe`), exception-only `[disabled]`/`[hidden]` resolved tap notices, `settle: false` honored on `flick`/`swipe` (omitting `revealsContent` when skipped), clamped `dwellMs`/`holdDurationMs` reporting, bounded `PinchHelper` timeout, zero-overhead rotation-change resolution cache invalidation, Unicode code-point counts for `input_text`, `tapElement` scoping, and docs parity (#63).

### Changed
- Bumped `package.json` and `package-lock.json` to `1.1.2` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

## [1.1.1] - 2026-12-27

### Added
- `devgen_lite_capture_motion_reel`: synchronized `triggerAction` (`tap` | `swipe` | `key`) and `triggerDelayMs` support for both `burst` and `high_fps` modes, with strict input validation (preventing shell injection on keycodes), `AdbBridge.startShell` async process handle, and explicit host-side timing provenance (`timingSource: "host_adb_dispatch"`, `offsetReference: "frame_0_timestamp" | "screenrecord_spawn"`) (#56).
- `devgen.DevGenSlice` honesty upgrade: per-frame `usedSyncFallback` + top-level `syncFallbackCount` (`OPTION_CLOSEST` → `OPTION_CLOSEST_SYNC`), exact pixel-identical `isDuplicateOfPrevious` + top-level `duplicateFrameCount` (via public `Bitmap.sameAs`), factual notices when either count is `> 0`, compact `[sync-fallback]` / `[dup]` tile tags, and reproducibly rebuilt DEX (`DEX 038`, `10,772` bytes, SHA-256 `00b0d63eacf53302bc967191aa850a7f0cab602722f7adbbfca885e04b1590d6`) (#58).

### Fixed
- `devgen_lite_get_app_telemetry`: formatted missing (`undefined`) RAM, CPU, and frame/jank metrics explicitly as `"not measured"` while preserving genuine numeric `0` readings, and added a warning when `gfxinfo` reports `0` total frames rendered (#57).
- `high_fps` teardown safety: replaced local-only `adb` kill with scoped CSPRNG pidfile tracking stopping only this invocation's remote `screenrecord` PID (`kill -INT`, bounded poll, `kill -KILL` fallback — never global `pkill`/`killall`), awaiting handle exit before deleting `.mp4`, `.png`, and `.pid` (#57).
- Anti-hallucination notices & timing honesty: emitted `zeroDurationNotice` when `screenrecord` reports `videoDurationMs === 0`, changed `burst` `effectiveFps` to `null` (`"not measured"`) when timestamps do not advance, and clarified host-side ADB dispatch timing in `formatTriggerActionSummary` (#57).
- Documentation parity across `instructions.md`, `AGENTS.md`, `README.md`, `SKILL.md`, and `src/mcp/server.ts` covering `burst` / `high_fps`, `DevGenSlice`, `triggerAction`, `triggerDelayMs`, `isBlank`, `usedSyncFallback`, `isDuplicateOfPrevious`, `videoDurationMs === 0`, and `effectiveFps: null` (#57, #58).

### Changed
- Bumped `package.json` and `package-lock.json` to `1.1.1` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

### Live Hardware Verification
- Validated on Xiaomi Pad 6 (`73de4a97`, Android 14 / API 34): dynamic `high_fps` + `triggerAction` (`KEYCODE_APP_SWITCH`, `videoDurationMs: 1313ms`, 6 unique tiles, `syncFallbackCount: 0`, `duplicateFrameCount: 0`, `timingSource: "host_adb_dispatch"`), forced mid-record abort terminating active `screenrecord` PID `2897` in `417ms` with zero leftovers, and telemetry `"not measured"` check with zero `"undefined"` strings.

## [1.1.0] - 2026-12-27

### Added
- `devgen_lite_capture_screen`: wired `isBlank` (near-black / `FLAG_SECURE`) detection with factual notices, returned bounds-clamped `crop` alongside `requestedCrop`, `screenWidth`, and `screenHeight`, and exposed `capturedAt`, `byteLength`, and `latencyMs` across full-frame, crop, and deduplicated responses (#50).
- `devgen_lite_capture_screen`: added pre-decode raw PNG SHA-256 hash deduplication skipping `PNG.sync.read`, downscaling, blank scanning, and re-encoding when raw bytes and effective scaling match the previous capture (#51).
- `devgen_lite_capture_motion_reel`: added configurable `frameCount` (`2–8`, default `3`), default `maxDimension: 1024`, single-pass PNG decode/scaling, consecutive frame deduplication omitting duplicate Base64 image blocks, and factual per-frame/reel-level `timestampMs`, `offsetMs`, `intervalMs`, `latencyMs`, `byteLength`, `isBlank`, and `effectiveFps` metadata (#52).
- Clean-room reproducible `devgen.DevGenSlice` DEX helper (`android-helpers/src/devgen/DevGenSlice.java`, `DEX 038`, `10,096` bytes, SHA-256 `40f54ad0fd7f5ca2026069c2c8329b8ae874618e14e32e1658a9da4b57bc5d4f`) using `MediaMetadataRetriever` over a public `MediaDataSource` / `RandomAccessFile` wrapper for on-device MP4 Contact Sheet PNG + JSON extraction (#53).
- `devgen_lite_capture_motion_reel` `mode: "high_fps"`: hardware 60fps `screenrecord` + on-device `DevGenSlice` returning a single Contact Sheet PNG (`emittedImageCount: 1`), scaled crop support, strict `finally` temp-file cleanup, and `BLANK_FRAME_NOTICE` reporting while keeping `mode: "burst"` unchanged as default (#54).

### Changed
- Simplified `devgen_lite_extract_motion_physics` by dropping heuristic motion preset labels and keeping factual raw pixel-diff timeline evidence (#49).
- Removed stale `1.0.4` version pin from `npx` install examples in docs (#48).
- Bumped `package.json` and `package-lock.json` to `1.1.0` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

## [1.0.5] - 2026-12-27

### Changed
- Reconciled `DevGenPinch` status in `README.md` and `ARCHITECTURE.md` and centralized DEX metadata (byte sizes, SHA-256 digests, and CI provenance) in `android-helpers/dex-manifest.json` (`7673d48`).
- Removed `PROGRESS.md` and cleaned up stale references in `AGENTS.md`, `CONTRIBUTING.md`, and `src/touch/pinch-helper.ts` (`7673d48`).
- Converted `FrictionLogger` to stateless `stderr`-only JSON diagnostics (zero disk I/O; removed `.devgen/logs/friction.jsonl`, `DEVGEN_FRICTION_LOG_DIR`, and `DEVGEN_FRICTION_LOG_PACKAGES`) while preserving all redaction and pseudonymization invariants (`7673d48`).
- Bumped `package.json` and `package-lock.json` to `1.0.5` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.

## [1.0.4] - 2026-12-27

### Changed
- Activated reproducible clean-room `DevGenPinch` **DEX 038** (`7,396` bytes, SHA-256 `54536cf5f1655c0319bb068f7744d7477bc524e11e01b306194c10f89c5fae00`, CI runs `52075156483` / `52077047045` / `52082714942`) strictly for **Android 14 / API 34** (`ACTIVE_PINCH_TARGET = 'cleanRoom'`, single-digest pinned `TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST`, no hidden-API exemptions) (`3e9e9d7`, #43, #44, #45, #46).
- Enforced strict single-line `sha256sum` verification (`requireSha256: true`, immutable SHA-256-derived remote path, no `wc -c` fallback) and fail-closed behavior (`DexDeploymentError` on integrity/hash failure; `PinchHelperError('UNSUPPORTED_API_LEVEL')` on strict API checks for unsupported or unknown SDK levels).
- Retained safe routing to `legacyEmbedded` (`DEX 035`, `4,268` bytes) for non-API-34 (including API 35+) and unknown SDK levels without deploying the clean-room DEX.
- Bumped `package.json`, `package-lock.json`, and `README.md` to `1.0.4` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Aligned repository documentation and `DevGenPinch` CI metadata (#41).

### Fixed
- Eliminated `DevGenPinch` exit lag and switched dual-pointer injection to deadline-based pacing (#42).

## [1.0.3] - 2026-12-27

### Changed
- Added GitHub Actions OIDC npm Trusted Publishing workflow (`.github/workflows/publish.yml`) supporting `v*` tag pushes and manual `workflow_dispatch` with strict semver/commit verification, least-privilege permissions (`contents: read`, `id-token: write`), `npm >= 11.5.1` enforcement, duplicate-version checks, and automatic provenance without npm tokens (`376d2b3`).
- Bumped `package.json` and `package-lock.json` to `1.0.3` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Normalized `package.json` `bin.devgen-lite` from `"./dist/mcp/index.js"` to `"dist/mcp/index.js"` (matching `package-lock.json` and eliminating the npm 12 publish normalization warning).

## [1.0.2] - 2026-12-27

### Added
- Clean-room MIT-licensed Java sources and CI reproducibility builds for `devgen.DevGenInspect` and `devgen.DevGenPinch` under `android-helpers/src/devgen/`, generalized multi-helper `npm run build:dex`, and extended `.github/workflows/dex-reproducibility.yml` double-build + static `dexdump -d` policy checks (#30).
- Non-breaking `revealsContent` feedback on scroll gestures and observational `keyboardVisible: boolean` field alongside `isKeyboardOpen: boolean` (#32).
- Zero-dependency `<hierarchy>...</hierarchy>` structural completeness and XML 1.0 character-safety validator (`extractCompleteHierarchyXml`) in `src/touch/ui-node-finder.ts` (#37).
- Dependency-neutral leaf module `src/device/runtime-constants.ts` removing circular imports between `src/device/` and `src/touch/` (#37).

### Changed
- Activated reproducible clean-room `DevGenInspect` **DEX 038** (`8,556` bytes, SHA-256 `20013c8e0aa385ef625e344e354602717b649043af9c69c30d51a610cef2cbc3`, CI runs `52052682869` / `52056670918` / `52057419986`) strictly for Android 14 (API 34) (`ACTIVE_INSPECT_TARGET = 'cleanRoom'`, `TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST` pinned to the single verified digest, `requireSha256: true`, `status: "promoted_android14_api34"`) (#36, #38). Non-API-34 and unknown SDK levels continue routing safely to `legacyEmbedded` (`DEX 035`, `5,832` bytes) without deploying the clean-room DEX.
- Verified clean-room `DevGenInspect` on Xiaomi Pad 6 (`73de4a97`, Android 14 / API 34, HyperOS `OS2.0`) both via direct `app_process` (`678.925 ms` cold / `427.135 ms` warm in #35; `517.376 ms` cold / `513.776 ms` warm in #37) and post-merge live stdio MCP `devgen_lite_inspect_screen` end-to-end smoke test on `b6285b88` (`1723.419 ms` cold with deploy / `1140.456 ms` warm, `55` nodes, `185` Bengali + `1` supplementary code point, `0` residual processes, `0` accessibility proxy connections, temp DEX removed).
- Bumped `package.json` and `package-lock.json` to `1.0.2` (derived dynamically into `MCP_SERVER_VERSION`) and updated the version-pinned handshake assertion in `src/testing/test-mcp-safety.ts`.
- Updated repository references and setup/compatibility documentation (`e0bd700`, `27a07e3`, #29).

### Fixed
- Supported symlinked npm `bin` execution in `src/mcp/index.ts` for `npx` compatibility (#31).
- Corrected vertical and horizontal scroll diagnostic hints to match finger-movement semantics (#32).
- Restored bounded post-`connect()` root-window polling (`20 × 25 ms`) with interrupt-safe cleanup in `DevGenInspect.java` (#34) and eliminated post-`main()` ART teardown latency via unconditional `System.exit(code)` after `finally` cleanup (#35).
- Hardened clean-room `DevGenInspect` and `DevGenPinch` helpers: code-point-aware XML escaping, narrowed hidden-API exemptions, deterministic `DEVGEN_INSPECT_ERR:*` fail-fast handling, `injectInputEvent()` return-value checking, and best-effort `ACTION_CANCEL` cleanup on rejected pinch injections (#33).
- Separated `DexDeploymentError` and `AbortError` propagation from ordinary recoverable runtime failures in `AdbBridge.dumpUiHierarchy()`, `TouchEngine.clearFocusedInput()`, `TouchEngine.inputText()` post-paste verification (#37), and `DevGenLiteMcpServer.readInteractionSource()` / `observeContactOutcome()` (#38; post-contact handler callers intentionally catch observation failures so already-dispatched contact results are preserved and reported as `UNAVAILABLE` where appropriate).

### Known Limitations
- Physical-device verification is limited to **Xiaomi Pad 6, Android 14 / API 34 (HyperOS `OS2.0`)**.
- Root-window exhaustion (`exit 3`), `InterruptedException` (`exit 5`), synthetic invalid XML edge cases, and non-API-34 live hardware remain host-verified only (mitigated by strict `[34]` gate routing to `legacyEmbedded`).
- Clean-room `DevGenPinch` (`DEX 038`, `7,208` bytes, CI-reproducible in runs `52056670918` / `52057419986`) remains unprovisioned with `activeTarget: "legacyEmbedded"` (`DEX 035`, `4,268` bytes).

## [1.0.1] - 2026-12-26

### Changed
- Promoted reproducible clean-room `DevGenClip` **DEX 038** (`8,556` bytes, SHA-256 `a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`) as the active production clipboard target (`ACTIVE_CLIP_TARGET = 'cleanRoom'`, pinned in `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST`). Legacy `DevGenClip` DEX 035 (`2,948` bytes) is retained only for internal explicit opt-out and rollback.
- Updated `src/mcp/server.ts` to derive `MCP_SERVER_VERSION` dynamically from `package.json` (`1.0.1`) instead of using a hardcoded `'1.0.0'` string, with `package.json` and `package-lock.json` bumped to `1.0.1`.
- Expanded automated tests, Node.js `22.x` / `24.x` CI checks, DEX reproducibility verification, and controlled physical-device validation on Xiaomi Pad 6 (Android 14 / API 34, HyperOS `OS2.0`).

### Fixed
- Hardened clipboard SET, ambiguous-SET recovery, and cleanup lifecycles with bounded timeout budgets, nonce-guarded metadata-only cleanup, normalized `TextInputError` reporting, and per-attempt CSPRNG UI hierarchy dump paths to isolate Stage 1 / Stage 2 operations.

### Security
- Enforced strict Android API 34 (`ro.build.version.sdk === 34`) and ADB `shell_v2` requirements before DEX deployment or clipboard mutation on both SET and CLEAR paths; unsupported environments fail closed (`UNSUPPORTED_API_LEVEL` / `SHELL_V2_UNAVAILABLE`) with no silent fallback to `legacyEmbedded`.
- Tightened `verificationSnapshot.xml` privacy redaction with exact-value and targeted embedded-substring (`>= 8` Unicode code points) masking for unfocused mirrored `TextView` nodes.
- Added regression checks asserting that the real stdio MCP handshake reports `devgen-lite-mcp-server@1.0.1` matching `package.json`.

### Known Limitations
- Physical-device validation is limited to **Xiaomi Pad 6, Android 14 / API 34 (HyperOS `OS2.0`)**.
- Non-`shell_v2` and non-API-34 environments fail closed on the clean-room clipboard path.
- The separate destructive fresh-nonce `set`→replace→`clear` verification remains **`BLOCKED`** pending explicit clipboard-empty confirmation and is not described as passed.

## [1.0.0] - 2026-12-26

### Added
- Public repository baseline with 7 stateless Android MCP tools (`devgen_lite_inspect_screen`, `devgen_lite_capture_screen`, `devgen_lite_capture_motion_reel`, `devgen_lite_wait_for_change`, `devgen_lite_dispatch_gesture`, `devgen_lite_extract_motion_physics`, `devgen_lite_get_app_telemetry`) and 1 MCP prompt (`devgen_lite_hardware_instrument`).
- Community and governance documentation (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, GitHub YAML issue forms, PR template, and release notes template).
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) with least-privilege permissions, SHA-pinned actions (`actions/checkout` v7.0.1, `actions/setup-node` v7.2.0), `npm audit --omit=dev --audit-level=high`, `npm run check`, and `npm run test-mcp -- --protocol-only`.
- Automated privacy check script (`scripts/check-privacy.mjs`, invoked via `npm run check:privacy`).

### Changed
- Updated `README.md` with Mermaid architecture diagram, real status badges, troubleshooting/FAQ, and links to community/security files.
- Expanded `ARCHITECTURE.md` with module responsibility map, MCP request sequence diagram, ADB/DEX transparency notes, error-redaction details, and build/test pipeline.
- Split `.github/dependabot.yml` into `minor`/`patch` groups for production and development dependencies, added monthly `github-actions` updates, and scoped major-version ignore rules for `typescript` and `@types/node`.
- Clarified `scroll_down`/`scroll_up` and `direction` finger-movement semantics in `devgen_lite_dispatch_gesture`.
- Replaced personal author metadata in `package.json` with `DevGen Lite Contributors` and genericized example ADB device metadata comment in `src/device/adb-bridge.ts`.

### Fixed
- Reported `0%` confidence and explicit insufficient-evidence messaging in `devgen_lite_extract_motion_physics` when fewer than 2 intermediate frames are sampled, and clearly distinguished requested, applied, and actual elapsed durations.
- Removed the duplicated `from` wording in `MotionPhysicsEngine.buildStaticProfile` when fewer than 2 frames are sampled.

### Security
- Patched transitive npm vulnerabilities via non-breaking `npm audit fix` (`cross-spawn` `7.0.6` → `7.1.2`, `hono` `4.13.19` → `4.13.28`, `minimatch` `11.0.9` → `11.0.23`, `@isaacs/nonrecursive-glob-match` `1.1.0` → `1.1.13`, `brace-expansion` `5.0.13` → `5.1.6`).
- Enabled GitHub Private Vulnerability Reporting, Dependabot alerts, Dependabot security updates, secret scanning, and push protection.
