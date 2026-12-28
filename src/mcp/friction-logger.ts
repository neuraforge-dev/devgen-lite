import crypto from 'node:crypto';

/**
 * Diagnostic record representing an operational friction, tool failure, or anomaly
 * encountered by an AI agent while interacting with physical devices via DevGen Lite.
 */
type FrictionType = 'ERROR' | 'LATENCY_SPIKE' | 'APP_CRASH';

export interface FrictionRecord {
  timestamp: string;
  toolName: string;
  errorMessage: string;
  type?: FrictionType;
  targetPackage?: string;
  serial?: string;
  details?: string;
  latencyMs?: number;
  argsSummary?: Record<string, unknown>;
}

/**
 * Stateless stderr-only operational friction diagnostics.
 * Emits redacted, pseudonymized single-line JSON records to `stderr` with zero disk I/O.
 *
 * - Completely non-fatal: errors during logging never break or propagate to MCP callers.
 * - Zero disk footprint: never creates directories or writes log files.
 */
export class FrictionLogger {
  /**
   * Spike threshold for a tool call. The default sits above the settled-read cost measured on a
   * wireless ADB transport (2.6-3.9s for one inspection with repeated hierarchy dumps). Genuine
   * stalls of tens of seconds still exceed it. Set DEVGEN_SLOW_TOOL_MS to match another transport.
   */
  static readonly SLOW_TOOL_THRESHOLD_MS = (() => {
    const configured = Number(process.env.DEVGEN_SLOW_TOOL_MS?.trim());
    return Number.isFinite(configured) && configured > 0 ? configured : 5000;
  })();

  /**
   * Produces a deterministic SHA-256 pseudonym for a device serial (not irreversible anonymization,
   * because short hardware serials can be low-entropy) so raw serials are not emitted in stderr
   * diagnostics by default. The 12-hex prefix (48 bits) is sized for local correlation.
   */
  static pseudonymizeSerial(serial: string | undefined): string | undefined {
    if (!serial) return undefined;
    const trimmed = serial.trim();
    if (!trimmed) return undefined;
    if (/^device:[0-9a-f]{12}$/.test(trimmed)) return trimmed;
    const digest = crypto
      .createHash('sha256')
      .update(`devgen-lite-serial:${trimmed}`)
      .digest('hex')
      .slice(0, 12);
    return `device:${digest}`;
  }

  /**
   * Emits a redacted, pseudonymized diagnostic record as a single compact JSON line to stderr.
   * Always omits `targetPackage` and `APP_CRASH` `details` so sensitive identifiers and raw
   * crash excerpts never leak into stderr diagnostics. Non-fatal by construction.
   */
  static record(entry: FrictionRecord): void {
    try {
      const safeEntry: FrictionRecord = {
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        errorMessage: entry.errorMessage,
        type: entry.type,
        serial: FrictionLogger.pseudonymizeSerial(entry.serial),
        latencyMs: entry.latencyMs,
        argsSummary: entry.argsSummary,
        details: entry.type === 'APP_CRASH' ? undefined : entry.details,
      };
      process.stderr.write(JSON.stringify(safeEntry) + '\n');
    } catch {
      // Non-fatal by construction: diagnostic telemetry must never break server flow
    }
  }

  /**
   * Keeps only reviewed numeric and boolean diagnostic metadata, never input payloads.
   */
  static sanitizeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!args || typeof args !== 'object') return undefined;
    const sanitized: Record<string, unknown> = {};
    const numericKeys = new Set([
      'x', 'y', 'x2', 'y2', 'startX', 'startY', 'durationMs', 'timeoutMs',
      'maxWaitMs', 'sampleWindowMs', 'radius', 'limit', 'refreshRateHz', 'distanceFactor',
      'frameCount', 'tileMaxDim', 'maxDimension', 'iterations', 'keyCode',
    ]);
    const booleanKeys = new Set([
      'settle', 'inspectFeedback', 'dismissKeyboard', 'curved', 'includeGfxStats', 'resetGfxStats',
    ]);
    for (const [k, v] of Object.entries(args)) {
      if ((numericKeys.has(k) && typeof v === 'number' && Number.isFinite(v)) ||
          (booleanKeys.has(k) && typeof v === 'boolean')) {
        sanitized[k] = v;
      }
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  /** Removes request strings, extra sensitive values, and their transport encodings from diagnostic errors. */
  static sanitizeError(
    message: string,
    args: Record<string, unknown>,
    extraSensitiveValues: readonly string[] = []
  ): string {
    const safeEnumValues = new Map<string, ReadonlySet<string>>([
      [
        'action',
        new Set([
          'tap', 'press_and_hold', 'press', 'long_press',
          'swipe', 'scroll', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right',
          'fling', 'pinch', 'text', 'input', 'key', 'dismiss_keyboard',
        ]),
      ],
      ['direction', new Set(['up', 'down', 'left', 'right', 'in', 'out'])],
      ['velocity', new Set(['normal', 'fast'])],
    ]);
    const values = new Set<string>();
    const addVariants = (value: string): void => {
      if (value.length === 0) return;
      values.add(value);
      values.add(JSON.stringify(value).slice(1, -1));
      values.add(Buffer.from(value, 'utf8').toString('base64'));
      try {
        values.add(encodeURIComponent(value));
      } catch {
        // Unpaired UTF-16 surrogate cannot be percent-encoded; preserve remaining redaction variants.
      }
      values.add(value.replace(/ /g, '%s').replace(/'/g, "'\\''"));
    };
    const visit = (value: unknown, key?: string): void => {
      if (typeof value === 'string') {
        const enumSet = key ? safeEnumValues.get(key) : undefined;
        const normalized = value.trim().toLowerCase();
        if (enumSet?.has(normalized)) return;
        addVariants(value);
        if (enumSet && normalized !== value) {
          addVariants(normalized);
        }
        if (/[\r\n]/.test(value)) {
          for (const line of value.split(/\r?\n/)) {
            const trimmedLine = line.trim();
            if (trimmedLine.length >= 4 && !enumSet?.has(trimmedLine.toLowerCase())) {
              addVariants(trimmedLine);
            }
          }
        }
      } else if (Array.isArray(value)) {
        value.forEach((item) => visit(item));
      } else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([entryKey, entryValue]) => visit(entryValue, entryKey));
      }
    };
    visit(args);
    extraSensitiveValues.forEach(addVariants);
    const pattern = [...values].sort((a, b) => b.length - a.length)
      .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return pattern ? message.replace(new RegExp(pattern, 'g'), '[REDACTED]') : message;
  }
}
