/**
 * DevGen Lite In-Memory UI Hierarchy Inspector.
 * Extracts the complete live Android AccessibilityNodeInfo hierarchy directly from memory
 * via UiAutomation under shell UID (2000), streaming XML directly to stdout in sub-200ms,
 * completely eliminating disk file write latency and uiautomator's 1000ms idle-wait penalty.
 */

import crypto from 'node:crypto';
import type { AdbBridge } from '../device/adb-bridge.js';
import {
  CLEAN_ROOM_SUPPORTED_SDK_LEVELS,
  createAbortError,
  isAbortError,
  sleepAbortable,
} from '../device/runtime-constants.js';
import {
  DexDeployer,
  type CleanRoomHelperArtifact,
  validateCleanRoomHelperArtifact,
} from './dex-deployer.js';
import { CLEAN_ROOM_INSPECT_DEX_BASE64 } from './clean-room-inspect-dex.js';
import { extractCompleteHierarchyXml } from './ui-node-finder.js';

const DEVGEN_LITE_INSPECT_DEX_BASE64 =
  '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FgAAAAEAAAAUAAAAAQAAAAAAAAABAAAAFQAAAAIAAAAMABUAAQAAAAIAAAABAAAAAwAAAAMAAAAGAA0AAQAAAAEAAAAIAAAAAgAAAA0ACQADAAAADQAMAAkAAAABAAAAFwABIAAKICA8L25vZGU+CgAPICA8bm9kZSBpbmRleD0iAAQgLz4KAAogYm91bmRzPSJbAAEiAAUmYW1wOwAGJmFwb3M7AAQmZ3Q7AAQmbHQ7AAYmcXVvdDsAASwADDwvaGllcmFyY2h5PgA5PD94bWwgdmVyc2lvbj0nMS4wJyBlbmNvZGluZz0nVVRGLTgnIHN0YW5kYWxvbmU9J3llcycgPz4KABk8aGllcmFyY2h5IHJvdGF0aW9uPSIwIj4KAAY8aW5pdD4AAj0iAAM9IiIAAj4KAAFDAAJDSQAWREVWR0VOX0lOU1BFQ1RfRVJST1I6IAAmREVWR0VOX0lOU1BFQ1RfRVJST1I6IHJvb3Qgd2luZG93IG51bGwADURldkdlbkluc3BlY3QAEkRldkdlbkluc3BlY3QuamF2YQABSQABSgABTAACTEMAAkxJAAJMTAADTExMAAJMWgAXTGFuZHJvaWQvZ3JhcGhpY3MvUmVjdDsAGkxhbmRyb2lkL29zL0hhbmRsZXJUaHJlYWQ7ABNMYW5kcm9pZC9vcy9Mb29wZXI7ADJMYW5kcm9pZC92aWV3L2FjY2Vzc2liaWxpdHkvQWNjZXNzaWJpbGl0eU5vZGVJbmZvOwAWTGRldmdlbi9EZXZHZW5JbnNwZWN0OwAVTGphdmEvaW8vUHJpbnRTdHJlYW07ABhMamF2YS9sYW5nL0NoYXJTZXF1ZW5jZTsAEUxqYXZhL2xhbmcvQ2xhc3M7ABJMamF2YS9sYW5nL09iamVjdDsAEkxqYXZhL2xhbmcvU3RyaW5nOwAZTGphdmEvbGFuZy9TdHJpbmdCdWlsZGVyOwASTGphdmEvbGFuZy9TeXN0ZW07ABJMamF2YS9sYW5nL1RocmVhZDsAFUxqYXZhL2xhbmcvVGhyb3dhYmxlOwAfTGphdmEvbGFuZy9yZWZsZWN0L0NvbnN0cnVjdG9yOwAaTGphdmEvbGFuZy9yZWZsZWN0L01ldGhvZDsAAVYAAlZJAAJWSgACVkwAA1ZMTAAEVkxMSQAEVkxMTAACVloAAVoAEltMamF2YS9sYW5nL0NsYXNzOwATW0xqYXZhL2xhbmcvT2JqZWN0OwATW0xqYXZhL2xhbmcvU3RyaW5nOwACXSIAAl1bACNhbmRyb2lkLmFwcC5JVWlBdXRvbWF0aW9uQ29ubmVjdGlvbgAYYW5kcm9pZC5hcHAuVWlBdXRvbWF0aW9uACJhbmRyb2lkLmFwcC5VaUF1dG9tYXRpb25Db25uZWN0aW9uAAZhcHBlbmQACmFwcGVuZEF0dHIABmJvdHRvbQAGY2hhckF0AAljaGVja2FibGUAB2NoZWNrZWQABWNsYXNzAAljbGlja2FibGUAB2Nvbm5lY3QADGNvbnRlbnQtZGVzYwAXZGFsdmlrLnN5c3RlbS5WTVJ1bnRpbWUACmRpc2Nvbm5lY3QACGR1bXBOb2RlAAdlbmFibGVkAANlcnIACWVzY2FwZVhtbAAEZXhpdAAJZm9jdXNhYmxlAAdmb2N1c2VkAAdmb3JOYW1lABFnZXRCb3VuZHNJblNjcmVlbgAIZ2V0Q2hpbGQADWdldENoaWxkQ291bnQADGdldENsYXNzTmFtZQAVZ2V0Q29udGVudERlc2NyaXB0aW9uABZnZXREZWNsYXJlZENvbnN0cnVjdG9yABFnZXREZWNsYXJlZE1ldGhvZAAJZ2V0TG9vcGVyAApnZXRNZXNzYWdlAA5nZXRQYWNrYWdlTmFtZQAVZ2V0Um9vdEluQWN0aXZlV2luZG93AApnZXRSdW50aW1lAAdnZXRUZXh0ABVnZXRWaWV3SWRSZXNvdXJjZU5hbWUABmludm9rZQALaXNDaGVja2FibGUACWlzQ2hlY2tlZAALaXNDbGlja2FibGUACWlzRW5hYmxlZAALaXNGb2N1c2FibGUACWlzRm9jdXNlZAAPaXNMb25nQ2xpY2thYmxlAAppc1Bhc3N3b3JkAAxpc1Njcm9sbGFibGUACmlzU2VsZWN0ZWQABGxlZnQABmxlbmd0aAAObG9uZy1jbGlja2FibGUABG1haW4AC25ld0luc3RhbmNlAANvdXQAB3BhY2thZ2UACHBhc3N3b3JkAA9wcmludFN0YWNrVHJhY2UAB3ByaW50bG4ABHF1aXQAB3JlY3ljbGUAC3Jlc291cmNlLWlkAAVyaWdodAAKc2Nyb2xsYWJsZQAIc2VsZWN0ZWQADXNldEFjY2Vzc2libGUAFnNldEhpZGRlbkFwaUV4ZW1wdGlvbnMABXNsZWVwAAVzdGFydAAEdGV4dAAIdG9TdHJpbmcAA3RvcAAHdmFsdWVPZgCbAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoiZGVidWciLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MSwic2hhLTEiOiJmYWNlZGY0MWJiZDI4YjU2M2QxZTllMDljNWY3MmQ3YzVjYTU5OGQ1IiwidmVyc2lvbiI6IjguMi4yLWRldiJ9AAAABQAYgYAEnAwBCrQMAQqUDQEK8BEBCbQTAAAAAAAOAAAAAAAAAAEAAAAAAAAAAQAAAIgAAABwAAAAAgAAABgAAACQAgAAAwAAABsAAADwAgAABAAAAAYAAAA0BAAABQAAADMAAABkBAAABgAAAAEAAAD8BQAAASAAAAUAAAAcBgAAAyAAAAUAAAA+DQAAARAAAA8AAAD0DQAAAiAAAIgAAAByDgAAACAAAAEAAAD9FQAAAxAAAAEAAAAYFgAAABAAAAEAAAAcFgAA';
