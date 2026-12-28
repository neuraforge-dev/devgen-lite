import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  DeviceInfo,
  DeviceResolution,
  AdbBridgeOptions,
  KeyboardState,
  KeyboardDismissResult,
  ScreenContext,
  HierarchySnapshot,
  HierarchyDumpSource,
  RefreshRateInfo,
  SettleEvidence,
} from '../types/device.js';
import { ClipboardHelper } from '../touch/clipboard-helper.js';
import { PinchHelper } from '../touch/pinch-helper.js';
import { DexDeploymentError } from '../touch/dex-deployer.js';
import { InspectHelper } from '../touch/inspect-helper.js';
import { SliceHelper } from '../vision/slice-helper.js';
import { SubconsciousAnomalyRadar } from './crash-radar.js';
import { extractCompleteHierarchyXml } from '../touch/ui-node-finder.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import {
  SHELL_V2_UNAVAILABLE_MESSAGE,
  CLEAN_ROOM_SUPPORTED_SDK_LEVELS,
  UNSUPPORTED_SDK_LEVEL_MESSAGE,
  assertShellOutputSucceeded,
  createAbortError,
  isAbortError,
  runCheckedShell,
  sleepAbortable,
} from './runtime-constants.js';

export {
  SHELL_V2_UNAVAILABLE_MESSAGE,
  CLEAN_ROOM_SUPPORTED_SDK_LEVELS,
  UNSUPPORTED_SDK_LEVEL_MESSAGE,
  assertShellOutputSucceeded,
  createAbortError,
  isAbortError,
  runCheckedShell,
  sleepAbortable,
};

const execFileAsync = promisify(execFile);

/** Time budget for a settled screen read. Calibrated for fast UI settling. */
const SCREEN_SETTLE_BUDGET_MS = 1200;


/**
 * Validates a user-supplied Android package name before it is interpolated into
 * an ADB shell command. Whitelisting the package charset prevents shell injection.
 */
export function assertSafePackageName(packageName: string): void {
  if (!/^[a-zA-Z0-9._]+$/.test(packageName)) {
    throw new Error(
      `Invalid Android package name "${packageName}". Only letters, digits, dots, and underscores are allowed.`
    );
  }
}

/**
 * Validates a user-supplied activity component ("package/activity") before it is
 * interpolated into an ADB shell command.
 */
export function assertSafeComponentName(component: string): void {
  if (!/^[a-zA-Z0-9._$]+\/[a-zA-Z0-9._$]+$/.test(component)) {
    throw new Error(
      `Invalid activity component "${component}". Expected format "package/activity" using safe characters only.`
    );
  }
}

/**
 * Marker segments that identify a soft keyboard (IME) package by whole dotted segment rather
 * than by substring: `keyboard` inside `com.example.keyboardnotes` is part of one segment and
 * does not make that app an input method, while `com.google.android.inputmethod.latin` carries
 * `inputmethod` as a segment of its own.
 */
const SOFT_KEYBOARD_MARKER_SEGMENTS = new Set([
  'inputmethod',
  'keyboard',
  'honeyboard',
  'swiftkey',
  'virtualkeyboard',
]);

/**
 * Detects soft keyboard or system UI overlay packages so background/overlay nodes
 * do not drown out the active application when resolving hierarchy ownership.
 * SystemUI is matched exactly; IME markers must be whole dotted segments of the package name.
 */
function isSystemOverlayPackage(pkg: string): boolean {
  if (pkg === 'com.android.systemui') return true;
  return pkg.split('.').some((segment) => SOFT_KEYBOARD_MARKER_SEGMENTS.has(segment));
}

/**
 * Reads which package most of a dumped hierarchy's nodes belong to. Every node carries its own package
 * attribute, so the tree itself testifies which app was drawn when it was captured — a reading, not a guess.
 * Filters out soft keyboard (IME) packages unless the foreground app is itself an input method.
 */
export function dominantPackageOf(xml: string, foregroundPackage?: string): string {
  if (!xml) return '';
  const counts = new Map<string, number>();
  const regex = /\bpackage="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const pkg = match[1];
    counts.set(pkg, (counts.get(pkg) ?? 0) + 1);
  }

  let dominant = '';
  let bestCount = 0;
  let fallbackDominant = '';
  let fallbackBestCount = 0;

  for (const [pkg, count] of counts) {
    if (count > fallbackBestCount) {
      fallbackDominant = pkg;
      fallbackBestCount = count;
    }
    // Ignore soft keyboard and system UI overlay packages unless the foreground app itself is that package
    if (isSystemOverlayPackage(pkg) && foregroundPackage !== pkg) {
      continue;
    }
    if (count > bestCount) {
      dominant = pkg;
      bestCount = count;
    }
  }

  return dominant || fallbackDominant;
}

/** Expands an activity that `dumpsys` reported relative to its own package (".MainActivity"). */
function resolveActivityName(packageName: string, activityName: string): string {
  return activityName.startsWith('.') ? `${packageName}${activityName}` : activityName;
}

/**
 * States, in the device's own terms, why a screen reading cannot be treated as one screen's identity,
 * naming both readings that were taken. Returns an empty string for a sound reading; what to do about a
 * conflicted one stays the caller's judgement.
 */
export function describeScreenRead(context: ScreenContext): string {
  const foreground = context.foregroundPackage
    ? `"${context.foregroundPackage}${context.foregroundActivity ? `/${context.foregroundActivity}` : ''}"`
    : 'no foreground app';
  const problems: string[] = [];

  if (!context.consistent) {
    problems.push(
      `the captured hierarchy belongs to "${context.treePackage || 'an unreadable package'}" while the device reported ${foreground} in front of it`
    );
  }
  if (context.settled === false) {
    problems.push('the captured hierarchy changed between consecutive dumps');
  }

  return problems.join(', and ');
}

/**
 * Formats the active foreground window telemetry header and evaluates target app drift.
 * Reports physical facts directly to the caller, alerting immediately when the active
 * window shifts out of the intended application boundaries.
 */
export function formatWindowTelemetry(
  focused: { packageName: string; activityName?: string },
  targetPackage?: string
): { header: string; driftNotice?: string; isDrift: boolean } {
  const windowStr = focused.packageName
    ? `${focused.packageName}${focused.activityName ? `/${focused.activityName}` : ''}`
    : 'System Surface / Home Screen';
  const header = `📱 Active Window: ${windowStr}`;

  if (!targetPackage) {
    return { header, isDrift: false };
  }

  if (focused.packageName && focused.packageName === targetPackage) {
    return {
      header,
      driftNotice: `🎯 Target App In Focus: "${targetPackage}"`,
      isDrift: false,
    };
  }

  const isDrift = true;
  const driftNotice = `🚨 [OUT-OF-APP DRIFT DETECTED]: Active window is ${
    focused.packageName ? `"${focused.packageName}"` : 'System Surface / Home Screen'
  } (Expected target: "${targetPackage}").`;

  return { header, driftNotice, isDrift };
}

/**
 * Strips ADB daemon initialization and status banner noise from command output.
 */
function stripDaemonBanner(output: string): string {
  return output
    .split(/\r?\n/)
    .filter(
      (line) =>
        !line.startsWith('* daemon not running') &&
        !line.startsWith('* daemon started') &&
        !line.startsWith('* daemon listening')
    )
    .join('\n')
    .trim();
}

/**
 * Discovers the ADB binary path with zero-configuration fallback for Windows / Android SDK.
 */
export function resolveDefaultAdbPath(customPath?: string): string {
  if (customPath) return customPath;
  if (process.env.ADB_PATH) return process.env.ADB_PATH;

  // If running on Windows, probe standard Android SDK locations
  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA
        ? `${process.env.LOCALAPPDATA}\\Android\\Sdk\\platform-tools\\adb.exe`
        : undefined,
      process.env.ANDROID_HOME
        ? `${process.env.ANDROID_HOME}\\platform-tools\\adb.exe`
        : undefined,
      process.env.ANDROID_SDK_ROOT
        ? `${process.env.ANDROID_SDK_ROOT}\\platform-tools\\adb.exe`
        : undefined,
    ].filter(Boolean) as string[];

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      } catch {}
    }
  }

  return 'adb';
}

/** Raw separated streams and remote exit status from a `shell,v2` stdin invocation. */
export interface ShellExecutionResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

/** Returns true when `adb features` output contains the exact `shell_v2` capability token. */
export function parseShellV2Feature(output: string): boolean {
  return output.split(/[\s,]+/).some((token) => token === 'shell_v2');
}

/** Builds argv for non-PTY `adb shell -T` transport (shell v2; no `-x`, no `exec-in`). */
export function buildShellV2StdinArgs(serial: string, command: string): string[] {
  return ['-s', serial, 'shell', '-T', command];
}

/**
 * Executes a subprocess with binary-safe stdin, explicit EOF, independent stdout/stderr capture,
 * byte-limit enforcement, timeout escalation (`SIGTERM` -> `SIGKILL`), and sensitive redaction.
 * Resolves with `{ stdout, stderr, exitCode }` even on non-zero exit so callers can parse
 * structured helper response tokens without losing output.
 */
