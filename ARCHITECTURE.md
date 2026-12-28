# DevGen Lite — Architecture & Technical Design

## Responsibility boundary

DevGen Lite supplies live Android observations and requested gesture dispatch through a local stdio MCP server. The connected AI client interprets evidence, manages scope/approvals, and performs separately authorized implementation. DevGen Lite does not enforce external editor permissions or certify application success.

No HTML/report exporters, general shell wrappers, session cleanup tools, or heuristic safety interlocks belong in this architecture. Source inspection during discovery, audit, and execution is read-only. Reference source stays read-only during cloning.

## Runtime structure

The runtime `tools/list` catalogue is authoritative: **7 tools**. `devgen_lite_hardware_instrument` is an MCP prompt, not a tool. See [README.md](README.md) for the operation catalogue rather than maintaining a duplicate parameter table.

| Path | Responsibility |
| --- | --- |
| `src/mcp/index.ts` | CLI entrypoint with direct-execution guard and stdio server bootstrap. |
| `src/mcp/cli.ts` | Read-only CLI helpers (`--help`, `--version`, `doctor`, `doctor --print-config [standard\|vscode\|kilo]`) checking Node, ADB, and device readiness without starting the MCP server. |
| `src/mcp/server.ts` | `DevGenLiteMcpServer`: registers the 7 tools and 1 prompt, validates argument keys against `TOOL_ALLOWED_PROPERTIES`, owns per-device FIFO queues, settled-freshness window, crash/drift post-action observation, and graceful stdin/signal shutdown. |
| `src/mcp/handlers/handler-context.ts` | Shared `ServerContext` contract, settle description helpers, drift/crash alert formatting, and contact outcome collection. |
| `src/mcp/handlers/touch-handlers.ts` | Delegates `devgen_lite_dispatch_gesture` and `devgen_lite_input_keyboard` actions to `TouchEngine` (which delegates non-ASCII text input to `ClipboardHelper`). |
| `src/mcp/handlers/vision-handlers.ts` | Delegates `devgen_lite_capture_screen`, `devgen_lite_inspect_screen`, and `devgen_lite_wait_for_change`. |
| `src/mcp/handlers/inspection-evidence.ts` | Builds structured `outputSchema` payload and readable markdown for `devgen_lite_inspect_screen`. |
| `src/mcp/handlers/motion-handlers.ts` | Delegates `devgen_lite_capture_motion_reel`. |
| `src/mcp/handlers/telemetry-handlers.ts` | Delegates `devgen_lite_get_app_telemetry` to `TelemetryService` and `LaunchSpeedometer`. |
| `src/mcp/friction-logger.ts` | Stateless, non-fatal `stderr` JSON diagnostics (`ERROR`, `LATENCY_SPIKE`, `APP_CRASH`) with zero disk I/O, serial pseudonymization, argument allowlisting, and request-string redaction. |
| `src/device/adb-bridge.ts` | ADB command execution (`execFile`/`spawn`), device discovery, resolution/refresh-rate probes, keyboard state, focused-app resolution, hierarchy reads, and shell input validation (`assertSafePackageName`, `assertSafeComponentName`). |
| `src/device/crash-radar.ts` | `SubconsciousAnomalyRadar`: logcat crash/ANR inspection scoped to the active package. |
| `src/device/telemetry-service.ts` | `dumpsys` RAM/CPU/gfxinfo frame and jank parsing; reports unmeasured metrics with explicit reasons instead of `0`. |
| `src/benchmark/launch-speedometer.ts` | Cold/warm launch latency measurement via `am start -W` (clamped 1–3 iterations; force-stops the target package). |
| `src/touch/touch-engine.ts` | Physical gesture execution, target resolution, settling baseline reuse, text entry, and keyboard dismissal. |
| `src/touch/ui-node-finder.ts` | Accessibility XML parsing, Unicode-normalized selector matching, clickable/input/scroll-container summaries, and keyboard occlusion data. |
| `src/touch/gesture-math.ts` | Bezier curve trajectories, fling duration calibration, and pinch geometry. |
| `src/touch/input-sanitizer.ts` | POSIX single-quote escaping (`%s` space handling) and ASCII vs non-ASCII routing. |
| `src/touch/dex-deployer.ts` | Thread-safe, device-cached deployment of base64 DEX payloads with `chmod 444` read-only permissions, `sha256sum` verification (legacy-only `wc -c` fallback when `sha256sum` is unavailable), mandatory single-line SHA-256 verification on clean-room paths, chunked Windows-safe upload, and best-effort post-deploy pruning of superseded same-helper clean-room DEX siblings (preserving legacy `devgen-lite-{clip,inspect,pinch}.dex` fallbacks). |
| `src/touch/*-helper.ts` | DEX helpers: `clipboard-helper.ts` (`DevGenClip`, active clean-room target via `clean-room-clip-dex.ts` with pinned allowlist + API 34 / `shell_v2` fail-closed policy), `inspect-helper.ts` (`DevGenInspect`, active clean-room target via `clean-room-inspect-dex.ts` gated strictly to API 34 with `legacyEmbedded` fallback for non-API-34/unknown SDK), `pinch-helper.ts` (`DevGenPinch`, active clean-room target via `clean-room-pinch-dex.ts` gated strictly to API 34 with `legacyEmbedded` fallback for non-API-34/unknown SDK), and `src/vision/slice-helper.ts` (`DevGenSlice`, clean-room target via `clean-room-slice-dex.ts` for MP4 contact-sheet extraction; binds `clipId` to per-serial `cachedClipBySerial` `{ physicalSize, recordingSize }` metadata, fails closed on orientation/dimension change or missing metadata, and prunes disconnected serials via `SliceHelper.pruneClipMetadata()`). All four clean-room helpers enforce `requireSha256: true`. Exact digests, byte sizes, and CI provenance live in `android-helpers/dex-manifest.json`; clean-room Java sources live under `android-helpers/src/devgen/`. |
| `src/vision/screen-capture.ts` | `screencap` capture, aspect-preserving downscaling (1440 px default long-edge cap), cropping, and deduplication. |
| `src/vision/png-codec.ts` | Safe single-pass PNG decode helper (`pngjs`). |
| `src/vision/motion-tracker.ts` | Unified sampled MP4 contact-sheet orchestration (`capture_motion_reel` via `SliceHelper`), layout-shift sampling, and unlabeled clickable icon metadata. |
| `src/types/operational-contract.ts` | Shared `OPERATIONAL_GUIDANCE` constant. |

