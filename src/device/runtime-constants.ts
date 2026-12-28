/**
 * Dependency-neutral leaf module holding shared runtime constants and abort helpers
 * used across `src/device/` and `src/touch/` without introducing ESM circular imports.
 */

/** Sanitized error message thrown when a target device lacks ADB `shell_v2` capability. */
export const SHELL_V2_UNAVAILABLE_MESSAGE =
  'ADB device does not support shell_v2; stdin transport failed closed.';

/** Approved Android SDK API levels eligible for clean-room helper execution. */
export const CLEAN_ROOM_SUPPORTED_SDK_LEVELS: readonly number[] = Object.freeze([34]);

/** Sanitized error message thrown when a device's Android API level is outside the approved clean-room support boundary. */
export const UNSUPPORTED_SDK_LEVEL_MESSAGE =
  'Clean-room clipboard helper requires Android 14 (API 34); unsupported or unknown device API level failed closed.';

/**
 * Rejects ADB shell exit-0 stdout that reports a command failure (`Error:`, `Exception:`,
 * `Usage:`, `command not found`, `Invalid argument`, `Unknown command`).
 * When `sensitive` is true, omits raw stdout from the thrown error message.
 */
export function assertShellOutputSucceeded(output: string, context: string, sensitive = false): void {
  if (
    output &&
    (/(?:^|\r?\n)\s*(?:Error|Exception|Usage):/i.test(output) ||
      /\b(?:Error|Exception):|\b(?:command not found|Invalid argument|Unknown command)\b/i.test(output))
  ) {
    throw new Error(
      sensitive ? `${context} failed [sensitive payload omitted]` : `${context} failed: ${output.trim()}`
    );
  }
}

export interface CheckedShellBridge {
  executeShell(
    serial: string,
    command: string,
    timeoutMs?: number,
    sensitive?: boolean,
    signal?: AbortSignal
  ): Promise<string>;
  executeShellChecked?(
    serial: string,
    command: string,
    context: string,
    timeoutMs?: number,
    sensitive?: boolean,
    signal?: AbortSignal
  ): Promise<string>;
}

/**
 * Executes an actuation shell command and validates both stdout and stderr when the bridge provides
 * `executeShellChecked`; falls back to `executeShell` + `assertShellOutputSucceeded` for minimal mocks.
 */
export async function runCheckedShell(
  bridge: CheckedShellBridge,
  serial: string,
  command: string,
  context: string,
  timeoutMs?: number,
  sensitive = false,
  signal?: AbortSignal
): Promise<string> {
  if (typeof bridge.executeShellChecked === 'function') {
    return bridge.executeShellChecked(serial, command, context, timeoutMs, sensitive, signal);
  }
  const out = await bridge.executeShell(serial, command, timeoutMs, sensitive, signal);
  assertShellOutputSucceeded(out, context, sensitive);
  return out;
}

/** Creates a standard AbortError so callers can distinguish cancellation from transport errors. */
export function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  (err as NodeJS.ErrnoException).code = 'ABORT_ERR';
  return err;
}

/** Returns true when an error represents explicit AbortSignal cancellation or deadline expiration. */
export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || (err as NodeJS.ErrnoException).code === 'ABORT_ERR';
}

/** Sleeps for `ms` unless aborted via `signal`, clearing the timer immediately on cancellation. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('Sleep aborted'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError('Sleep aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
