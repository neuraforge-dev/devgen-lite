/**
 * DevGen Lite Android Dual-Pointer Pinch Helper.
 * Enables 100% human-fidelity multi-touch gestures (pinch-in / zoom-out, pinch-out / zoom-in)
 * with distinct MotionEvent pointer IDs (Pointer 0 and Pointer 1) via Android's internal
 * IInputManager service under shell UID (2000), without external APK installation.
 */

import crypto from 'node:crypto';
import type { AdbBridge } from '../device/adb-bridge.js';
import {
  CLEAN_ROOM_SUPPORTED_SDK_LEVELS,
  createAbortError,
  isAbortError,
} from '../device/runtime-constants.js';
import {
  DexDeployer,
  type CleanRoomHelperArtifact,
  validateCleanRoomHelperArtifact,
} from './dex-deployer.js';
import { CLEAN_ROOM_PINCH_DEX_BASE64 } from './clean-room-pinch-dex.js';
import { Point } from '../types/gesture.js';

export type PinchHelperErrorCode = 'UNSUPPORTED_API_LEVEL' | 'PINCH_EXECUTION_FAILED';

/**
 * Typed, structured error thrown by PinchHelper when clean-room execution fails the Android
 * API compatibility gate or when the helper fails after launch / with ambiguous output where
 * dispatching a duplicate parallel-swipe fallback would be unsafe.
 */
export class PinchHelperError extends Error {
  readonly code: PinchHelperErrorCode;
  readonly sdkVersion: number | undefined;
  readonly supportedSdkLevels: readonly number[];

  constructor(
    code: PinchHelperErrorCode,
    message: string,
    sdkVersion?: number,
    supportedSdkLevels: readonly number[] = CLEAN_ROOM_SUPPORTED_SDK_LEVELS
  ) {
    super(message);
    this.name = 'PinchHelperError';
    this.code = code;
    this.sdkVersion = sdkVersion;
    this.supportedSdkLevels = supportedSdkLevels;
  }
}

export interface PinchExecutionOptions {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  /**
   * When true and clean-room mode is selected, unsupported/unknown SDK levels throw
   * `PinchHelperError('UNSUPPORTED_API_LEVEL')` instead of routing to `legacyEmbedded`.
   */
  readonly strictCleanRoom?: boolean;
}

const PINCH_ERROR_MARKER_REGEX = /DEVGEN_PINCH_ERR(?:OR)?/m;
const PINCH_OK_MARKER_REGEX = /DEVGEN_PINCH_OK/m;
const PRE_DISPATCH_ERROR_TOKENS = new Set([
  'DEVGEN_PINCH_ERR:INVALID_ARGS',
  'DEVGEN_PINCH_ERR:SERVICE_UNAVAILABLE',
]);

