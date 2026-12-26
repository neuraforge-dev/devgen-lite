# Android Helpers (Clean-Room `.dex` Sources)

`android-helpers/src/devgen/` contains **clean-room** MIT-licensed Java sources for the embedded `devgen.*` DEX helpers. None of these files are reconstructions of any previously shipped binary.

- `android-helpers/src/devgen/DevGenClip.java` — **Promoted active production target** (`DEX 038`, `8,556 B`, strict API 34 + `shell_v2` fail-closed policy).
- `android-helpers/src/devgen/DevGenInspect.java` — Clean-room source added (`ci_reproducible_pending_device_validation`); legacy embedded `DEX 035` (`5,832 B`) remains active until CI reproducibility, static `dexdump -d` policy scanning, and device validation pass.
- `android-helpers/src/devgen/DevGenPinch.java` — Clean-room source added (`ci_reproducible_pending_device_validation`); legacy embedded `DEX 035` (`4,268 B`) remains active until CI reproducibility, static `dexdump -d` policy scanning, and device validation pass.

## Toolchain

Pinned in `android-helpers/dex-manifest.json` (built reproducibly in GitHub Actions `.github/workflows/dex-reproducibility.yml`):
- **JDK:** Eclipse Temurin 17 LTS (`javac --release 8 -g:none -encoding UTF-8 -Xlint:all -Werror`)
- **Android `compileSdk`:** `android-34`
- **D8:** `build-tools;35.0.0` (`d8 --release --min-api 26 --no-desugaring`)
- **Output:** Raw deterministic `classes.dex` (no ZIP/JAR container timestamps)

### Local Build

```bash
# Double-build and verify all clean-room helpers (requires JDK 17 + android-34 + build-tools;35.0.0)
npm run build:dex

# Build a single helper
node android-helpers/build.mjs --helper DevGenClip --check-reproducible
```

## Status & Privacy Limitations

- **Source / CI build reproducibility:** **Verified** (double-build byte-for-byte identical on `main` commit `c5efcc2f91d5193ea4f7b52a66b1108fcf781a9d`, workflow run `51901644862`: `DEX 038`, `8,556 B`, `sha256=a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`).
- **Static DEX policy scan (`dexdump -d`):** **Passed** in CI.
- **Helper-level Android runtime validation (Phase 5A, Xiaomi Pad 6):** **Completed and accepted** on Xiaomi Pad 6 (`23043RP34I`, Android 14 / API 34, HyperOS `OS2.0`) against verified `DEX 038` (`8,556 B`, `sha256=a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`), covering ASCII/Bengali/Unicode/emoji `set`, nonce-guarded `clear`, empty-clip `SKIPPED_CHANGED`, replacement protection, structured errors, corrupt-DEX handling and cleanup, unchanged legacy DEX hash, and all three manual UI confirmations.
- **Integrated clean-room lifecycle validation (`PD-1`–`PD-11`, Gate 5 `S1`–`S7`, Gate 5.1):** **Completed and accepted** on Xiaomi Pad 6 (`73de4a97`, Android 14 / API 34, HyperOS `OS2.0`), including post-PR #26 embedded-substring `verificationSnapshot.xml` redaction and owner-confirmed Bengali/Unicode visual fidelity.
- **Production promotion policy:** **Enabled (`cleanRoom`)** via `ACTIVE_CLIP_TARGET = 'cleanRoom'`, `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST = Object.freeze(['a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231'])`, and `android-helpers/dex-manifest.json` `DevGenClip.activeTarget = "cleanRoom"`.
- **Strict API 34 & non-`shell_v2` fail-closed policy:** All MCP / production-facing non-ASCII routes enforce `ro.build.version.sdk === 34` (`CLEAN_ROOM_SUPPORTED_SDK_LEVELS = Object.freeze([34])`) strictly before DEX deployment or clipboard mutation on both `set` and `clear` paths; non-API-34 or unknown/malformed API levels fail closed with `UNSUPPORTED_API_LEVEL`. API 34 devices advertising ADB `shell_v2` use clean-room `DevGenClip` over `adb shell -T`; API 34 devices lacking `shell_v2` fail closed with `SHELL_V2_UNAVAILABLE` and never silently fall back to `legacyEmbedded`.
- **Internal explicit legacy opt-out:** `useCleanRoomClipboard: false` is **not** exposed on any MCP tool (`additionalProperties: false`). It exists solely as an internal programmatic opt-out on direct `TouchEngine.inputText()` calls to invoke legacy `DEX 035` without API 34 / `shell_v2` gating.
- **Initial support scope:** Officially enforced and supported exclusively on `shell_v2`-capable Android 14 / API 34 (validated reference: Xiaomi Pad 6 / HyperOS `OS2.0`). Other Android API levels fail closed until separately validated and explicitly added to `CLEAN_ROOM_SUPPORTED_SDK_LEVELS`.
- **Clean-room `DevGenInspect` & `DevGenPinch` sources:** Clean-room MIT-licensed sources exist at `android-helpers/src/devgen/DevGenInspect.java` and `android-helpers/src/devgen/DevGenPinch.java` with `cleanRoom.status = "ci_reproducible_pending_device_validation"`. Both helpers continue to execute their pinned legacy embedded `DEX 035` binaries until CI reproducibility (`dex-reproducibility.yml`), static `dexdump -d` policy checks (`VMRuntime` allowed strictly in `DevGenInspect` only for `UiAutomation` bootstrap; prohibited in `DevGenClip` and `DevGenPinch`), and physical device validation are completed.
- **Canary & rollback baseline:** Pre-promotion offline snapshot `devgen-lite-offline-a042ce35.tar.gz` (`sha256=d912607205c423651365faf9ae1a8336f0f7b96b9c89a42e4142e9fbd972fdf5`) preserves the exact `legacyEmbedded` runtime at `a042ce35e983bb80fdb3bc9b37cc9e56931858e1`.

`ClipDescription.EXTRA_IS_SENSITIVE` hides the Android 13+ system clipboard preview overlay and signals compliant IMEs, and nonce-guarded `clearPrimaryClip` reduces the persistence window without overwriting newer user clipboard entries. However, neither mechanism can guarantee removal from third-party keyboard (IME) clipboard histories or clipboard manager apps that snapshot changes immediately upon `setPrimaryClip`.

Because Android `IClipboard` does not offer an atomic compare-and-delete operation, an unavoidable TOCTOU race window exists between reading the nonce via `getPrimaryClipDescription()` and invoking `clearPrimaryClip()`. A clip copied by the user or another app inside that brief Binder IPC gap could still be cleared.