const REMOTE_INSPECT_DEX_PATH = '/data/local/tmp/devgen-lite-inspect.dex';
const CLEAN_ROOM_INSPECT_DEX_PREFIX = 'devgen-lite-inspect-cleanroom-';
const LEGACY_INSPECT_DEX_SHA256 = crypto
  .createHash('sha256')
  .update(Buffer.from(DEVGEN_LITE_INSPECT_DEX_BASE64, 'base64'))
  .digest('hex');

/**
 * Internal target selector for devgen.DevGenInspect.
 * Set to 'cleanRoom' for promoted Android 14 (API 34) execution; non-API-34 and unknown SDK
 * levels continue routing safely to `legacyEmbedded`.
 * Checked statically by `scripts/verify-dex.mjs`.
 */
const ACTIVE_INSPECT_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';

/**
 * Immutable, module-private allowlist of trusted clean-room DevGenInspect SHA-256 digests.
 * Pinned strictly to the CI-reproducible, physically validated DEX 038 artifact.
 */
const TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST: readonly string[] = Object.freeze([
  'd17e6caada528d1d8573b4e1748977f9f9dbe3c6fbc5268420814bff379901b5',
]);

const legacyDeployer = new DexDeployer({ remotePath: REMOTE_INSPECT_DEX_PATH, base64: DEVGEN_LITE_INSPECT_DEX_BASE64 });
const cleanRoomDeployers = new Map<string, DexDeployer>();