## MCP request & execution flow

```mermaid
sequenceDiagram
  participant C as MCP Client
  participant S as DevGenLiteMcpServer
  participant Q as Device FIFO Queue
  participant H as Tool Handler
  participant A as AdbBridge / DEX
  participant D as Android Device
  participant L as FrictionLogger

  C->>S: tools/call (name, arguments)
  S->>S: Resolve canonical tool & validate allowed keys
  S->>Q: Enqueue by resolved serial (parallel across serials)
  Q->>H: Invoke handler
  H->>A: Execute validated ADB / app_process command
  A->>D: shell / exec-out / am / dumpsys
  D-->>A: XML / PNG / stdout / exit status
  A-->>H: Parsed result
  H->>A: Optional settle watch + drift/crash probe
  H-->>Q: Tool content + structuredContent
  Q-->>S: Return result (release queue slot)
  S->>L: Append redacted record on error, crash, or latency spike
  S-->>C: JSON-RPC tool response
```

## Task and authority contracts

DevGen Lite operates as a pure stateless hardware bridge without artificial operational modes or persistent topology. Every task proceeds through direct, verified live device observations and gesture actuation. Contact delivery and completion do not independently verify intended outcomes. Observation and comparison are not clone certification.

White-box/black-box visibility is independent of reference/target role and grants neither interaction nor editing authority. These are agent contracts, not global tool allowlists.

## Android ADB & DEX helper integration