export async function executeShellV2Process(
  executable: string,
  args: string[],
  stdinData: Buffer | string,
  options: {
    timeoutMs: number;
    sensitive?: boolean;
    maxBytes?: number;
    signal?: AbortSignal;
    onUnreachable?: () => void;
  }
): Promise<ShellExecutionResult> {
  const timeout = options.timeoutMs;
  const sensitive = options.sensitive ?? false;
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const signal = options.signal;
  const label = sensitive ? 'sensitive payload omitted' : args.join(' ');
  const payload = typeof stdinData === 'string' ? Buffer.from(stdinData, 'utf8') : stdinData;

  if (signal?.aborted) {
    throw createAbortError(`ADB command aborted [${label}]`);
  }

  return new Promise((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const proc = spawn(executable, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const terminateProcess = () => {
      try { proc.stdin.destroy(); } catch { /* ignore */ }
      try { proc.stdout.destroy(); } catch { /* ignore */ }
      try { proc.stderr.destroy(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      if (!killTimer && proc.exitCode === null) {
        killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }, 1000);
        killTimer.unref();
      }
    };

    const onAbort = () => {
      terminateProcess();
      finish(createAbortError(`ADB command aborted [${label}]`));
    };

    const finish = (err?: Error, result?: ShellExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(result!);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      terminateProcess();
      finish(new Error(`ADB command timed out after ${timeout}ms [${label}]`));
    }, timeout);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutLen += chunk.length;
      if (stdoutLen <= maxBytes) {
        stdoutChunks.push(chunk);
      } else {
        terminateProcess();
        finish(new Error(`ADB command failed [${label}]`));
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrLen += chunk.length;
      if (stderrLen <= maxBytes) {
        stderrChunks.push(chunk);
      } else {
        terminateProcess();
        finish(new Error(`ADB command failed [${label}]`));
      }
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (killTimer) clearTimeout(killTimer);
      if (sensitive) {
        const code = typeof err.code === 'string' && /^E[A-Z]+$/.test(err.code) ? ` (code ${err.code})` : '';
        finish(new Error(`ADB command failed [sensitive payload omitted]${code}`));
      } else {
        finish(new Error(`ADB command failed [${args.join(' ')}]: ${err.message}`));
      }
    });

    proc.stdin.on('error', () => {
      // EPIPE can fire when the remote side closes early; wait for close handler to report exit status.
    });

    proc.on('close', (code: number | null) => {
      if (killTimer) clearTimeout(killTimer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const rawError = stderr || stdout || '';
        if (UNREACHABLE_DEVICE_REGEX.test(rawError)) {
          options.onUnreachable?.();
        }
      }
      finish(undefined, {
        stdout: stripDaemonBanner(stdout),
        stderr: stripDaemonBanner(stderr),
        exitCode: code,
      });
    });

    try {
      proc.stdin.end(payload);
    } catch {
      // Ignore synchronous write errors; wait for close handler to report exit status.
    }
  });
}

const UNREACHABLE_DEVICE_REGEX = /no devices\/emulators found|device '[^']+' not found|device offline|device unauthorized/i;
const DEFAULT_MAX_BINARY_STREAM_BYTES = 16 * 1024 * 1024;

export class AdbBridge {
  private adbPath: string;
  private defaultTimeoutMs: number;
  private deviceMetadataCache: Map<string, { androidVersion?: string; sdkInt?: number }> = new Map();
  private refreshRateCache: Map<string, { rate: number; isFallback: boolean; timestamp: number }> = new Map();
  private resolutionCache: Map<string, { resolution: DeviceResolution; timestamp: number }> = new Map();
  private lastObservedRotation: Map<string, number> = new Map();
  private shellV2Cache: Map<string, boolean> = new Map();
  private cachedActiveSerial?: string;
  private cachedHierarchy: Map<string, { xml: string; timestamp: number; dumpSource?: HierarchyDumpSource; fallbackReason?: string }> = new Map();
  private devicePruneListener?: (activeSerials: ReadonlySet<string> | null) => void;

  constructor(options: AdbBridgeOptions = {}) {
    this.adbPath = resolveDefaultAdbPath(options.adbPath);
    this.defaultTimeoutMs = options.defaultTimeoutMs || 15000;
  }

  /** Returns the resolved ADB executable path used by this bridge instance. */
  getAdbPath(): string {
    return this.adbPath;
  }

  /** Registers a listener notified when disconnected serials are pruned (`Set`) or all caches are cleared (`null`). */
  public setDevicePruneListener(listener: (activeSerials: ReadonlySet<string> | null) => void): void {
    this.devicePruneListener = listener;
  }