function getInternalCleanRoomCandidate(): CleanRoomHelperArtifact | undefined {
  if (ACTIVE_INSPECT_TARGET !== 'cleanRoom' || CLEAN_ROOM_INSPECT_DEX_BASE64.length === 0) {
    return undefined;
  }
  const decoded = Buffer.from(CLEAN_ROOM_INSPECT_DEX_BASE64, 'base64');
  const expectedSha256 = crypto.createHash('sha256').update(decoded).digest('hex');
  return { base64: CLEAN_ROOM_INSPECT_DEX_BASE64, expectedSha256 };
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

/** Deterministic helper error tokens that must fail fast without retrying. */
const INSPECT_ERROR_TOKEN_REGEX = /^DEVGEN_INSPECT_ERR:/m;

export interface InspectRuntimeTargetConfig {
  readonly activeTarget: 'legacyEmbedded' | 'cleanRoom';
  readonly allowlist: readonly string[];
  readonly cleanRoomArtifact?: CleanRoomHelperArtifact;
}

export class InspectHelper {
  /** Returns true when clean-room DevGenInspect is explicitly activated. */
  static isCleanRoomTargetActive(): boolean {
    return ACTIVE_INSPECT_TARGET === 'cleanRoom';
  }

  /** Validates a clean-room DevGenInspect artifact against the module-private allowlist. */
  static validateCleanRoomArtifact(artifact?: CleanRoomHelperArtifact): void {
    validateCleanRoomHelperArtifact({
      helperName: 'DevGenInspect',
      remotePathPrefix: CLEAN_ROOM_INSPECT_DEX_PREFIX,
      legacySha256: LEGACY_INSPECT_DEX_SHA256,
      artifact: artifact ?? getInternalCleanRoomCandidate(),
      allowlist: TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST,
    });
  }

  /**
   * Returns true only when the target device reports an explicitly supported Android SDK level
   * (`CLEAN_ROOM_SUPPORTED_SDK_LEVELS`, currently API 34). Unknown, malformed, or failed SDK probes
   * fail closed for clean-room execution (returning false so callers route to `legacyEmbedded`).
   * Abort and deadline errors always propagate immediately.
   */
  private static async isCleanRoomSdkSupported(
    bridge: AdbBridge,
    serial: string,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<boolean> {
    const signal = options?.signal;
    const deadlineAt = options?.deadlineAt;
    if (signal?.aborted) {
      throw createAbortError('Inspect hierarchy dump aborted');
    }
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw createAbortError('Inspect hierarchy dump deadline exceeded');
    }
    const sdkTimeoutMs = deadlineAt !== undefined ? deadlineAt - Date.now() : undefined;
    try {
      const sdkInt = await bridge.getSdkVersion(serial, {
        ...(sdkTimeoutMs !== undefined ? { timeoutMs: sdkTimeoutMs } : {}),
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) {
        throw createAbortError('Inspect hierarchy dump aborted');
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw createAbortError('Inspect hierarchy dump deadline exceeded');
      }
      return sdkInt !== undefined && CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(sdkInt);
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
        throw isAbortError(err) ? err : createAbortError('Inspect hierarchy dump deadline exceeded');
      }
      // Unknown or failed SDK probe fails closed for clean-room execution (routes to legacyEmbedded).
      return false;
    }
  }

  /**
   * Fast in-memory UI hierarchy dump using devgen-inspect.dex via app_process.
   * Dumps active window directly to stdout without disk write latency.
   * Deterministic helper errors (`DEVGEN_INSPECT_ERR:*` / error markers) abort retries immediately
   * so the caller falls back promptly, while transient empty/truncated/failed reads retry up to 3 times.
   * Clean-room execution is gated strictly to `CLEAN_ROOM_SUPPORTED_SDK_LEVELS` (API 34); other or
   * unknown SDK levels route safely to `legacyEmbedded` without deploying the clean-room DEX.
   */
  static async dumpHierarchy(
    bridge: AdbBridge,
    serial: string,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<string | undefined> {
    return InspectHelper.dumpHierarchyWithConfig(bridge, serial, options, {
      activeTarget: ACTIVE_INSPECT_TARGET,
      allowlist: TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST,
      cleanRoomArtifact: getInternalCleanRoomCandidate(),
    });
  }

  /**
   * Internal execution helper accepting an explicit target configuration for deterministic
   * host-side regression testing of clean-room SDK gating, integrity failure propagation, and
   * legacy routing without altering production `ACTIVE_INSPECT_TARGET`.
   */
  static async dumpHierarchyWithConfig(
    bridge: AdbBridge,
    serial: string,
    options: { signal?: AbortSignal; deadlineAt?: number } | undefined,
    config: InspectRuntimeTargetConfig
  ): Promise<string | undefined> {
    const signal = options?.signal;
    const deadlineAt = options?.deadlineAt;
    const isExpired = (): boolean => deadlineAt !== undefined && Date.now() >= deadlineAt;
    const ensureActive = (): void => {
      if (signal?.aborted) {
        throw createAbortError('Inspect hierarchy dump aborted');
      }
      if (isExpired()) {
        throw createAbortError('Inspect hierarchy dump deadline exceeded');
      }
    };

    ensureActive();
    let activeDeployer = legacyDeployer;
    let activeRemotePath = REMOTE_INSPECT_DEX_PATH;
    if (config.activeTarget === 'cleanRoom') {
      const sdkSupported = await InspectHelper.isCleanRoomSdkSupported(bridge, serial, { signal, deadlineAt });
      ensureActive();
      if (sdkSupported) {
        const validated = validateCleanRoomHelperArtifact({
          helperName: 'DevGenInspect',
          remotePathPrefix: CLEAN_ROOM_INSPECT_DEX_PREFIX,
          legacySha256: LEGACY_INSPECT_DEX_SHA256,
          artifact: config.cleanRoomArtifact,
          allowlist: config.allowlist,
        });
        activeDeployer = getOrCreateCleanRoomDeployer(validated);
        activeRemotePath = validated.remotePath;
      }
    }

    await activeDeployer.ensureDeployed(bridge, serial, { signal, deadlineAt });
    ensureActive();

    const cmd = `CLASSPATH=${activeRemotePath} app_process /data/local/tmp devgen.DevGenInspect`;
    for (let attempt = 0; attempt < 3; attempt++) {
      ensureActive();
      if (attempt > 0) {
        if (deadlineAt !== undefined && deadlineAt - Date.now() <= 75) {
          throw createAbortError('Inspect hierarchy dump deadline exceeded');
        }
        await sleepAbortable(75, signal);
        ensureActive();
      }
      const timeoutMs = deadlineAt !== undefined
        ? Math.max(1, Math.min(3000, deadlineAt - Date.now()))
        : 3000;
      try {
        const out = await bridge.executeShell(serial, cmd, timeoutMs, false, signal);
        ensureActive();
        if (out && DexDeployer.isMissingOrCorruptDexError(out)) {
          activeDeployer.clearDeploymentCache(serial);
          return undefined;
        }
        if (out && (INSPECT_ERROR_TOKEN_REGEX.test(out) || DexDeployer.hasHelperErrorMarker(out))) {
          return undefined;
        }
        if (out) {
          const completeXml = extractCompleteHierarchyXml(out);
          if (completeXml !== undefined) {
            return completeXml;
          }
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err) || isExpired()) {
          throw isAbortError(err) ? err : createAbortError('Inspect hierarchy dump deadline exceeded');
        }
        if (err instanceof Error && DexDeployer.isMissingOrCorruptDexError(err.message)) {
          activeDeployer.clearDeploymentCache(serial);
          return undefined;
        }
        // Transient reflection, animation, or frame swap anomaly, retry fast path
      }
    }
    return undefined;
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