- **ADB transport:** `AdbBridge` spawns `adb` (or `ADB_PATH`) via `child_process.execFile`/`spawn` without passing raw tool arguments through an unescaped local shell. Package names and `package/activity` components are strictly validated (`assertSafePackageName`, `assertSafeComponentName`) before interpolation into remote `adb shell` strings.
- **Text input routing:** Pure ASCII text uses POSIX single-quoted `adb shell input text` with spaces encoded as `%s` (`escapeLineForAdb`). Non-ASCII input (code units > 127) routes to `ClipboardHelper` (`DevGenClip`).
- **On-device DEX helpers:** All four helpers are single-class `devgen.*` DEX payloads deployed once per device to `/data/local/tmp/` via `DexDeployer`. Exact DEX versions, byte sizes, SHA-256 digests, active targets, and CI provenance run IDs are maintained solely in [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json):
  - `devgen.DevGenClip` — **active promoted clean-room target** (`src/touch/clean-room-clip-dex.ts`) using `IClipboard.setPrimaryClip` / `clearPrimaryClip` via `ServiceManager` over `adb shell -T` (`shell_v2`). Enforces API 34 and `shell_v2` fail-closed. Legacy embedded `DevGenClip` (`src/touch/clipboard-helper.ts`) is retained solely for rollback and explicit internal programmatic opt-out (`useCleanRoomClipboard: false`, unreachable via MCP).
  - `devgen.DevGenInspect` — **active promoted clean-room target strictly on Android 14 (API 34)** (`src/touch/clean-room-inspect-dex.ts`) for in-memory `UiAutomation` / `AccessibilityNodeInfo` XML streaming (uses narrowly scoped `VMRuntime.setHiddenApiExemptions`). Non-API-34 and unknown SDK levels route safely to `legacyEmbedded` (`src/touch/inspect-helper.ts`).
  - `devgen.DevGenPinch` — **active promoted clean-room target strictly on Android 14 (API 34)** (`src/touch/clean-room-pinch-dex.ts`) for synchronized dual-pointer `MotionEvent` injection via `IInputManager` (single-digest pinned module-private allowlist, no hidden-API exemptions). Non-API-34 (including API 35+) and unknown SDK levels route safely to `legacyEmbedded` (`src/touch/pinch-helper.ts`).
  - `devgen.DevGenSlice` — **clean-room deterministic target** (`src/touch/clean-room-slice-dex.ts`, status `ci_reproducible_pending_device_validation` in `android-helpers/dex-manifest.json`) for single-pass `MediaExtractor` + `MediaCodec` YUV raw telemetry extraction and MP4 contact-sheet slicing (`capture_motion_reel`, with `MediaMetadataRetriever` fallback), adaptive `timestampsMs[]` targeting, `actualPtsMs` badges, exact unscaled duplicate reporting, and multi-sheet spill with zero heuristics.
