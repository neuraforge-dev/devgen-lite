# Security Policy

## Supported Versions

Security fixes target the latest `2.0.x` release and the latest commit on the `main` branch.

| Branch / Version | Supported |
| --- | --- |
| `main` (latest commit) | Yes |
| `2.0.x` (latest release) | Yes |
| Older commits / superseded releases | No |

## Reporting a Vulnerability

**Do not report security vulnerabilities, exploit payloads, credentials, or device logs in public GitHub issues or pull requests.**

GitHub **Private Vulnerability Reporting** is enabled on `neuraforge-dev/devgen-lite`:

1. Navigate to the repository's **Security** tab.
2. Select **Advisories → Report a vulnerability**.
3. Include a concise description, affected file/tool, reproduction steps (with sanitized inputs), and potential impact.

This opens a private advisory visible only to you and the repository maintainer.

## Security Boundaries & Scope

Security reports are especially relevant for:

- Shell command injection or escaping bypasses in `src/device/adb-bridge.ts`, `src/touch/input-sanitizer.ts`, or `src/touch/dex-deployer.ts`.
- Secret/payload leakage or incomplete redaction in `src/mcp/friction-logger.ts` or tool error responses.
- Path traversal or unsafe file handling in local logging or PNG/capture handling.
- Supply-chain vulnerabilities in runtime npm dependencies.

**Out of scope / intentional design:**

- DevGen Lite intentionally grants its connected local stdio MCP client access to observe the active Android screen and dispatch shell-UID (2000) interactions on authorized ADB devices. It provides no network listener, remote auth layer, or semantic safety screening of user-requested taps.

## Crash Diagnostics & Logging Privacy