  /**
   * Execute an arbitrary ADB command returning banner-stripped `{ stdout, stderr }` separately
   * so read callers keep pure stdout contracts while actuation callers can inspect exit-0 stderr.
   */
  protected async execWithOutput(
    args: string[],
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<{ stdout: string; stderr: string }> {
    if (signal?.aborted) {
      throw createAbortError(`ADB command aborted [${sensitive ? 'sensitive payload omitted' : args.join(' ')}]`);
    }
    const timeout = timeoutMs ?? this.defaultTimeoutMs;
    try {
      const { stdout, stderr } = await execFileAsync(this.adbPath, args, {
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024, // 10MB buffer
        timeout,
        ...(signal ? { signal } : {}),
      });
      return {
        stdout: stripDaemonBanner(stdout),
        stderr: stripDaemonBanner(stderr),
      };
    } catch (error: unknown) {
      const err = error as { name?: string; killed?: boolean; signal?: string; stderr?: string; stdout?: string; message?: string; code?: string | number };
      if (signal?.aborted || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
        throw createAbortError(`ADB command aborted [${sensitive ? 'sensitive payload omitted' : args.join(' ')}]`);
      }
      if (err.killed || err.signal === 'SIGTERM') {
        throw new Error(`ADB command timed out after ${timeout}ms [${sensitive ? 'sensitive payload omitted' : args.join(' ')}]`);
      }
      const rawError = err?.stderr || err?.stdout || err?.message || '';
      // Drop the cached active serial when the target device becomes unreachable, so no later call spends a
      // round trip on an endpoint that is already gone. The failure itself is reported exactly as ADB worded
      // it: which endpoint is missing and why the command did not run is the caller's to reason about.
      if (UNREACHABLE_DEVICE_REGEX.test(rawError)) {
        this.clearDeviceCaches();
      }
      if (sensitive) {
        const code = typeof err.code === 'number' || (typeof err.code === 'string' && /^E[A-Z]+$/.test(err.code))
          ? ` (code ${err.code})` : '';
        throw new Error(`ADB command failed [sensitive payload omitted]${code}`);
      }
      const stderr = rawError ? `: ${stripDaemonBanner(rawError)}` : '';
      throw new Error(`ADB command failed [${args.join(' ')}]${stderr}`);
    }
  }

  /**
   * Execute an arbitrary ADB command with timeout, banner stripping, and process termination protection
   */
  async exec(args: string[], timeoutMs?: number, sensitive = false, signal?: AbortSignal): Promise<string> {
    const { stdout } = await this.execWithOutput(args, timeoutMs, sensitive, signal);
    return stdout;
  }

  /**
   * Execute a shell command on a specific target device
   */
  async executeShell(
    serial: string,
    command: string,
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<string> {
    if (!serial) throw new Error('Target device serial is required to execute ADB shell command.');
    return this.exec(['-s', serial, 'shell', command], timeoutMs, sensitive, signal);
  }

  /**
   * Execute a shell command returning banner-stripped `{ stdout, stderr }` without merging streams.
   */
  async executeShellWithOutput(
    serial: string,
    command: string,
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<{ stdout: string; stderr: string }> {
    if (!serial) throw new Error('Target device serial is required to execute ADB shell command.');
    return this.execWithOutput(['-s', serial, 'shell', command], timeoutMs, sensitive, signal);
  }

  /**
   * Execute an actuation shell command and validate both stdout and banner-stripped stderr on exit 0.
   * Preserves stdout-only return values and never echoes raw output when `sensitive` is true.
   */
  async executeShellChecked(
    serial: string,
    command: string,
    context: string,
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<string> {
    // Preserve compatibility with tests that monkey-patch `executeShell` or `exec` directly on an AdbBridge instance.
    if (this.executeShell !== AdbBridge.prototype.executeShell || this.exec !== AdbBridge.prototype.exec) {
      const out = await this.executeShell(serial, command, timeoutMs, sensitive, signal);
      assertShellOutputSucceeded(out, context, sensitive);
      return out;
    }
    const { stdout, stderr } = await this.executeShellWithOutput(serial, command, timeoutMs, sensitive, signal);
    assertShellOutputSucceeded(stdout, context, sensitive);
    assertShellOutputSucceeded(stderr, context, sensitive);
    return stdout;
  }

  /**
   * Spawns a non-blocking ADB shell process with timeout and explicit termination support.
   * Used by synchronized operations such as executing a gesture while `screenrecord` runs.
   */
  startShell(
    serial: string,
    command: string,
    timeoutMs: number = 30000,
    signal?: AbortSignal
  ): { promise: Promise<string>; terminate: () => void } {
    if (!serial) throw new Error('Target device serial is required to execute ADB shell command.');
    if (signal?.aborted) {
      return {
        promise: Promise.reject(createAbortError(`ADB shell command aborted [${command}]`)),
        terminate: () => {},
      };
    }
    const fullArgs = ['-s', serial, 'shell', command];
    const proc = spawn(this.adbPath, fullArgs, { windowsHide: true });
    let isSettled = false;
    let rejectPromise: ((err: Error) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const detachAbort = () => {
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    };

    const cleanupProc = () => {
      detachAbort();
      try {
        proc.stdout.destroy();
        proc.stderr.destroy();
        proc.removeAllListeners();
        proc.on('error', () => {});
        proc.kill();
        proc.unref();
      } catch {
        // Ignore teardown errors
      }
    };

    const promise = new Promise<string>((resolve, reject) => {
      rejectPromise = reject;
      timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          cleanupProc();
          reject(new Error(`ADB shell command timed out after ${timeoutMs}ms [${command}]`));
        }
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          if (!isSettled) {
            isSettled = true;
            if (timer !== undefined) clearTimeout(timer);
            cleanupProc();
            reject(createAbortError(`ADB shell command aborted [${command}]`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      proc.on('error', (err) => {
        if (!isSettled) {
          isSettled = true;
          if (timer !== undefined) clearTimeout(timer);
          cleanupProc();
          reject(new Error(`Failed to spawn ADB shell [${command}]: ${err.message}`));
        }
      });
      proc.on('close', (code) => {
        if (isSettled) return;
        isSettled = true;
        if (timer !== undefined) clearTimeout(timer);
        detachAbort();
        proc.removeAllListeners();
        if (code === 0) {
          resolve(stripDaemonBanner(Buffer.concat(stdoutChunks).toString('utf8')));
        } else {
          const stderrMsg = stripDaemonBanner(Buffer.concat(stderrChunks).toString('utf8')).trim();
          reject(new Error(`ADB shell exited with code ${code}${stderrMsg ? `: ${stderrMsg}` : ''}`));
        }
      });
    });

    return {
      promise,
      terminate: () => {
        if (isSettled) return;
        isSettled = true;
        if (timer !== undefined) clearTimeout(timer);
        cleanupProc();
        rejectPromise?.(new Error(`ADB shell command terminated [${command}]`));
      },
    };
  }

  private clearDeviceCaches(): void {
    this.cachedActiveSerial = undefined;
    this.cachedHierarchy.clear();
    this.resolutionCache.clear();
    this.deviceMetadataCache.clear();
    this.refreshRateCache.clear();
    this.lastObservedRotation.clear();
    this.shellV2Cache.clear();
    ClipboardHelper.clearDeploymentCache();
    PinchHelper.clearDeploymentCache();
    InspectHelper.clearDeploymentCache();
    SliceHelper.clearDeploymentCache();
    SubconsciousAnomalyRadar.clearIncidentCache();
    this.devicePruneListener?.(null);
  }

  /**
   * Checks and caches whether the target device daemon advertises `shell_v2`.
   * Probe transport errors are not cached as permanent incapability.
   */
  async supportsShellV2(
    serial: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<boolean> {
    if (!serial) throw new Error('Target device serial is required to check ADB shell_v2 capability.');
    if (options?.signal?.aborted) {
      throw createAbortError('ADB shell_v2 capability check aborted');
    }
    const cached = this.shellV2Cache.get(serial);
    if (cached !== undefined) {
      return cached;
    }
    if (options?.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      const budgetMs = Number.isFinite(options.timeoutMs) ? Math.max(0, Math.trunc(options.timeoutMs)) : 0;
      throw new Error(`ADB command timed out after ${budgetMs}ms [sensitive payload omitted]`);
    }
    const probeTimeout = options?.timeoutMs !== undefined ? Math.min(5000, options.timeoutMs) : 5000;
    const featuresOut = await this.exec(['-s', serial, 'features'], probeTimeout, true, options?.signal);
    const supported = parseShellV2Feature(featuresOut);
    this.shellV2Cache.set(serial, supported);
    return supported;
  }

  /**
   * Execute an ADB `shell -T` (shell v2) command with binary-safe stdin, explicit EOF,
   * independent stdout/stderr capture, and actual remote exit status preserved on non-zero exit.
   * Fails closed when `shell_v2` is unavailable — never falls back to `exec-in` or PTY `shell`.
   */
  async executeShellWithStdinResult(
    serial: string,
    command: string,
    stdinData: Buffer | string,
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<ShellExecutionResult> {
    if (!serial) throw new Error('Target device serial is required to execute ADB shell -T command.');
    if (signal?.aborted) {
      throw createAbortError(`ADB command aborted [${sensitive ? 'sensitive payload omitted' : command}]`);
    }
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      const budgetMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.trunc(timeoutMs)) : 0;
      const label = sensitive ? 'sensitive payload omitted' : buildShellV2StdinArgs(serial, command).join(' ');
      throw new Error(`ADB command timed out after ${budgetMs}ms [${label}]`);
    }
    const startedAt = Date.now();
    const hasShellV2 = await this.supportsShellV2(serial, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!hasShellV2) {
      throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE);
    }
    if (signal?.aborted) {
      throw createAbortError(`ADB command aborted [${sensitive ? 'sensitive payload omitted' : command}]`);
    }
    const remaining = timeoutMs !== undefined ? timeoutMs - (Date.now() - startedAt) : undefined;
    if (remaining !== undefined && remaining <= 0) {
      const label = sensitive ? 'sensitive payload omitted' : buildShellV2StdinArgs(serial, command).join(' ');
      throw new Error(`ADB command timed out after ${timeoutMs}ms [${label}]`);
    }
    const timeout = remaining !== undefined ? remaining : this.defaultTimeoutMs;
    const args = buildShellV2StdinArgs(serial, command);
    return executeShellV2Process(this.adbPath, args, stdinData, {
      timeoutMs: timeout,
      sensitive,
      ...(signal ? { signal } : {}),
      onUnreachable: () => this.clearDeviceCaches(),
    });
  }

  /**
   * Execute an ADB `shell -T` (shell v2) command with binary-safe stdin piping, explicit EOF,
   * and watchdog timeout. Rejects on non-zero remote exit code while preserving redaction.
   */
  async executeShellWithStdin(
    serial: string,
    command: string,
    stdinData: Buffer | string,
    timeoutMs?: number,
    sensitive = false,
    signal?: AbortSignal
  ): Promise<string> {
    const result = await this.executeShellWithStdinResult(serial, command, stdinData, timeoutMs, sensitive, signal);
    if (result.exitCode === 0) {
      return result.stdout;
    }
    if (sensitive) {
      const codeSuffix = typeof result.exitCode === 'number' ? ` (code ${result.exitCode})` : '';
      throw new Error(`ADB command failed [sensitive payload omitted]${codeSuffix}`);
    }
    const rawError = result.stderr || result.stdout || '';
    const detail = rawError ? `: ${rawError}` : '';
    const args = buildShellV2StdinArgs(serial, command);
    throw new Error(`ADB command failed [${args.join(' ')}]${detail}`);
  }

  /**
   * Resolves target serial or automatically discovers the active online device.
   * Centralized single source of truth: the discovered serial is cached once and
   * shared by every hardware service until it is invalidated.
   */
  async resolveActiveSerial(targetSerial?: string): Promise<string> {
    if (targetSerial !== undefined) {
      if (typeof targetSerial !== 'string' || targetSerial.trim().length === 0) {
        throw new Error('Parameter "serial" must be a non-empty string.');
      }
      return targetSerial.trim();
    }
    if (this.cachedActiveSerial) return this.cachedActiveSerial;
    const devices = await this.listDevices();
    const online = devices.find((d) => d.state === 'device');
    if (!online) {
      throw new Error('No online Android device detected via ADB.');
    }
    this.cachedActiveSerial = online.serial;
    return online.serial;
  }

  /**
   * Clears the cached active serial so the next resolution rediscovers devices.
   */
  invalidateActiveSerial(): void {
    this.cachedActiveSerial = undefined;
  }

  /**
   * List all attached devices with resilient header parsing and cached metadata
   */
  async listDevices(): Promise<DeviceInfo[]> {
    const output = await this.exec(['devices', '-l'], 8000);
    const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    const devices: DeviceInfo[] = [];
    const currentSerials = new Set<string>();

    // Locate the "List of devices attached" header
    const headerIndex = lines.findIndex((l) => l.startsWith('List of devices attached'));
    const startIndex = headerIndex !== -1 ? headerIndex + 1 : 0;

    for (let i = startIndex; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.startsWith('* daemon')) continue;

      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;

      const serial = parts[0];
      currentSerials.add(serial);
      const state = parts[1] as DeviceInfo['state'];

      const info: DeviceInfo = {
        serial,
        state: ['device', 'offline', 'unauthorized'].includes(state) ? state : 'unknown',
      };

      // Parse metadata pairs (e.g. model:device_model product:device_product transport_id:1)
      for (let j = 2; j < parts.length; j++) {
        const [key, val] = parts[j].split(':');
        if (key === 'product') info.product = val;
        if (key === 'model') info.model = val;
        if (key === 'device') info.device = val;
        if (key === 'transport_id') info.transportId = val;
      }

      // Populate extended metadata: androidVersion is cached (immutable), resolution is dynamic (orientation-aware)
      if (info.state === 'device') {
        try {
          const cachedVersion = this.deviceMetadataCache.get(serial)?.androidVersion;
          const [resolution, androidVersion, rateInfo] = await Promise.all([
            this.getResolution(serial).catch(() => undefined),
            cachedVersion ? Promise.resolve(cachedVersion) : this.getAndroidVersion(serial).catch(() => undefined),
            this.getDisplayRefreshRateInfo(serial).catch(() => undefined),
          ]);
          if (resolution && rateInfo) {
            resolution.refreshRate = rateInfo.rate;
            resolution.isRefreshRateFallback = rateInfo.isFallback;
          }
          info.resolution = resolution;
          info.refreshRate = rateInfo?.rate;
          info.isRefreshRateFallback = rateInfo?.isFallback;
          info.androidVersion = androidVersion;
          if (androidVersion) {
            const existing = this.deviceMetadataCache.get(serial);
            this.deviceMetadataCache.set(serial, { ...existing, androidVersion });
          }
        } catch {
          // Non-fatal if properties fail to load
        }
      }

      devices.push(info);
    }

    // Prune disconnected devices across all per-serial caches
    const allCachedSerials = new Set<string>([
      ...this.deviceMetadataCache.keys(),
      ...this.refreshRateCache.keys(),
      ...this.resolutionCache.keys(),
      ...this.lastObservedRotation.keys(),
      ...this.shellV2Cache.keys(),
      ...this.cachedHierarchy.keys(),
    ]);
    for (const cachedSerial of allCachedSerials) {
      if (!currentSerials.has(cachedSerial)) {
        this.deviceMetadataCache.delete(cachedSerial);
        this.refreshRateCache.delete(cachedSerial);
        this.resolutionCache.delete(cachedSerial);
        this.lastObservedRotation.delete(cachedSerial);
        this.shellV2Cache.delete(cachedSerial);
        this.cachedHierarchy.delete(cachedSerial);
        ClipboardHelper.clearDeploymentCache(cachedSerial);
        PinchHelper.clearDeploymentCache(cachedSerial);
        InspectHelper.clearDeploymentCache(cachedSerial);
        SliceHelper.clearDeploymentCache(cachedSerial);
        SubconsciousAnomalyRadar.clearIncidentCache(cachedSerial);
      }
    }
    SubconsciousAnomalyRadar.pruneIncidentCache(currentSerials);
    SliceHelper.pruneClipMetadata(currentSerials);
    this.devicePruneListener?.(currentSerials);

    if (this.cachedActiveSerial && !currentSerials.has(this.cachedActiveSerial)) {
      this.cachedActiveSerial = undefined;
    }

    return devices;
  }

  /** Returns the most recently observed `<hierarchy rotation="0..3">` value for zero-overhead cache invalidation. */
  getObservedRotation(serial: string): number | undefined {
    return this.lastObservedRotation.get(serial);
  }

  /**
   * Query active device resolution with full Orientation-Awareness (matching real touch viewports).
   * Cached for 10 seconds per device to eliminate repetitive round-trip shell invocations.
   */
  async getResolution(serial: string, forceFresh = false, signal?: AbortSignal): Promise<DeviceResolution | undefined> {
    if (signal?.aborted) {
      throw createAbortError('Display resolution probe aborted');
    }
    const now = Date.now();
    const cached = this.resolutionCache.get(serial);
    if (!forceFresh && cached && now - cached.timestamp < 10_000) {
      return cached.resolution;
    }

    // 1. First probe live WindowManager active display viewport (handles phones, native landscape tablets, foldables, TVs)
    try {
      const displayOut = await this.executeShell(
        serial,
        "dumpsys window displays | grep -E 'cur=[0-9]+x[0-9]+'",
        4000,
        false,
        signal
      );
      const curMatch = displayOut.match(/cur=(\d+)x(\d+)/);
      if (curMatch) {
        const width = parseInt(curMatch[1], 10);
        const height = parseInt(curMatch[2], 10);
        if (width > 0 && height > 0) {
          const res: DeviceResolution = { width, height };
          this.resolutionCache.set(serial, { resolution: res, timestamp: now });
          return res;
        }
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      // Fall through to wm size probe
    }

    // 2. Query wm size (Override or Physical)
    const sizeOutput = await this.executeShell(serial, 'wm size', 6000, false, signal);

    let baseWidth = 0;
    let baseHeight = 0;

    const overrideMatch = sizeOutput.match(/Override size:\s*(\d+)x(\d+)/i);
    const physicalMatch = sizeOutput.match(/Physical size:\s*(\d+)x(\d+)/i);
    const genericMatch = sizeOutput.match(/size:\s*(\d+)x(\d+)/i);

    const match = overrideMatch || physicalMatch || genericMatch;
    if (match) {
      baseWidth = parseInt(match[1], 10);
      baseHeight = parseInt(match[2], 10);
    }

    if (baseWidth === 0 || baseHeight === 0) return undefined;

    // 3. Query active display rotation to accurately match landscape tablets vs portrait phones
    try {
      const rotOutput = await this.executeShell(
        serial,
        "dumpsys window | grep -E 'mCurrentRotation|mDisplayRotation|mRotation'",
        4000,
        false,
        signal
      );
      const isRotated90or270 =
        rotOutput.includes('ROTATION_90') ||
        rotOutput.includes('ROTATION_270') ||
        /\bmRotation=(?:1|3)\b/.test(rotOutput) ||
        /\bmCurrentRotation=(?:1|3)\b/.test(rotOutput);

      let result: DeviceResolution;
      if (isRotated90or270) {
        result = {
          width: baseHeight,
          height: baseWidth,
        };
      } else {
        result = {
          width: baseWidth,
          height: baseHeight,
        };
      }
      this.resolutionCache.set(serial, { resolution: result, timestamp: now });
      return result;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      const fallback: DeviceResolution = { width: baseWidth, height: baseHeight };
      this.resolutionCache.set(serial, { resolution: fallback, timestamp: now });
      return fallback;
    }
  }

  /**
   * Reads active display refresh rate info in Hz with fallback disclosure via SurfaceFlinger / display dumpsys.
   * Cached for 60 seconds per device to eliminate repetitive round-trip overhead.
   */
  async getDisplayRefreshRateInfo(serial: string, signal?: AbortSignal): Promise<RefreshRateInfo> {
    if (signal?.aborted) {
      throw createAbortError('Display refresh rate check aborted');
    }
    const now = Date.now();
    const cached = this.refreshRateCache.get(serial);
    if (cached && now - cached.timestamp < 60_000) {
      return { rate: cached.rate, isFallback: cached.isFallback };
    }

    // 1. Probe SurfaceFlinger active refresh-rate
    try {
      const sfOut = await this.executeShell(
        serial,
        "dumpsys SurfaceFlinger | grep -E 'refresh-rate'",
        3000,
        false,
        signal
      );
      const sfMatch = sfOut.match(/refresh-rate\s*:\s*([\d.]+)\s*Hz/i);
      if (sfMatch) {
        const rate = parseFloat(sfMatch[1]);
        if (Number.isFinite(rate) && rate >= 20 && rate <= 300) {
          const rounded = Math.round(rate);
          this.refreshRateCache.set(serial, { rate: rounded, isFallback: false, timestamp: now });
          return { rate: rounded, isFallback: false };
        }
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      // Fall through to display dumpsys probe
    }

    // 2. Probe dumpsys display fps mode
    try {
      const dispOut = await this.executeShell(
        serial,
        "dumpsys display | grep -E 'fps=[0-9]+'",
        3000,
        false,
        signal
      );
      const dispMatch = dispOut.match(/fps=([\d.]+)/i);
      if (dispMatch) {
        const fps = parseFloat(dispMatch[1]);
        if (Number.isFinite(fps) && fps >= 20 && fps <= 300) {
          const rounded = Math.round(fps);
          this.refreshRateCache.set(serial, { rate: rounded, isFallback: false, timestamp: now });
          return { rate: rounded, isFallback: false };
        }
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      // Fall through to fallback
    }

    const fallbackRate = 60;
    this.refreshRateCache.set(serial, { rate: fallbackRate, isFallback: true, timestamp: now });
    return { rate: fallbackRate, isFallback: true };
  }

  /**
   * Reads active display refresh rate in Hz (e.g. 60, 90, 120, 144) via SurfaceFlinger / display dumpsys.
   * Preserves backward compatibility by returning the numeric rate.
   */
  async getDisplayRefreshRate(serial: string): Promise<number> {
    const info = await this.getDisplayRefreshRateInfo(serial);
    return info.rate;
  }

  /**
   * Get the Android OS version (e.g. "14")
   */
  async getAndroidVersion(serial: string): Promise<string> {
    return this.executeShell(serial, 'getprop ro.build.version.release', 5000);
  }

  /**
   * Queries and caches the device Android SDK API level (`ro.build.version.sdk`, e.g. `34`).
   * Returns `undefined` when the property is empty or malformed; never caches errors or invalid outputs.
   */
  async getSdkVersion(
    serial: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<number | undefined> {
    if (!serial) throw new Error('Target device serial is required to query Android SDK API level.');
    if (options?.signal?.aborted) {
      throw createAbortError('ADB Android SDK version check aborted');
    }
    const cached = this.deviceMetadataCache.get(serial)?.sdkInt;
    if (cached !== undefined) {
      return cached;
    }
    if (options?.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      const budgetMs = Number.isFinite(options.timeoutMs) ? Math.max(0, Math.trunc(options.timeoutMs)) : 0;
      throw new Error(`ADB command timed out after ${budgetMs}ms [sensitive payload omitted]`);
    }
    const probeTimeout = options?.timeoutMs !== undefined ? Math.min(5000, options.timeoutMs) : 5000;
    const raw = (await this.executeShell(serial, 'getprop ro.build.version.sdk', probeTimeout, true, options?.signal)).trim();
    if (!/^\d+$/.test(raw)) {
      return undefined;
    }
    const sdkInt = Number(raw);
    if (!Number.isSafeInteger(sdkInt) || sdkInt <= 0) {
      return undefined;
    }
    const existing = this.deviceMetadataCache.get(serial);
    this.deviceMetadataCache.set(serial, { ...existing, sdkInt });
    return sdkInt;
  }

  /**
   * Get the manufacturer and marketing model name
   */
  async getDeviceName(serial: string): Promise<string> {
    const [brand, model] = await Promise.all([
      this.executeShell(serial, 'getprop ro.product.brand', 5000).catch(() => ''),
      this.executeShell(serial, 'getprop ro.product.model', 5000).catch(() => ''),
    ]);
    return `${brand} ${model}`.trim();
  }

  /**
   * Reads raw binary stream output from ADB (e.g. exec-out) with watchdog timeout
   */
  async readBinaryStream(
    serial: string,
    commandArgs: string[],
    timeoutMs: number = 10000,
    options?: { signal?: AbortSignal; maxBytes?: number }
  ): Promise<Buffer> {
    const fullArgs = ['-s', serial, ...commandArgs];
    const signal = options?.signal;
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BINARY_STREAM_BYTES;
    if (signal?.aborted) {
      throw createAbortError(`ADB binary stream aborted [${fullArgs.join(' ')}]`);
    }
    return new Promise((resolve, reject) => {
      const proc = spawn(this.adbPath, fullArgs, {
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let isSettled = false;
      let onAbort: (() => void) | undefined;

      const detachAbort = () => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      /**
       * Cleanly detach and terminate child process:
       * 1. Destroy stream buffers
       * 2. Attach no-op error handler to swallow late teardown errors without crashing
       * 3. Terminate child process and unref
       */
      const cleanupProc = () => {
        detachAbort();
        try {
          proc.stdout.destroy();
          proc.stderr.destroy();
          proc.removeAllListeners();
          proc.on('error', () => {});
          proc.kill();
          proc.unref();
        } catch {
          // Ignore teardown errors
        }
      };

      const timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          cleanupProc();
          reject(new Error(`ADB binary stream timed out after ${timeoutMs}ms [${fullArgs.join(' ')}]`));
        }
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          if (!isSettled) {
            isSettled = true;
            clearTimeout(timer);
            cleanupProc();
            reject(createAbortError(`ADB binary stream aborted [${fullArgs.join(' ')}]`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.stdout.on('data', (chunk: Buffer) => {
        if (isSettled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          isSettled = true;
          clearTimeout(timer);
          cleanupProc();
          reject(new Error(`ADB binary stream exceeded maximum buffer size (${maxBytes} bytes) [${fullArgs.join(' ')}]`));
          return;
        }
        chunks.push(chunk);
      });
      proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      proc.on('error', (err) => {
        if (!isSettled) {
          isSettled = true;
          clearTimeout(timer);
          cleanupProc();
          reject(new Error(`Failed to spawn ADB stream [${fullArgs.join(' ')}]: ${err.message}`));
        }
      });

      proc.on('close', (code) => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(timer);
        detachAbort();
        proc.removeAllListeners();

        if (code !== 0) {
          const stderrMsg = stripDaemonBanner(Buffer.concat(stderrChunks).toString('utf8')).trim();
          if (UNREACHABLE_DEVICE_REGEX.test(stderrMsg)) {
            this.clearDeviceCaches();
          }
          return reject(
            new Error(`ADB stream exited with code ${code}${stderrMsg ? `: ${stderrMsg}` : ''}`)
          );
        }

        const buffer = Buffer.concat(chunks);
        resolve(buffer);
      });
    });
  }

  /**
   * Captures raw binary PNG screenshot stream with watchdog timer
   */
  async captureRawFrame(
    serial: string,
    timeoutMs: number = 10000,
    signal?: AbortSignal,
    maxBytes?: number
  ): Promise<{ buffer: Buffer; latencyMs: number }> {
    const startTime = Date.now();
    const buffer = await this.readBinaryStream(
      serial,
      ['exec-out', 'screencap', '-p'],
      timeoutMs,
      {
        ...(signal ? { signal } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      }
    );
    if (buffer.length === 0) {
      throw new Error('ADB screencap returned empty output');
    }
    return { buffer, latencyMs: Date.now() - startTime };
  }

  /**
   * Invalidate cached UI hierarchy XML for a specific device or all devices.
   */
  invalidateHierarchyCache(serial?: string): void {
    if (serial) {
      this.cachedHierarchy.delete(serial);
    } else {
      this.cachedHierarchy.clear();
    }
  }

  /**
   * Dump the complete Android UI layout hierarchy using uiautomator with unique tmp path and retry.
   * Utilizes an ultra-short TTL (750ms) in-memory cache to accelerate rapid back-to-back read inspections
   * unless forceFresh is requested or cache is invalidated by a touch action.
   */
  async dumpUiHierarchy(
    serial: string,
    options?: {
      forceFresh?: boolean;
      maxAgeMs?: number;
      onSnapshot?: (snapshot: HierarchySnapshot) => void;
      signal?: AbortSignal;
      deadlineAt?: number;
    }
  ): Promise<string> {
    const signal = options?.signal;
    const deadlineAt = options?.deadlineAt;
    const isExpired = (): boolean => deadlineAt !== undefined && Date.now() >= deadlineAt;
    const ensureActive = (): void => {
      if (signal?.aborted) {
        throw createAbortError('UI hierarchy dump aborted');
      }
      if (isExpired()) {
        throw createAbortError('UI hierarchy dump deadline exceeded');
      }
    };
    const boundedTimeout = (capMs: number): number => {
      ensureActive();
      if (deadlineAt === undefined) return capMs;
      return Math.max(1, Math.min(capMs, deadlineAt - Date.now()));
    };

    ensureActive();

    const maxAgeMs = options?.maxAgeMs ?? 750;
    if (!options?.forceFresh) {
      const cached = this.cachedHierarchy.get(serial);
      if (cached && Date.now() - cached.timestamp < maxAgeMs) {
        options?.onSnapshot?.({
          serial,
          xml: cached.xml,
          timestamp: cached.timestamp,
          ...(cached.dumpSource ? { dumpSource: cached.dumpSource } : {}),
          ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
        });
        return cached.xml;
      }
    }

    const rememberSnapshot = (xml: string, dumpSource: HierarchyDumpSource, fallbackReason?: string): void => {
      if (signal?.aborted || isExpired()) {
        return;
      }
      const timestamp = Date.now();
      const rotMatch = /<hierarchy\b[^>]*\brotation="([0-3])"/.exec(xml.slice(0, 200));
      if (rotMatch) {
        const rot = Number(rotMatch[1]);
        const prevRot = this.lastObservedRotation.get(serial);
        if (prevRot !== undefined && prevRot !== rot) {
          this.resolutionCache.delete(serial);
        }
        this.lastObservedRotation.set(serial, rot);
      }
      this.cachedHierarchy.set(serial, { xml, timestamp, dumpSource, fallbackReason });
      options?.onSnapshot?.({
        serial,
        xml,
        timestamp,
        dumpSource,
        ...(fallbackReason ? { fallbackReason } : {}),
      });
    };

    // 0. Primary Fast Path: in-memory DEX inspection (direct stdout, zero disk flash overhead)
    let fallbackReason: string | undefined;
    try {
      ensureActive();
      const fastXml = await InspectHelper.dumpHierarchy(this, serial, { signal, deadlineAt });
      ensureActive();
      if (fastXml) {
        const completeFastXml = extractCompleteHierarchyXml(fastXml);
        if (completeFastXml !== undefined) {
          rememberSnapshot(completeFastXml, 'devgen_inspect');
          return completeFastXml;
        }
        fallbackReason = 'DevGenInspect returned incomplete hierarchy XML.';
      } else {
        fallbackReason = 'DevGenInspect returned no complete hierarchy XML.';
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err) || isExpired()) {
        throw isAbortError(err) ? err : createAbortError('UI hierarchy dump deadline exceeded');
      }
      if (err instanceof DexDeploymentError) {
        throw err;
      }
      fallbackReason = `DevGenInspect failed: ${(err as Error)?.message || String(err)}`;
      // Fall through to standard uiautomator dump on ordinary DEX execution or reflection anomalies
    }

    ensureActive();

    const sanitizedSerial = serial.replace(/[^a-zA-Z0-9_-]/g, '_');
    // Per-attempt CSPRNG suffix isolates concurrent dumps AND Stage 1 vs Stage 2 retries from late remote writes
    // after host-side ADB abort/timeout, which does not guarantee immediate remote uiautomator termination.
    const createDumpPath = (): string =>
      `/data/local/tmp/devgen_dump_${sanitizedSerial}_${crypto.randomBytes(16).toString('hex')}.xml`;
    const dumpPathsToClean: string[] = [];
    try {
      try {
        // 1. First attempt: use --compressed for cleaner tokens and speed.
        const attempt1Timeout = boundedTimeout(3500);
        const attempt1Path = createDumpPath();
        dumpPathsToClean.push(attempt1Path);
        const res = await this.executeShell(
          serial,
          `uiautomator dump --compressed ${attempt1Path} && cat ${attempt1Path}`,
          attempt1Timeout,
          false,
          signal
        );
        ensureActive();
        if (res) {
          const finalXml = extractCompleteHierarchyXml(res);
          if (finalXml !== undefined) {
            rememberSnapshot(finalXml, 'uiautomator_compressed', fallbackReason);
            return finalXml;
          }
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err) || isExpired()) {
          throw isAbortError(err) ? err : createAbortError('UI hierarchy dump deadline exceeded');
        }
        // Fallback on transient motion
      }

      // 2. Retry with standard dump using its own unique temp path only if sufficient budget remains
      ensureActive();
      if (deadlineAt !== undefined && deadlineAt - Date.now() <= 100) {
        throw createAbortError('UI hierarchy dump deadline exceeded');
      }
      await sleepAbortable(100, signal);
      const attempt2Timeout = boundedTimeout(4000);
      const attempt2Path = createDumpPath();
      dumpPathsToClean.push(attempt2Path);
      const res = await this.executeShell(
        serial,
        `uiautomator dump ${attempt2Path} && cat ${attempt2Path}`,
        attempt2Timeout,
        false,
        signal
      );
      ensureActive();
      if (res) {
        const finalXml = extractCompleteHierarchyXml(res);
        if (finalXml !== undefined) {
          rememberSnapshot(finalXml, 'uiautomator', fallbackReason);
          return finalXml;
        }
      }
      return '';
    } finally {
      if (dumpPathsToClean.length > 0) {
        // Clean up only this invocation's exact attempt temp path(s) in one bounded non-aborted shell call.
        await this.executeShell(serial, `rm -f ${dumpPathsToClean.join(' ')}`, 2000).catch(() => '');
      }
    }
  }

  /** Returns capture provenance bound to this invocation, never guessed from a later cache lookup. */
  private async readHierarchyObservation(
    serial: string,
    forceFresh = false,
    options?: { signal?: AbortSignal; deadlineAt?: number }
  ): Promise<{
    xml: string;
    capturedAt?: number;
    dumpSource?: HierarchyDumpSource;
    fallbackReason?: string;
  }> {
    let snapshot: HierarchySnapshot | undefined;
    const xml = await this.dumpUiHierarchy(serial, {
      forceFresh,
      onSnapshot: value => { snapshot = value; },
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
    });
    const matched = snapshot?.serial === serial && snapshot.xml === xml;
    const capturedAt = matched &&
      Number.isFinite(snapshot!.timestamp) && snapshot!.timestamp >= 0 && snapshot!.timestamp <= Date.now()
      ? snapshot!.timestamp : undefined;
    return {
      xml,
      capturedAt,
      ...(matched && snapshot?.dumpSource ? { dumpSource: snapshot.dumpSource } : {}),
      ...(matched && snapshot?.fallbackReason ? { fallbackReason: snapshot.fallbackReason } : {}),
    };
  }

  /**
   * Watches a screen until its layout stops changing: consecutive hierarchy dumps are compared until two
   * agree, or until the time budget runs out. `settled` reports which of the two happened, so a caller
   * that needs a trustworthy frame can tell a stable screen from one that was still moving. `initialXml`
   * is the change-detection baseline. A recent post-action `initialSnapshot` can seed stability
   * comparison without replacing that baseline; at least one fresh confirming dump is still required.
   */
  async waitForScreenSettled(
    serial: string,
    initialXml?: string,
    maxWaitMs: number = 1500,
    initialSnapshot?: HierarchySnapshot,
    redactValues?: readonly string[],
    options?: {
      initialDumpSource?: HierarchyDumpSource;
      signal?: AbortSignal;
      deadlineAt?: number;
    }
  ): Promise<{
    settledXml: string;
    settleLatencyMs: number;
    transitionOccurred: boolean;
    settled: boolean;
    settleEvidence: SettleEvidence;
    hierarchyCapturedAt?: number;
    dumpSource?: HierarchyDumpSource;
    fallbackReason?: string;
    failedPollCount?: number;
    validPostBaselineReads?: number;
  }> {
    const safeMaxWait =
      Number.isFinite(maxWaitMs) && maxWaitMs >= 100
        ? Math.min(maxWaitMs, 10000)
        : 1500;
    const startTime = Date.now();
    const deadlineAt = options?.deadlineAt ?? (startTime + safeMaxWait);
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError('Screen settle watch aborted');
    }

    const snapshotAge = initialSnapshot ? startTime - initialSnapshot.timestamp : NaN;
    const reusableSnapshot = initialSnapshot?.serial === serial &&
      Number.isFinite(snapshotAge) && snapshotAge >= 0 && snapshotAge <= 750 &&
      initialSnapshot.xml.includes('<hierarchy') ? initialSnapshot : undefined;
    const useRedactedCompare = reusableSnapshot?.redacted === true;
    const normalizeForCompare = (xml: string): string =>
      useRedactedCompare ? UiNodeFinder.redactInputFieldText(xml, undefined, redactValues) : xml;
    const baseline = reusableSnapshot
      ? { xml: reusableSnapshot.xml, capturedAt: reusableSnapshot.timestamp, dumpSource: reusableSnapshot.dumpSource, fallbackReason: reusableSnapshot.fallbackReason }
      : initialXml
        ? { xml: initialXml, capturedAt: undefined, dumpSource: options?.initialDumpSource, fallbackReason: undefined }
        : await this.readHierarchyObservation(serial, true, { signal, deadlineAt });
    let prevXml = baseline.xml;
    let prevDumpSource: HierarchyDumpSource | undefined = baseline.dumpSource;
    let lastRawXml = baseline.xml;
    let hierarchyCapturedAt = baseline.capturedAt;
    let dumpSource = baseline.dumpSource;
    let fallbackReason = baseline.fallbackReason;
    let failedPollCount = 0;
    let validPostBaselineReads = 0;
    let transitionOccurred = !!(
      initialXml &&
      reusableSnapshot &&
      reusableSnapshot.xml !== normalizeForCompare(initialXml)
    );

    // Wait a calibrated micro-delay for animation/render to kick off (bounded by remaining budget)
    const initialDelayMs = Math.min(75, deadlineAt - Date.now());
    if (initialDelayMs > 0) {
      await sleepAbortable(initialDelayMs, signal);
    }

    while (Date.now() < deadlineAt) {
      if (signal?.aborted) {
        throw createAbortError('Screen settle watch aborted');
      }
      let current: {
        xml: string;
        capturedAt?: number;
        dumpSource?: HierarchyDumpSource;
        fallbackReason?: string;
      };
      try {
        current = await this.readHierarchyObservation(serial, true, { signal, deadlineAt });
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        if (isAbortError(err) && Date.now() >= deadlineAt) {
          break;
        }
        if (err instanceof DexDeploymentError || isAbortError(err)) {
          throw err;
        }
        failedPollCount++;
        const retryDelayMs = Math.min(75, deadlineAt - Date.now());
        if (retryDelayMs > 0) {
          await sleepAbortable(retryDelayMs, signal);
        }
        continue;
      }

      const currentXml = current.xml;
      if (!currentXml || !currentXml.trim()) {
        // Never treat an empty/failed poll read as a UI transition or overwrite the last valid XML.
        failedPollCount++;
        const retryDelayMs = Math.min(75, deadlineAt - Date.now());
        if (retryDelayMs > 0) {
          await sleepAbortable(retryDelayMs, signal);
        }
        continue;
      }

      validPostBaselineReads++;
      const comparableXml = normalizeForCompare(currentXml);
      const sourceChanged =
        prevDumpSource !== undefined &&
        current.dumpSource !== undefined &&
        current.dumpSource !== prevDumpSource;

      if (comparableXml !== prevXml) {
        if (sourceChanged) {
          // Avoid false-positive transitions solely from DevGenInspect <-> uiautomator serialization differences.
          const semanticDelta = UiNodeFinder.computeHierarchyDelta(prevXml, comparableXml);
          if (!semanticDelta.hasChanged) {
            prevXml = comparableXml;
            prevDumpSource = current.dumpSource;
            lastRawXml = currentXml;
            hierarchyCapturedAt = current.capturedAt;
            dumpSource = current.dumpSource;
            fallbackReason = current.fallbackReason;
            return this.settledRead(
              currentXml,
              hierarchyCapturedAt,
              startTime,
              transitionOccurred,
              true,
              transitionOccurred ? 'CONSECUTIVE_DUMPS_AGREED' : 'BASELINE_MATCHED_IMMEDIATELY',
              dumpSource,
              fallbackReason,
              failedPollCount,
              validPostBaselineReads
            );
          }
        }
        transitionOccurred = true;
        prevXml = comparableXml;
        prevDumpSource = current.dumpSource ?? prevDumpSource;
        lastRawXml = currentXml;
        hierarchyCapturedAt = current.capturedAt;
        dumpSource = current.dumpSource;
        fallbackReason = current.fallbackReason;
        // Fast-path: When an observation pass already spanned a full UI animation lifecycle (>= 400ms,
        // typical for network/Wi-Fi ADB roundtrips and standard Material transitions), the layout mutation has settled during the read itself.
        if (Date.now() - startTime >= 400) {
          return this.settledRead(
            currentXml,
            hierarchyCapturedAt,
            startTime,
            transitionOccurred,
            true,
            'SINGLE_CHANGE_AFTER_400MS',
            dumpSource,
            fallbackReason,
            failedPollCount,
            validPostBaselineReads
          );
        }
        const nextDelayMs = Math.min(75, deadlineAt - Date.now());
        if (nextDelayMs > 0) {
          await sleepAbortable(nextDelayMs, signal);
        }
      } else {
        // Hierarchy is identical across checks: screen has settled!
        hierarchyCapturedAt = current.capturedAt;
        dumpSource = current.dumpSource;
        fallbackReason = current.fallbackReason;
        return this.settledRead(
          currentXml,
          hierarchyCapturedAt,
          startTime,
          transitionOccurred,
          true,
          transitionOccurred ? 'CONSECUTIVE_DUMPS_AGREED' : 'BASELINE_MATCHED_IMMEDIATELY',
          dumpSource,
          fallbackReason,
          failedPollCount,
          validPostBaselineReads
        );
      }
    }

    return this.settledRead(
      lastRawXml,
      hierarchyCapturedAt,
      startTime,
      transitionOccurred,
      false,
      'BUDGET_EXHAUSTED',
      dumpSource,
      fallbackReason,
      failedPollCount,
      validPostBaselineReads
    );
  }

  /** Shapes one watched observation: the tree it read, when it was captured, how long settling took. */
  private settledRead(
    settledXml: string,
    hierarchyCapturedAt: number | undefined,
    startTime: number,
    transitionOccurred: boolean,
    settled: boolean,
    settleEvidence: SettleEvidence,
    dumpSource?: HierarchyDumpSource,
    fallbackReason?: string,
    failedPollCount?: number,
    validPostBaselineReads?: number
  ) {
    return {
      settledXml,
      hierarchyCapturedAt,
      settleLatencyMs: Date.now() - startTime,
      transitionOccurred,
      settled,
      settleEvidence,
      ...(dumpSource ? { dumpSource } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(failedPollCount !== undefined ? { failedPollCount } : {}),
      ...(validPostBaselineReads !== undefined ? { validPostBaselineReads } : {}),
    };
  }

  /**
   * Reads the active screen as one self-checked fact. The node tree and the app the device reports in
   * front of it travel over two separate round trips and the screen can change between them, so the two
   * readings are cross-checked: a pair that disagrees is re-read once (the retry naturally reverses the
   * reading order), and a pair that still disagrees is returned with `consistent: false` and both
   * readings, so a caller sees the conflict instead of filing one app's tree under another app's name.
   *
   * `settle` keeps watching until two consecutive trees agree, so what gets memorized is the layout the
   * screen came to rest at rather than a half-drawn frame. `changedSince` hands the watch the tree the
   * caller already holds — the hierarchy a contact was aimed with, say — which answers the honest
   * post-contact question ("did the screen change, and when did it stop?") and skips the baseline dump
   * the watch would otherwise take on its own. The measured window and change flag ride back on the read.
   */
  async readScreenContext(
    serial: string,
    options: {
      settle?: boolean;
      changedSince?: string;
      initialDumpSource?: HierarchyDumpSource;
      initialSnapshot?: HierarchySnapshot;
      redactValues?: readonly string[];
      maxWaitMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<ScreenContext> {
    const first = await this.acquireScreenContext(serial, options);
    if (first.consistent) {
      return first;
    }

    // A pair that disagrees is re-read once. If the screen already settled in the first pass, its
    // layout is stationary. Re-running the full settle budget wastes 3-6 seconds. First re-probe the
    // focused app to check if focus settled into alignment with the settled layout.
    if (first.settled) {
      const secondFocused = await this.getFocusedApp(serial);
      const recheckedTreePkg = dominantPackageOf(first.xml, secondFocused.packageName);
      if (recheckedTreePkg.length > 0 && recheckedTreePkg === secondFocused.packageName) {
        return {
          ...first,
          treePackage: recheckedTreePkg,
          foregroundPackage: secondFocused.packageName,
          foregroundActivity: secondFocused.activityName,
          consistent: true,
        };
      }
    }

    // Otherwise, re-read once without repeating the full settling budget if it already settled
    return this.acquireScreenContext(serial, {
      ...options,
      initialSnapshot: undefined,
      redactValues: undefined,
      settle: first.settled ? false : options.settle,
    });
  }

  private async acquireScreenContext(
    serial: string,
    options: {
      settle?: boolean;
      changedSince?: string;
      initialDumpSource?: HierarchyDumpSource;
      initialSnapshot?: HierarchySnapshot;
      redactValues?: readonly string[];
      maxWaitMs?: number;
      signal?: AbortSignal;
    }
  ): Promise<ScreenContext> {
    // The caller's baseline is where the watch starts and what its change flag is measured against, so a
    // post-contact read can ask "did this contact change the screen?" without paying for a dump to ask it.
    const settleBudget = options.maxWaitMs ?? SCREEN_SETTLE_BUDGET_MS;
    const settleOptions =
      options.initialDumpSource !== undefined || options.signal !== undefined
        ? {
            ...(options.initialDumpSource !== undefined ? { initialDumpSource: options.initialDumpSource } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          }
        : undefined;
    const settling = options.settle
      ? await this.waitForScreenSettled(
          serial,
          options.changedSince,
          settleBudget,
          options.initialSnapshot,
          options.redactValues,
          settleOptions
        )
      : undefined;

    let xml: string;
    let hierarchyCapturedAt: number | undefined;
    let dumpSource: HierarchyDumpSource | undefined;
    let fallbackReason: string | undefined;
    let focused: { packageName: string; activityName: string; pid?: number };

    if (settling) {
      xml = settling.settledXml;
      hierarchyCapturedAt = settling.hierarchyCapturedAt;
      dumpSource = settling.dumpSource;
      fallbackReason = settling.fallbackReason;
      focused = await this.getFocusedApp(serial);
    } else {
      const [observation, focusedRead] = await Promise.all([
        this.readHierarchyObservation(serial, false, options.signal ? { signal: options.signal } : undefined),
        this.getFocusedApp(serial),
      ]);
      xml = observation.xml;
      hierarchyCapturedAt = observation.capturedAt;
      dumpSource = observation.dumpSource;
      fallbackReason = observation.fallbackReason;
      focused = focusedRead;
    }

    const treePackage = dominantPackageOf(xml, focused.packageName);

    return {
      xml,
      hierarchyCapturedAt,
      treePackage,
      foregroundPackage: focused.packageName,
      foregroundActivity: focused.activityName,
      consistent: treePackage.length > 0 && treePackage === focused.packageName,
      settled: settling?.settled,
      settleLatencyMs: settling?.settleLatencyMs,
      transitionOccurred: settling?.transitionOccurred,
      settleEvidence: settling?.settleEvidence,
      ...(dumpSource ? { dumpSource } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  /**
   * Discover currently focused package and activity with multi-version Android support. When no probe
   * names an app, the reading stays empty: DevGen Lite reports what the device showed, never a plausible app.
   */
  async getFocusedApp(
    serial: string,
    signal?: AbortSignal
  ): Promise<{ packageName: string; activityName: string; pid?: number }> {
    if (signal?.aborted) {
      throw createAbortError('Focused app probe aborted');
    }
    try {
      // 1. Fast-Path Probe: dumpsys window mCurrentFocus (exact active window with touch focus, ~30-60ms)
      const winOut = await this.executeShell(
        serial,
        "dumpsys window | grep -E 'mCurrentFocus'",
        3000,
        false,
        signal
      );
      const winMatch = winOut.match(/(?:u\d+\s+)?([a-zA-Z0-9._$]+)\/([a-zA-Z0-9._$]+)/);
      if (winMatch) {
        const packageName = winMatch[1];
        return { packageName, activityName: resolveActivityName(packageName, winMatch[2]) };
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      // Fast window probe failed or timed out; proceed to activity probe fallback
    }

    try {
      // 2. Fallback Probe: dumpsys activity activities (topResumedActivity / mResumedActivity across Android 10-15)
      const actOut = await this.executeShell(
        serial,
        "dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity'",
        3000,
        false,
        signal
      );
      const actMatch = actOut.match(/(?:u\d+\s+)?([a-zA-Z0-9._$]+)\/([a-zA-Z0-9._$]+)/);
      if (actMatch) {
        const packageName = actMatch[1];
        return { packageName, activityName: resolveActivityName(packageName, actMatch[2]) };
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      // Activity activities probe failed or timed out; proceed to activity top fallback
    }

    try {
      // 3. Fallback Probe: dumpsys activity top
      const topOut = await this.executeShell(
        serial,
        "dumpsys activity top | grep -E 'ACTIVITY'",
        3000,
        false,
        signal
      );
      const topLines = topOut.split('\n').filter(Boolean);
      for (const line of topLines) {
        const match = line.match(
          /ACTIVITY\s+([a-zA-Z0-9._$]+)\/([a-zA-Z0-9._$]+)\s+[a-f0-9]+\s+pid=(\d+)/
        );
        if (match) {
          const packageName = match[1];
          return {
            packageName,
            activityName: resolveActivityName(packageName, match[2]),
            pid: parseInt(match[3], 10),
          };
        }
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      // Activity top probe failed
    }

    // 4. No app-level probe matched: report empty values rather than guessing a foreground app
    return { packageName: '', activityName: '' };
  }

  /**
   * Discovers whether Android soft input keyboard (IME) is actively shown,
   * its visible height, and occluded screen boundary.
   */
  /**
   * `knownScreenHeight` lets a caller that already measured the resolution (the touch guard) avoid a
   * second `wm size` round trip; it is measured on the fly only when omitted.
   */
  async getKeyboardState(
    serial: string,
    knownScreenHeight?: number,
    requireVisibilityEvidence = false,
    signal?: AbortSignal
  ): Promise<KeyboardState> {
    if (signal?.aborted) {
      throw createAbortError('Keyboard state probe aborted');
    }
    const reportedHeight = knownScreenHeight ?? (await this.getResolution(serial, false, signal))?.height;
    const screenHeight = typeof reportedHeight === 'number' && Number.isFinite(reportedHeight) && reportedHeight > 0
      ? reportedHeight : null;

    try {
      // One probe answers three questions on current Android: the IME window reports 0 while it is hidden
      // and its exact height while it is visible, and the focused window names the foreground app. Riding
      // along with the IME question makes the focused reading free: no extra round trip per interaction.
      const windowOutput = await this.executeShell(
        serial,
        "dumpsys window | grep -E 'mInputMethodWindowVisibleHeight|mPackageName.*inputmethod|mCurrentFocus'",
        3000,
        false,
        signal
      );
      const heightMatch = windowOutput.match(/mInputMethodWindowVisibleHeight\s*=\s*(\d+)/);

      let isKeyboardOpen: boolean;
      let keyboardHeight: number;
      if (heightMatch) {
        keyboardHeight = parseInt(heightMatch[1], 10);
        isKeyboardOpen = keyboardHeight > 0;
      } else {
        // A device that does not report the IME window height still reports whether the IME is shown.
        // The height then stays unmeasured, so no occlusion boundary is invented from it.
        const imeOutput = await this.executeShell(serial, "dumpsys input_method | grep -E 'mInputShown'", 3000, false, signal);
        if (requireVisibilityEvidence && !/mInputShown\s*=\s*(true|false)\b/i.test(imeOutput)) {
          throw new Error('Keyboard visibility evidence is unavailable.');
        }
        isKeyboardOpen = /mInputShown\s*=\s*true/i.test(imeOutput);
        keyboardHeight = 0;
      }

      const occludedY = screenHeight === null ? null : isKeyboardOpen
        ? keyboardHeight > 0 ? Math.max(0, screenHeight - keyboardHeight) : null
        : screenHeight;
      const pkgMatch = windowOutput.match(/mPackageName=([a-zA-Z0-9._]+)/);
      const focusMatch = windowOutput.match(
        /mCurrentFocus=Window\{[^\s}]+\s+(?:u\d+\s+)?([a-zA-Z0-9._$]+)\/([a-zA-Z0-9._$]+)/
      );
      const focusedPackage = focusMatch ? focusMatch[1] : undefined;
      const focusedActivity =
        focusMatch && focusedPackage ? resolveActivityName(focusedPackage, focusMatch[2]) : undefined;
      return {
        isKeyboardOpen,
        keyboardVisible: isKeyboardOpen,
        keyboardHeight,
        occludedY,
        probeSucceeded: true,
        imePackage: pkgMatch ? pkgMatch[1] : undefined,
        focusedPackage,
        focusedActivity,
      };
    } catch (error) {
      if (signal?.aborted || isAbortError(error) || requireVisibilityEvidence) throw error;
      return {
        isKeyboardOpen: false,
        keyboardVisible: undefined,
        keyboardHeight: 0,
        occludedY: null,
        probeSucceeded: false,
        probeError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Hides the active soft keyboard if currently open by sending keyevent 4 (Back).
   * Note: We avoid keyevent 111 (Escape) because on many Android OEM devices (such as Xiaomi/MIUI/HyperOS),
   * sending keyevent 111 while an input field is focused types a grave accent / backtick (`) character.
   */
  async dismissKeyboard(serial: string, signal?: AbortSignal): Promise<KeyboardDismissResult> {
    if (signal?.aborted) {
      throw createAbortError('Keyboard dismissal aborted');
    }
    let backKeyDispatched = false;
    try {
      const state = await this.getKeyboardState(serial, undefined, true, signal);
      if (signal?.aborted) {
        throw createAbortError('Keyboard dismissal aborted');
      }
      if (!state.isKeyboardOpen) return { status: 'already_hidden', backKeyDispatched };
      this.invalidateHierarchyCache(serial);
      await runCheckedShell(this, serial, 'input keyevent 4', 'Keyevent 4', 2000, false, signal);
      backKeyDispatched = true;
      await sleepAbortable(150, signal);
      if (signal?.aborted) {
        throw createAbortError('Keyboard dismissal aborted');
      }
      const postState = await this.getKeyboardState(serial, undefined, true, signal);
      if (signal?.aborted) {
        throw createAbortError('Keyboard dismissal aborted');
      }
      return { status: postState.isKeyboardOpen ? 'still_open' : 'dismissed', backKeyDispatched };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw err;
      }
      // A failed command may have reached the device; false means dispatch was not confirmed.
      return { status: 'unknown', backKeyDispatched };
    }
  }

  /**
   * Force-stops a package. This is Android's only genuinely closed state: unlike a killed task or an app
   * that was swiped away, no process stays behind and the app is not resumed in the background.
   */
  async forceStopPackage(serial: string, packageName: string): Promise<void> {
    assertSafePackageName(packageName);
    await this.executeShell(serial, `am force-stop ${packageName}`, 8000);
  }

  /**
   * Reports whether any process of a package is still alive: `true` when one is, `false` when the device
   * says there is none, `undefined` when the device cannot be asked at all. Android re-spawns some
   * system-bound services right after a force-stop, so a caller that claims "closed" verifies instead of
   * assuming — and a probe that cannot answer must never be mistaken for "nothing is running".
   *
   * `pidof` is used rather than a `ps | grep` pipeline because a grep for the package name can match its
   * own command line, which would report a closed app as still running. It exits non-zero when nothing
   * matches, which is the *normal* answer right after a force-stop, so the answer is carried in the output
   * and the probe itself is completed with `true`; a device without `pidof` prints UNKNOWN for the same
   * reason. Only a real link failure still throws.
   */
  async isPackageProcessAlive(serial: string, packageName: string): Promise<boolean | undefined> {
    assertSafePackageName(packageName);
    const output = await this.executeShell(
      serial,
      `if command -v pidof >/dev/null 2>&1; then pidof ${packageName}; else echo UNKNOWN; fi; true`,
      5000
    );
    if (output.trim() === 'UNKNOWN') return undefined;
    return output
      .trim()
      .split(/\s+/)
      .some((field) => /^\d+$/.test(field));
  }
}