- **Deployment safety:** `DexDeployer` serializes concurrent deploys per device serial, writes helpers with `chmod 444` read-only permissions, and verifies deployed bytes via `sha256sum` (exact digest + remote path). Legacy helpers fall back to strict single-integer `wc -c` byte-size verification only when `sha256sum` is unavailable (emitting a stderr warning). All four clean-room helpers (`DevGenClip`, `DevGenInspect`, `DevGenPinch`, `DevGenSlice`) set `requireSha256: true` (requiring exactly one non-empty `sha256sum` line, disabling `wc -c` fallback, and aborting before upload/`app_process` if `sha256sum` is unavailable), deploy to immutable SHA-256-derived remote paths (`/data/local/tmp/devgen-lite-<helper>-cleanroom-<hex>.dex`, 64-hex for clip/inspect/pinch and 12-hex prefix for slice), reject legacy embedded digests, pin strictly to their single allowlisted digest from `android-helpers/dex-manifest.json`, and run best-effort post-deploy pruning of superseded same-helper clean-room DEX files while preserving legacy `devgen-lite-{clip,inspect,pinch}.dex` fallbacks.
- **Initial promotion policy (clean-room `DevGenClip`):** `ACTIVE_CLIP_TARGET = 'cleanRoom'` and `android-helpers/dex-manifest.json` `DevGenClip.activeTarget = "cleanRoom"`. The only production-facing caller (`devgen_lite_input_keyboard` `action: "text"` in `src/mcp/handlers/touch-handlers.ts`) never exposes `useCleanRoomClipboard` or `cleanRoomDex`; all MCP non-ASCII inputs strictly enforce Android 14 (API 34, via `getprop ro.build.version.sdk` matched against `CLEAN_ROOM_SUPPORTED_SDK_LEVELS = Object.freeze([34])`) **before** any DEX deployment or clipboard mutation. Devices outside API 34 or with unknown/malformed API level fail closed with `TextInputError('CLIPBOARD_HELPER_FAILED')` and `reason: 'UNSUPPORTED_API_LEVEL'`. API 34 devices advertising ADB `shell_v2` use the clean-room `set <nonce>` / `clear <nonce>` stdin path over `adb shell -T`. Devices lacking `shell_v2` **fail closed** with `TextInputError('CLIPBOARD_HELPER_FAILED')` and `reason: 'SHELL_V2_UNAVAILABLE'` — no silent fallback to `legacyEmbedded`. Programmatic in-process `TouchEngine.inputText(..., { useCleanRoomClipboard: false })` remains strictly an internal explicit opt-out to `legacyEmbedded` (unreachable via MCP) and is not gated by API 34 or `shell_v2`. `verify-dex.mjs` enforces allowlist exactness (rejecting malformed empty entries), routing, API 34 checks before deploy on both `set` and `clear` paths, and fail-closed `shell_v2` checks statically, plus AST policy enforcement (`verifySliceHelperConsistency()`) and `chmod 444` checks for `DevGenSlice`.
- **Source transparency status:** The legacy embedded `DEX 035` binaries (`DevGenClip`, `DevGenInspect`, `DevGenPinch`) do not have their original `.java` sources bundled in this repository; the project owner has confirmed ownership and MIT redistribution rights. All four clean-room Apache-2.0-licensed Java sources under `android-helpers/src/devgen/` (`DevGenClip.java`, `DevGenInspect.java`, `DevGenPinch.java`, `DevGenSlice.java`) build reproducibly in CI (`JDK 17` + `android-34` + `build-tools;35.0.0`) and pass static `dexdump -d` policy scanning (`DevGenClip`, `DevGenInspect`, and `DevGenPinch` are promoted active targets on Android 14 / API 34; `DevGenSlice` carries `ci_reproducible_pending_device_validation` in [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json)) — see the manifest for exact digests, byte sizes, status flags, and CI provenance run IDs. Clean-room `DevGenInspect` enforces `CLEAN_ROOM_SUPPORTED_SDK_LEVELS` (`[34]`) strictly before clean-room deployment (routing non-API-34 and unknown SDK levels safely to `legacyEmbedded` without deploying clean-room DEX); `AdbBridge.dumpUiHierarchy()` and pre-contact `readInteractionSource()` propagate `DexDeploymentError` (`DEX_INTEGRITY_FAILED`) and abort errors explicitly, `observeContactOutcome()` re-throws them to direct callers while post-contact handler callers (`touch-handlers.ts`, `handler-context.ts`) intentionally catch observation failures to preserve already-dispatched contact results and report `UNAVAILABLE`, and structurally complete `<hierarchy>...</hierarchy>` XML is required before accepting or caching dumps. Clean-room `DevGenPinch` is strictly gated to `CLEAN_ROOM_SUPPORTED_SDK_LEVELS = [34]` (non-API-34, including API 35+, and unknown/malformed SDK levels route safely to `legacyEmbedded` or throw `PinchHelperError('UNSUPPORTED_API_LEVEL')` in strict mode); `TouchEngine.pinch()` falls back to parallel swipe only on confirmed pre-dispatch rejections and propagates `DexDeploymentError`, `PinchHelperError`, abort/deadline, and uncertain post-launch failures without emitting duplicate gestures. Use `npm run build:dex` to double-build clean-room helpers with the pinned toolchain.

## Evidence, error handling & security boundaries

- **Evidence limits:** Structural responses consume text tokens and device-read latency; hierarchy coverage is incomplete. Use full-screen capture for holistic appearance and sampled MP4 contact sheets (`capture_motion_reel`) for temporal samples, not continuous video or smoothness certification. Gesture dispatch has no heuristic keyboard interlock; inspect available geometry and request dismissal separately.
- **Bounded measurements:** Live hierarchy inspection observes element bounds and text without density conversion. Motion timelines report raw pixel-change percentages and host wall-clock intervals, not original animation parameters or verified physical displacement. Missing data and `NOMINAL` are not compliance evidence.
- **Explicit failures & non-transactional execution:** Missing/ambiguous targets fail explicitly. Declared text/screen checks verify only those observations; absent indicators and modal-absence-only checks remain unverified. Execution is not transactional; partial effects can remain on failure.
- **Error redaction & `stderr` diagnostics:** On tool errors, `FrictionLogger.sanitizeArgs` retains only reviewed numeric and boolean parameters, and `FrictionLogger.sanitizeError` redacts request strings along with their JSON-escaped, Base64, and `%s`/single-quote-escaped forms before returning errors or emitting a single compact JSON line to `stderr`. `targetPackage` and `APP_CRASH` `details` are always omitted, device serials are pseudonymized, and DevGen Lite performs zero disk writes for diagnostics. Logging failures are swallowed so diagnostics never break MCP callers.
- **Shutdown hygiene:** Closing stdin or receiving `SIGINT`/`SIGTERM` exits the Node process without touching the connected Android device.
- **Trust boundary:** Anyone who can invoke the MCP server over stdio gains the ability to read the active Android screen and dispatch shell-UID (2000) contacts/input on attached authorized devices. DevGen Lite does not provide remote network listeners or multi-user authentication.