- **Crash alerts (default):** `SubconsciousAnomalyRadar` returns allowlist-parsed summaries (`incidentId`, `classification`, `logTimestamp`, `packageName`, `exceptionType`, and up to 5 safe `class.method(File:line)` frames). Exception message text and raw Logcat excerpts are suppressed by default because MCP clients may be cloud-connected.
- **Local raw excerpt opt-in:** `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1` re-enables bounded raw Logcat excerpts (up to 4,000 chars) for local troubleshooting only. Do not enable it when connected to a remote/cloud MCP client.
- **Friction diagnostics (`stderr` only):** Tool failures, latency spikes, and crash/ANR records are emitted exclusively as compact single-line JSON records on `stderr` with zero disk I/O. Device serials are always pseudonymized (`device:<12-hex-sha256>` — deterministic pseudonymization for correlation, not irreversible anonymization), request args retain only reviewed numeric/boolean metadata, and `targetPackage` and `APP_CRASH` `details` are always omitted. `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1` applies only to local MCP crash alerts and is never emitted in `FrictionLogger` `stderr` lines.
- Clean-room Apache-2.0-licensed `android-helpers/src/devgen/DevGenClip.java` builds reproducibly in CI (`DEX 038`, `8,556 B`, static `dexdump -d` policy scan passed) and is the **active production `DevGenClip` target** (`ACTIVE_CLIP_TARGET = 'cleanRoom'`, `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST` pinned strictly to `a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`), enforcing Android 14 (API 34) and `shell_v2` fail-closed with no silent legacy fallback on MCP routes (see [ARCHITECTURE.md](ARCHITECTURE.md)). The retained legacy embedded `DevGenClip` (`DEX 035`, `2,948 B`) is used only for rollback and explicit internal programmatic opt-out (unreachable via MCP).
- Clean-room Apache-2.0-licensed `devgen.DevGenInspect` (`android-helpers/src/devgen/DevGenInspect.java`, `DEX 038`, `12,232 B`, SHA-256 `5d4325000935f3cb9349ddb735b48a8aa42d49263e5539e4a6e47ec2d02c2195`, static `dexdump -d` policy scan passed) is the **active production `DevGenInspect` target on Android 14 (API 34)** (`src/touch/clean-room-inspect-dex.ts`, `status: "promoted_android14_api34"`), with `activeTarget: "cleanRoom"`, single-digest pinned module-private allowlist, and `requireSha256: true` enforcement. Physical validation (both direct `app_process` and post-merge live MCP end-to-end `devgen_lite_inspect_screen` smoke verification on `b6285b88`) is established only for Xiaomi Pad 6 / Android 14 / API 34. Clean-room execution is gated strictly to `CLEAN_ROOM_SUPPORTED_SDK_LEVELS` (`[34]`) so non-API-34 or unknown SDK levels route safely to `legacyEmbedded` without deploying clean-room DEX. `AdbBridge.dumpUiHierarchy()` and pre-contact `readInteractionSource()` propagate `DexDeploymentError` (`DEX_INTEGRITY_FAILED`) and cancellation/abort errors explicitly rather than silently swallowing them; `observeContactOutcome()` re-throws `DexDeploymentError` and abort errors to direct callers, while its two post-contact production callers (`src/mcp/handlers/touch-handlers.ts` and `src/mcp/handlers/handler-context.ts`) intentionally catch post-contact observation failures so already-dispatched contact results are preserved and observation is reported as `UNAVAILABLE` where appropriate. Structurally complete `<hierarchy>...</hierarchy>` XML is required before accepting or caching dumps. Clean-room `devgen.DevGenPinch` (`android-helpers/src/devgen/DevGenPinch.java`, `DEX 038`, `7,396 B`, SHA-256 `54536cf5f1655c0319bb068f7744d7477bc524e11e01b306194c10f89c5fae00`, CI runs `52075156483` / `52077047045` / `52082714942`, static `dexdump -d` scan passed, no hidden-API exemptions) is the **active production `DevGenPinch` target on Android 14 (API 34)** (`src/touch/clean-room-pinch-dex.ts`, `status: "promoted_android14_api34"`, `activeTarget: "cleanRoom"`, single-digest pinned module-private allowlist, `requireSha256: true`, AST-verified by `scripts/verify-dex.mjs`). Clean-room execution is gated strictly to `CLEAN_ROOM_SUPPORTED_SDK_LEVELS = [34]` (non-API-34, including API 35+, and unknown/malformed SDK levels route safely to `legacyEmbedded` or throw `PinchHelperError('UNSUPPORTED_API_LEVEL')` in strict mode). `TouchEngine.pinch()` falls back to parallel swipe only on confirmed pre-dispatch rejections and propagates `DexDeploymentError`, `PinchHelperError`, abort/deadline, and uncertain post-launch failures without emitting duplicate gestures. Isolated physical validation on Xiaomi Pad 6 (Android 14 / API 34) was agent-reported in PR #43 (no raw device logs committed in-repo; post-activation live MCP end-to-end `pinch` smoke check not yet performed). Legacy `DEX 035` (`4,268 B`, `ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a`) remains embedded for fallback and rollback. Clean-room `devgen.DevGenSlice` (`android-helpers/src/devgen/DevGenSlice.java`, `DEX 038`, `42,072 B`, SHA-256 `3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960`, static `dexdump -d` scan passed, no hidden-API exemptions) powers two-phase `MediaCodec` YUV raw telemetry extraction (with bulk row reads and exact winner conversion) and deterministic on-device MP4 contact-sheet slicing (`capture_motion_reel`, with `MediaMetadataRetriever` fallback) via `src/touch/clean-room-slice-dex.ts` with `requireSha256: true`, AST policy verification (`verifySliceHelperConsistency()` in `scripts/verify-dex.mjs`), and strict `triggerAction` allowed-key validation.
- Reproducible DEX builds use `npm run build:dex` (`android-helpers/build.mjs --check-reproducible`) with the pinned toolchain in `android-helpers/dex-manifest.json` (Temurin JDK 17, `compileSdk` `android-34`, `build-tools;35.0.0`, `javac --release 8 -g:none -encoding UTF-8 -Xlint:all -Werror`, `d8 --release --min-api 26 --no-desugaring`). GitHub Actions (`.github/workflows/dex-reproducibility.yml`) double-builds all four helpers and enforces static `dexdump -d` policy scans banning network, filesystem, `Runtime.exec`/`Process`, and `printStackTrace` calls (`VMRuntime.setHiddenApiExemptions` is permitted strictly in `DevGenInspect` only for `UiAutomation` bootstrap, and banned in `DevGenClip`, `DevGenPinch`, and `DevGenSlice`).

## Contributor Environment & Credential Hygiene

- Never commit `.env` files, API keys, tokens, signing keys (`*.pem`, `*.key`, `*.p12`, `*.jks`, `*.keystore`), real device serials, or `.devgen/logs/`.
- Use placeholder paths (e.g. `C:\Users\<username>\...` or `<absolute-path-to-this-repository>/...`) in documentation and config examples.
- Run `npm run check:privacy` before opening a pull request; this zero-dependency check scans for common credential patterns, private connection strings, internal IDE paths, and non-placeholder local home paths without printing matched values.
- Use a GitHub noreply email (`<username>@users.noreply.github.com`) for commits if you prefer not to expose a personal email address in Git history.

## Response Expectations

This is a single-maintainer open-source project without a formal SLA. Reports will be reviewed on a best-effort basis, and confirmed fixes will be documented in `CHANGELOG.md` once published.