const POST_DISPATCH_OR_UNCERTAIN_PINCH_REGEX =
  /(?:^\s*at\s+[A-Za-z0-9_.$<>]+\(|\bCaused\s+by:|\bFATAL\s+EXCEPTION\b|\bException\s+in\s+thread\b|\bSegmentation\s+fault\b|^\s*Aborted(?:\s*\(core\s+dumped\))?\s*$|^\s*Killed\s*$)/m;

/**
 * Returns true only when `output` contains an exact standalone `DEVGEN_PINCH_OK` line and no
 * conflicting `DEVGEN_PINCH_ERR` / `DEVGEN_PINCH_ERROR` or helper error markers.
 */
function isConfirmedPinchSuccess(output: string): boolean {
  if (PINCH_ERROR_MARKER_REGEX.test(output)) {
    return false;
  }
  return DexDeployer.hasExactOutputLine(output, 'DEVGEN_PINCH_OK');
}

/**
 * Returns true only for deterministic pre-dispatch helper rejections that happen before
 * `IInputManager.injectInputEvent()` can emit any `MotionEvent` on the device, with no
 * conflicting `DEVGEN_PINCH_OK` or unknown/post-dispatch error markers.
 */
function isPreDispatchPinchRejection(output: string): boolean {
  if (
    PINCH_OK_MARKER_REGEX.test(output) ||
    POST_DISPATCH_OR_UNCERTAIN_PINCH_REGEX.test(output)
  ) {
    return false;
  }
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const pinchErrLines = lines.filter((line) => PINCH_ERROR_MARKER_REGEX.test(line));
  if (pinchErrLines.length > 0) {
    return pinchErrLines.every((line) => PRE_DISPATCH_ERROR_TOKENS.has(line));
  }
  return /^Usage:\s*DevGenPinch\b/m.test(output);
}

/**
 * Precompiled Android DEX binary of devgen.DevGenPinch (DEX 035, 4,268 B).
 * D8 metadata: version 8.2.2-dev, compilation-mode debug, min-api 1, has-checksums false.
 * Injects synchronized multi-pointer MotionEvent sequences (ACTION_DOWN -> ACTION_POINTER_DOWN ->
 * interpolated concurrent ACTION_MOVE steps -> ACTION_POINTER_UP -> ACTION_UP) via IInputManager
 * targeting the default display (displayId 0).
 * Known limitations: original .java source is not bundled; source Java compiler level and
 * runtime compatibility across Android API 26-35 cannot be verified from DEX metadata alone.
 */
const DEVGEN_LITE_PINCH_DEX_BASE64 =
  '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AQAAABsABjxpbml0PgAUREVWR0VOX1BJTkNIX0VSUk9SOiAAD0RFVkdFTl9QSU5DSF9PSwAQRGV2R2VuUGluY2guamF2YQABRgACRkwAAUkAAUoAA0pKSgACSkwAAUwAAkxJAA9MSkpJSUxMSUlGRklJSUkAAkxMAANMTEwAFExhbmRyb2lkL29zL0lCaW5kZXI7ABhMYW5kcm9pZC9vcy9TeXN0ZW1DbG9jazsAGUxhbmRyb2lkL3ZpZXcvSW5wdXRFdmVudDsAKExhbmRyb2lkL3ZpZXcvTW90aW9uRXZlbnQkUG9pbnRlckNvb3JkczsALExhbmRyb2lkL3ZpZXcvTW90aW9uRXZlbnQkUG9pbnRlclByb3BlcnRpZXM7ABpMYW5kcm9pZC92aWV3L01vdGlvbkV2ZW50OwAUTGRldmdlbi9EZXZHZW5QaW5jaDsAFUxqYXZhL2lvL1ByaW50U3RyZWFtOwARTGphdmEvbGFuZy9DbGFzczsAEUxqYXZhL2xhbmcvRmxvYXQ7ABNMamF2YS9sYW5nL0ludGVnZXI7ABBMamF2YS9sYW5nL0xvbmc7ABBMamF2YS9sYW5nL01hdGg7ABJMamF2YS9sYW5nL09iamVjdDsAEkxqYXZhL2xhbmcvU3RyaW5nOwAZTGphdmEvbGFuZy9TdHJpbmdCdWlsZGVyOwASTGphdmEvbGFuZy9TeXN0ZW07ABVMamF2YS9sYW5nL1Rocm93YWJsZTsAGkxqYXZhL2xhbmcvcmVmbGVjdC9NZXRob2Q7AARUWVBFAGdVc2FnZTogRGV2R2VuUGluY2ggPHgxU3RhcnQ+IDx5MVN0YXJ0PiA8eDFFbmQ+IDx5MUVuZD4gPHgyU3RhcnQ+IDx5MlN0YXJ0PiA8eDJFbmQ+IDx5MkVuZD4gPGR1cmF0aW9uTXM+AAFWAAJWSQACVkoAAlZMAClbTGFuZHJvaWQvdmlldy9Nb3Rpb25FdmVudCRQb2ludGVyQ29vcmRzOwAtW0xhbmRyb2lkL3ZpZXcvTW90aW9uRXZlbnQkUG9pbnRlclByb3BlcnRpZXM7ABJbTGphdmEvbGFuZy9DbGFzczsAE1tMamF2YS9sYW5nL09iamVjdDsAE1tMamF2YS9sYW5nL1N0cmluZzsAKWFuZHJvaWQuaGFyZHdhcmUuaW5wdXQuSUlucHV0TWFuYWdlciRTdHViABlhbmRyb2lkLm9zLlNlcnZpY2VNYW5hZ2VyAAZhcHBlbmQAC2FzSW50ZXJmYWNlAANlcnIABGV4aXQAB2Zvck5hbWUACGdldENsYXNzAApnZXRNZXNzYWdlAAlnZXRNZXRob2QACmdldFNlcnZpY2UAAmlkABBpbmplY3RJbnB1dEV2ZW50AAVpbnB1dAAGaW52b2tlAARtYWluAANtYXgABm9idGFpbgADb3V0AApwYXJzZUZsb2F0AAlwYXJzZUxvbmcACHByZXNzdXJlAA9wcmludFN0YWNrVHJhY2UAB3ByaW50bG4AB3JlY3ljbGUABHNpemUABXNsZWVwAAh0b1N0cmluZwAIdG9vbFR5cGUADHVwdGltZU1pbGxpcwAHdmFsdWVPZgABeAABeQCbAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoiZGVidWciLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MSwic2hhLTEiOiJmYWNlZGY0MWJiZDI4YjU2M2QxZTllMDljNWY3MmQ3YzVjYTU5OGQ1IiwidmVyc2lvbiI6IjguMi4yLWRldiJ9AAAAAgAGgYAEnAgBCbQIAAAAAA4AAAAAAAAAAQAAAAAAAAABAAAATwAAAHAAAAACAAAAHAAAAKwBAAADAAAAEgAAABwCAAAEAAAACQAAAPQCAAAFAAAAGAAAADwDAAAGAAAAAQAAAPwDAAABIAAAAgAAABwEAAADIAAAAgAAAMAJAAABEAAACQAAADQKAAACIAAATwAAAJIKAAAAIAAAAQAAAO4PAAADEAAAAQAAAPwPAAAAEAAAAQAAAAAQAAA=';
const REMOTE_PINCH_DEX_PATH = '/data/local/tmp/devgen-lite-pinch.dex';
const CLEAN_ROOM_PINCH_DEX_PREFIX = 'devgen-lite-pinch-cleanroom-';
const LEGACY_PINCH_DEX_SHA256 = crypto
  .createHash('sha256')
  .update(Buffer.from(DEVGEN_LITE_PINCH_DEX_BASE64, 'base64'))
  .digest('hex');

/**
 * Internal target selector for devgen.DevGenPinch.
 * Set to 'cleanRoom' for promoted Android 14 (API 34) execution; non-API-34 and unknown SDK
 * levels continue routing safely to `legacyEmbedded`.
 * Checked structurally by `scripts/verify-dex.mjs`.
 */
const ACTIVE_PINCH_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';

/**
 * Immutable, module-private allowlist of trusted clean-room DevGenPinch SHA-256 digests.
 * Pinned strictly to the CI-reproducible DEX 038 artifact.
 */
const TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([
  '54536cf5f1655c0319bb068f7744d7477bc524e11e01b306194c10f89c5fae00',
]);

/**
 * Immutable, module-private exact-hash allowlist used by `validatePreparedCleanRoomArtifact()`
 * for non-executing integrity verification against `android-helpers/dex-manifest.json`.
 * Mirrors the pinned clean-room DevGenPinch digest currently active in
 * `TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST` and is never exported or mutable.
 * Verified structurally by `scripts/verify-dex.mjs` against `android-helpers/dex-manifest.json`.
 */
const PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([
  '54536cf5f1655c0319bb068f7744d7477bc524e11e01b306194c10f89c5fae00',
]);

const legacyDeployer = new DexDeployer({ remotePath: REMOTE_PINCH_DEX_PATH, base64: DEVGEN_LITE_PINCH_DEX_BASE64 });
const cleanRoomDeployers = new Map<string, DexDeployer>();

function getInternalCleanRoomCandidate(): CleanRoomHelperArtifact | undefined {
  if (ACTIVE_PINCH_TARGET !== 'cleanRoom' || CLEAN_ROOM_PINCH_DEX_BASE64.length === 0) {
    return undefined;
  }
  const decoded = Buffer.from(CLEAN_ROOM_PINCH_DEX_BASE64, 'base64');
  const expectedSha256 = crypto.createHash('sha256').update(decoded).digest('hex');
  return { base64: CLEAN_ROOM_PINCH_DEX_BASE64, expectedSha256 };
}

function getOrCreateCleanRoomDeployer(validated: { remotePath: string; base64: string; expectedSha256: string }): DexDeployer {
  let entry = cleanRoomDeployers.get(validated.expectedSha256);
  if (!entry) {
    entry = new DexDeployer({
      remotePath: validated.remotePath,
      base64: validated.base64,
      requireSha256: true,
    });
    cleanRoomDeployers.set(validated.expectedSha256, entry);
  }
  return entry;
}

export class PinchHelper {
  /** Returns true when clean-room DevGenPinch is explicitly activated. */
  static isCleanRoomTargetActive(): boolean {
    return ACTIVE_PINCH_TARGET === 'cleanRoom';
  }

  /** Validates a clean-room DevGenPinch artifact against the module-private allowlist. */
  static validateCleanRoomArtifact(artifact?: CleanRoomHelperArtifact): void {
    validateCleanRoomHelperArtifact({
      helperName: 'DevGenPinch',
      remotePathPrefix: CLEAN_ROOM_PINCH_DEX_PREFIX,
      legacySha256: LEGACY_PINCH_DEX_SHA256,
      artifact: artifact ?? getInternalCleanRoomCandidate(),
      allowlist: TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST,
    });
  }

  /**
   * Non-executing integrity check validating the embedded clean-room DevGenPinch DEX against
   * the module-private `PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST`. Accepts no caller input and
   * never activates, deploys, or exposes a runnable clean-room configuration.
   */
  static validatePreparedCleanRoomArtifact(): void {
    const expectedSha256 = PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST[0];
    validateCleanRoomHelperArtifact({
      helperName: 'DevGenPinch',
      remotePathPrefix: CLEAN_ROOM_PINCH_DEX_PREFIX,
      legacySha256: LEGACY_PINCH_DEX_SHA256,
      artifact: { base64: CLEAN_ROOM_PINCH_DEX_BASE64, expectedSha256 },
      allowlist: PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST,
    });
  }

  /**
   * Probes the target device SDK version and returns it when supported for clean-room DevGenPinch
   * (`CLEAN_ROOM_SUPPORTED_SDK_LEVELS`, currently Android 14 / API 34). Unknown, malformed, or
   * failed SDK probes fail closed (returning `{ supported: false, sdkVersion: undefined }`).
   * Abort and deadline errors always propagate immediately.
   */
  private static async probeCleanRoomSdk(
    bridge: AdbBridge,
    serial: string,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<{ supported: boolean; sdkVersion: number | undefined }> {
    const signal = options?.signal;
    const deadlineAt = options?.deadlineAt;
    if (signal?.aborted) {
      throw createAbortError('Pinch gesture aborted');
    }
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw createAbortError('Pinch gesture deadline exceeded');
    }
    const sdkTimeoutMs = deadlineAt !== undefined ? Math.max(1, deadlineAt - Date.now()) : undefined;
    try {
      const sdkInt = await bridge.getSdkVersion(serial, {
        ...(sdkTimeoutMs !== undefined ? { timeoutMs: sdkTimeoutMs } : {}),
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) {
        throw createAbortError('Pinch gesture aborted');
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw createAbortError('Pinch gesture deadline exceeded');
      }
      const normalizedSdk =
        typeof sdkInt === 'number' && Number.isInteger(sdkInt) && sdkInt > 0 ? sdkInt : undefined;
      const supported =
        normalizedSdk !== undefined && CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(normalizedSdk);
      return { supported, sdkVersion: normalizedSdk };
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
        throw isAbortError(err) ? err : createAbortError('Pinch gesture deadline exceeded');
      }
      return { supported: false, sdkVersion: undefined };
    }
  }

  /** Returns true only when the target device reports an approved clean-room SDK level (API 34). */
  static async isCleanRoomSdkSupported(
    bridge: AdbBridge,
    serial: string,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<boolean> {
    const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial, options);
    return probe.supported;
  }

  /**
   * Asserts that the target device reports an approved clean-room SDK level (API 34), throwing a
   * structured `PinchHelperError('UNSUPPORTED_API_LEVEL')` on unsupported or unknown devices.
   */
  static async assertCleanRoomSdkSupported(
    bridge: AdbBridge,
    serial: string,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<void> {
    const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial, options);
    if (!probe.supported) {
      throw new PinchHelperError(
        'UNSUPPORTED_API_LEVEL',
        `Clean-room DevGenPinch requires Android 14 (API 34); detected SDK ${probe.sdkVersion ?? 'unknown'}.`,
        probe.sdkVersion,
        CLEAN_ROOM_SUPPORTED_SDK_LEVELS
      );
    }
  }

  /**
   * Executes a synchronized dual-pointer pinch gesture on the device using devgen-pinch.dex.
   * Assigns distinct MotionEvent pointer IDs (Pointer 0 for Finger 1, Pointer 1 for Finger 2).
   *
   * Trust boundary: always binds exclusively to module-private `ACTIVE_PINCH_TARGET`,
   * `TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST`, and `CLEAN_ROOM_PINCH_DEX_BASE64` — callers cannot
   * inject an allowlist or arbitrary DEX artifact.
   *
   * Return & error semantics:
   * - Returns `true` only when the helper emits an exact `DEVGEN_PINCH_OK` line with no error markers.
   * - Returns `false` only for confirmed pre-dispatch rejections (missing/corrupt DEX,
   *   `DEVGEN_PINCH_ERR:INVALID_ARGS`, `DEVGEN_PINCH_ERR:SERVICE_UNAVAILABLE`, or legacy `Usage:`)
   *   where no `MotionEvent` could have been injected, allowing safe fallback.
   * - Throws `DexDeploymentError`, `PinchHelperError`, `AbortError`, or transport errors for
   *   integrity failures, API incompatibilities, cancellations, post-dispatch rejections
   *   (`INJECT_REJECTED` / `INVOKE_FAILED`), crashes, or ambiguous output so callers never
   *   dispatch a duplicate gesture after possible partial execution.
   */
  static async pinch(
    bridge: AdbBridge,
    serial: string,
    f1From: Point,
    f1To: Point,
    f2From: Point,
    f2To: Point,
    durationMs: number,
    options?: PinchExecutionOptions
  ): Promise<boolean> {
    const signal = options?.signal;
    const deadlineAt = options?.deadlineAt;
    const isExpired = (): boolean => deadlineAt !== undefined && Date.now() >= deadlineAt;
    const ensureActive = (): void => {
      if (signal?.aborted) {
        throw createAbortError('Pinch gesture aborted');
      }
      if (isExpired()) {
        throw createAbortError('Pinch gesture deadline exceeded');
      }
    };

    ensureActive();
    let activeDeployer = legacyDeployer;
    let activeRemotePath = REMOTE_PINCH_DEX_PATH;
    if (ACTIVE_PINCH_TARGET === 'cleanRoom') {
      const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial, { signal, deadlineAt });
      ensureActive();
      if (!probe.supported) {
        if (options?.strictCleanRoom) {
          throw new PinchHelperError(
            'UNSUPPORTED_API_LEVEL',
            `Clean-room DevGenPinch requires Android 14 (API 34); detected SDK ${probe.sdkVersion ?? 'unknown'}.`,
            probe.sdkVersion,
            CLEAN_ROOM_SUPPORTED_SDK_LEVELS
          );
        }
        // Fail closed for clean-room: route safely to legacyEmbedded without deploying clean-room DEX.
      } else {
        const validated = validateCleanRoomHelperArtifact({
          helperName: 'DevGenPinch',
          remotePathPrefix: CLEAN_ROOM_PINCH_DEX_PREFIX,
          legacySha256: LEGACY_PINCH_DEX_SHA256,
          artifact: getInternalCleanRoomCandidate(),
          allowlist: TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST,
        });
        activeDeployer = getOrCreateCleanRoomDeployer(validated);
        activeRemotePath = validated.remotePath;
      }
    }

    await activeDeployer.ensureDeployed(bridge, serial, { signal, deadlineAt });
    ensureActive();

    const baseTimeoutMs = Math.max(5000, Math.min(70000, durationMs + 5000));
    const effectiveTimeoutMs = deadlineAt !== undefined
      ? Math.max(1, Math.min(baseTimeoutMs, deadlineAt - Date.now()))
      : baseTimeoutMs;
    const cmd = `CLASSPATH=${activeRemotePath} app_process /data/local/tmp devgen.DevGenPinch ${f1From.x} ${f1From.y} ${f1To.x} ${f1To.y} ${f2From.x} ${f2From.y} ${f2To.x} ${f2To.y} ${durationMs}`;
    try {
      const out = await bridge.executeShell(serial, cmd, effectiveTimeoutMs, false, signal);
      ensureActive();
      if (isConfirmedPinchSuccess(out)) {
        return true;
      }
      if (
        !PINCH_OK_MARKER_REGEX.test(out) &&
        !PINCH_ERROR_MARKER_REGEX.test(out) &&
        DexDeployer.isMissingOrCorruptDexError(out)
      ) {
        activeDeployer.clearDeploymentCache(serial);
        return false;
      }
      if (isPreDispatchPinchRejection(out)) {
        return false;
      }
      throw new PinchHelperError(
        'PINCH_EXECUTION_FAILED',
        'Dual-pointer pinch helper failed after launch or returned ambiguous output; refusing duplicate parallel-swipe fallback.'
      );
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || isExpired()) {
        throw isAbortError(err) ? err : createAbortError('Pinch gesture deadline exceeded');
      }
      if (err instanceof Error && DexDeployer.isMissingOrCorruptDexError(err.message)) {
        activeDeployer.clearDeploymentCache(serial);
      }
      throw err;
    }
  }

  /**
   * Clears deployment cache (legacy and clean-room) for a specific device or all devices.
   */
  static clearDeploymentCache(serial?: string): void {
    legacyDeployer.clearDeploymentCache(serial);
    for (const entry of cleanRoomDeployers.values()) {
      entry.clearDeploymentCache(serial);
    }
  }
}