## Discovery and persistence

DevGen Lite operates as a pure stateless bridge. Traversal stack and attempted labels remain call-local: automatic frontier resume is not supported. New exploration sessions start fresh without persistent disk caching. An in-memory `settledFreshnessMap` caches only recent consistent settled reads briefly per device serial to avoid redundant hierarchy dumps during immediate action chaining.

## Comparison & Verification

Evidence comparison evaluates live observations without a parity grade. Explicit IDs choose evidence, not equivalent screen states. Invalid live evidence is reported when observed.

Motion and observation limits are surfaced directly inside tool responses (`timingSource: "host_adb_dispatch"`, `isBlank`, duplicate-frame flags, and outcome states). Correspondence, build freshness, and visual/behavioral parity remain unverified. Numeric deltas imply neither defects nor acceptance thresholds. Package metadata supports invalidation, not per-capture build provenance.

## Build, quality gates & test architecture

| Stage | Command / Script | Scope |
| --- | --- | --- |
| Architecture gate | `npm run check:arch` (`scripts/check-architecture.mjs`, `scripts/test-architecture.mjs`) | AST verification of 7-tool catalogue, prohibited module/tool checks, `args` static access & schema parity, doc invariants, and mutation-fixture tests (43 tests). |
| DEX integrity & policy | `npm run verify:dex && npm run test:dex` (`scripts/verify-dex.mjs`, `scripts/test-dex-integrity.mjs`) | Verifies embedded DEX payloads against `android-helpers/dex-manifest.json`, clean-room allowlist exactness, API 34 check ordering, fail-closed `shell_v2` enforcement, and `DevGenSlice` AST policy (`verifySliceHelperConsistency()`) plus `chmod 444` checks. |
| Type checking | `tsc --noEmit` | Strict ES2022/NodeNext checks (`noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`). |
| Lint | `eslint src` | Type-aware `typescript-eslint` rules including `no-explicit-any`, `no-floating-promises`, `await-thenable`, and `no-misused-promises`. |
| Build | `npm run build` | Cleans `dist/` (`scripts/clean-dist.mjs`) and compiles TypeScript with declarations. |
| Unit suites | `test:context`, `test:visual`, `test:protocol:unit` | Device-independent `node:test` suites run via `tsx` covering operational contracts, execution semantics, visual/motion integrity, redaction, FIFO queuing, and `DexDeployer` SHA-256 / strict single-line / clean-room isolation checks. |
| Privacy scan | `npm run check:privacy` (`scripts/check-privacy.mjs`) | Zero-dependency scan for credential patterns, private connection strings, internal IDE paths, and non-placeholder local home paths (run in CI prior to `npm run check`). |
| Protocol smoke | `npm run test-mcp -- --protocol-only` | Launches compiled `dist/mcp/index.js` over stdio and checks MCP handshake + exact 7-tool catalogue without device calls. |

`npm run check` runs `check:arch`, `verify:dex`, `test:dex`, `tsc --noEmit`, `eslint src`, `build`, `test:context`, `test:visual`, and `test:protocol:unit`. `npm run test:all` runs `check:arch`, `test:context`, `test:visual`, and `test:protocol`. GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm audit --omit=dev --audit-level=high`, `npm run check:privacy`, `npm run check`, and `npm run test-mcp -- --protocol-only` on Node.js `22.x` and `24.x`.

Live-device behavior, timing/fidelity, security, package installation, and client compatibility require separate evidence. Passing checks is not release certification. See [AGENTS.md](AGENTS.md) for approval and collaboration rules.

## Offline rollback, canary criteria & recovery snapshot

- **Current post-promotion status:** `DevGenClip` (API 34 + `shell_v2` fail-closed), `DevGenInspect` (API 34 only; non-API-34/unknown SDK routes to `legacyEmbedded`), and `DevGenPinch` (API 34 only; non-API-34/unknown SDK routes to `legacyEmbedded`) are promoted active on `cleanRoom`; `DevGenSlice` is active on `cleanRoom` for `capture_motion_reel` (`status: "ci_reproducible_pending_device_validation"` in `android-helpers/dex-manifest.json`). The historical pre-promotion offline snapshot (`devgen-lite-offline-a042ce35.tar.gz`) is preserved out-of-band as the `legacyEmbedded` baseline.
- **Post-promotion `DevGenPinch` rollback:** To revert `DevGenPinch` without disturbing `DevGenClip` or `DevGenInspect`, set `ACTIVE_PINCH_TARGET = 'legacyEmbedded'` and `TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST = Object.freeze([])` in `src/touch/pinch-helper.ts`, set `helpers.DevGenPinch.activeTarget` to `"legacyEmbedded"` (and update `cleanRoom.status`) in `android-helpers/dex-manifest.json`, and verify `npm run verify:dex && npm run test:dex` plus `npm run check`. Retain `DEVGEN_LITE_PINCH_DEX_BASE64` (pinned digest in `android-helpers/dex-manifest.json`) intact. Any previously staged `/data/local/tmp/devgen-lite-pinch-cleanroom-*.dex` file becomes inert once `legacyEmbedded` is active and should only be removed under separate explicit device authorization.
- **Post-promotion `DevGenInspect` rollback (PR #38+):** To revert `DevGenInspect` without disturbing `DevGenClip` or `DevGenPinch`, set `ACTIVE_INSPECT_TARGET = 'legacyEmbedded'` and `TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST = Object.freeze([])` in `src/touch/inspect-helper.ts`, set `helpers.DevGenInspect.activeTarget` to `"legacyEmbedded"` in `android-helpers/dex-manifest.json` (and update `cleanRoom.status` if demoted), and verify `npm run verify:dex && npm run test:dex` plus `npm run check`. Retain `DEVGEN_LITE_INSPECT_DEX_BASE64` (pinned digest in `android-helpers/dex-manifest.json`) intact. Any previously staged `/data/local/tmp/devgen-lite-inspect-cleanroom-*.dex` file becomes inert once `legacyEmbedded` is active and should only be removed under separate explicit device authorization.
- **Historical pre-promotion offline rollback snapshot:** Stored out-of-band as `devgen-lite-offline-a042ce35.tar.gz` (commit `a042ce35e983bb80fdb3bc9b37cc9e56931858e1`, `activeTarget=legacyEmbedded (allowlistEmpty=true)`). Prior archive checksums and per-file digests are recorded out-of-band alongside the archive's `SHA256SUMS`; embedded DEX digests and byte sizes are maintained in [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json).
- **Canary acceptance criteria (initial promotion):**
  - Reference device: Xiaomi Pad 6 (`73de4a97`, Android 14 / API 34, HyperOS `OS2.0`) with ADB `shell_v2`, Toybox `sha256sum`, `base64`, and column-aligned `ps -ef`.
  - Unicode/Bengali `devgen_lite_input_keyboard` (`action: "text"`) succeeds with `pasteVerification: VERIFIED_EXACT`, `clipboardCleanup: CLEARED`, zero synthetic payload leakage in `verificationSnapshot` / `stderr` diagnostics, and zero leftover `devgen_dump_<serial>_*` files.
  - Non-API-34 or unknown API level fails closed with `UNSUPPORTED_API_LEVEL`; missing `shell_v2`, invalid artifact, or ambiguous `SET` fails closed with no unintended paste and never falsely reports `CLEARED`.
- **Immediate rollback triggers:** Any unexpected `DEX_INTEGRITY_FAILED`, `UNSUPPORTED_SET_SIGNATURE`, `UNSUPPORTED_API_LEVEL` / `SHELL_V2_UNAVAILABLE` on a supported Android 14 `shell_v2` device, false `CLEARED` status, repeated `UNCONFIRMED` spikes, or payload leakage. Restore `devgen-lite-offline-a042ce35.tar.gz` using the offline procedure below.
- **Note on npm tarballs:** `package.json` `files` excludes `android-helpers/dex-manifest.json`, `scripts/verify-dex.mjs`, and `src/touch/*.ts`, so an npm release tarball alone cannot run `node scripts/verify-dex.mjs` offline. Offline rollback snapshots must therefore be archived explicitly (stored in **two independent offline locations** outside the working tree).
- **Required offline snapshot contents (pre-promotion baseline):**
  - `dist/` (excluding `dist/testing/**`)
  - `package.json` and `package-lock.json`
  - Production `node_modules/` (matching `npm ci --omit=dev`)
  - `android-helpers/dex-manifest.json`
  - `scripts/verify-dex.mjs`
  - All `src/touch/*.ts` wrapper files read by `scripts/verify-dex.mjs`:
    - `src/touch/clipboard-helper.ts`
    - `src/touch/clean-room-clip-dex.ts`
    - `src/touch/inspect-helper.ts`
    - `src/touch/pinch-helper.ts`
  - `SNAPSHOT-META.json` (source commit SHA, Node.js version, creation timestamp, `activeTarget`, `allowlistEmpty`)
  - `SHA256SUMS` covering every file in the archive (with the digest of the archive and `SHA256SUMS` itself recorded out of band)
- **Pinned embedded DEX anchors for pre-promotion offline rollback snapshot verification (`a042ce35`):** Authoritative byte sizes and SHA-256 digests for `DevGenClip` (`legacyEmbedded` and `cleanRoom`), `DevGenInspect` (`legacyEmbedded`), and `DevGenPinch` (`legacyEmbedded`) are pinned in [`android-helpers/dex-manifest.json`](android-helpers/dex-manifest.json) (and included inside the snapshot's own `android-helpers/dex-manifest.json` + `SHA256SUMS`).
- **Offline verification & restore procedure (no network, no rebuild, no dev toolchain required):**
  1. Verify the snapshot archive SHA-256 matches the out-of-band record (`sha256sum` / `Get-FileHash`).
  2. Extract the archive into a fresh staging directory (never overwrite the live runtime directory before verification succeeds).
  3. Verify every entry in `SHA256SUMS` matches the extracted files.
  4. Run `node scripts/verify-dex.mjs` in staging and confirm all 4 DEX entries pass and output reports `activeTarget=legacyEmbedded (allowlistEmpty=true)`.
  5. Stop the running MCP server cleanly (`SIGINT` or stdin EOF).
  6. Move the failed runtime directory aside to a timestamped quarantine path (do not delete) and move the verified staging directory into place.
  7. Restart the MCP server (`node dist/mcp/index.js`). Legacy `/data/local/tmp/devgen-lite-clip.dex` stays untouched at its separate path; any clean-room `/data/local/tmp/devgen-lite-clip-cleanroom-*.dex` file is inert once `legacyEmbedded` is active and should only be removed under separate explicit authorization.
  8. Complete git revert / branch alignment asynchronously after service restoration.
- **Post-recovery verification:**
  1. Confirm stdio MCP handshake succeeds and advertises the exact 7-tool catalogue.
  2. Confirm `node scripts/verify-dex.mjs` reports `activeTarget=legacyEmbedded (allowlistEmpty=true)`.
  3. Under separate device authorization, verify `/data/local/tmp/devgen-lite-clip.dex` SHA-256 matches `helpers.DevGenClip.legacyEmbedded.sha256` in `android-helpers/dex-manifest.json`.
- **Rollback failure criteria (treat rollback as unsuccessful and halt):**
  - Archive or `SHA256SUMS` mismatch, corruption, or missing file (including any required `src/touch/*.ts` wrapper).
  - `node scripts/verify-dex.mjs` fails or reports anything other than `activeTarget=legacyEmbedded (allowlistEmpty=true)`.
  - MCP server fails to start or fails to expose the exact 7-tool catalogue.
  - Any recovery step pulls packages from npm/GitHub or rebuilds from unverified source.
  - When checked under separate device authorization, the legacy device DEX hash does not match `helpers.DevGenClip.legacyEmbedded.sha256` in `android-helpers/dex-manifest.json`.
