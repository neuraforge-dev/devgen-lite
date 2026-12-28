import type { GfxFrameStats } from '../types/telemetry.js';

/** Sentinel ceiling guarding against INT64_MAX (9223372036854775807) or corrupted timestamps. */
const TIMESTAMP_SENTINEL_CEILING_NS = 9_000_000_000_000_000_000n;

interface PidBlock {
  pid: number;
  packageLabel?: string;
  body: string;
}

export interface GfxParseOptions {
  targetPackage?: string;
  targetPid?: number;
  refreshRateHz: number;
  refreshRateIsFallback: boolean;
}

export interface GfxParseResult {
  stats: GfxFrameStats;
  hasSummaryLines: boolean;
  failureReason?: string;
}

export interface GfxSummaryCounters {
  totalFrames?: number;
  jankyFrames?: number;
  jankPercent?: number;
}

/** Computes frame budget in ms (rounded to 2 decimals) from a positive refresh rate in Hz. */
export function computeFrameBudgetMs(refreshRateHz: number): number {
  const safeRate = Number.isFinite(refreshRateHz) && refreshRateHz > 0 ? refreshRateHz : 60;
  return Number((1000 / safeRate).toFixed(2));
}

/** Extracts basic summary frame counters (`Total frames rendered`, `Janky frames`) from a gfxinfo dump. */
export function parseGfxSummaryCounters(text: string): GfxSummaryCounters {
  const totalMatch = text.match(/Total frames rendered:\s*(\d+)/);
  const jankMatch = text.match(/Janky frames:\s*(\d+)/);
  const totalFrames = totalMatch ? parseInt(totalMatch[1], 10) : undefined;
  const jankyFrames = jankMatch ? parseInt(jankMatch[1], 10) : undefined;
  const jankPercent =
    totalFrames !== undefined && totalFrames > 0 && jankyFrames !== undefined
      ? Math.round((jankyFrames / totalFrames) * 1000) / 10
      : undefined;
  return { totalFrames, jankyFrames, jankPercent };
}

/** Splits a `dumpsys gfxinfo` output into per-PID blocks without mixing headers or rows. */
function splitPidBlocks(raw: string): PidBlock[] {
  const headerRegex = /^\*\*\s*Graphics info for pid\s+(\d+)(?:\s+\[([^\]]*)\])?[^\n]*\*\*\s*$/gm;
  const matches: Array<{ index: number; pid: number; packageLabel?: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = headerRegex.exec(raw)) !== null) {
    matches.push({
      index: match.index,
      pid: parseInt(match[1], 10),
      packageLabel: match[2]?.trim() || undefined,
    });
  }
  if (matches.length === 0) return [];
  return matches.map((entry, idx) => {
    const end = idx + 1 < matches.length ? matches[idx + 1].index : raw.length;
    return {
      pid: entry.pid,
      packageLabel: entry.packageLabel,
      body: raw.slice(entry.index, end),
    };
  });
}

function selectTargetBlock(raw: string, targetPackage?: string, targetPid?: number): {
  body: string;
  multiPidDetected: boolean;
} {
  const blocks = splitPidBlocks(raw);
  if (blocks.length === 0) {
    return { body: raw, multiPidDetected: false };
  }
  const multiPidDetected = blocks.length > 1;
  if (targetPid !== undefined) {
    const byPid = blocks.find((block) => block.pid === targetPid);
    if (byPid) return { body: byPid.body, multiPidDetected };
  }
  if (targetPackage) {
    const byPkg = blocks.find((block) => block.packageLabel === targetPackage);
    if (byPkg) return { body: byPkg.body, multiPidDetected };
  }
  return { body: blocks[0].body, multiPidDetected };
}

function parseIntCounter(text: string, pattern: RegExp): number | undefined {
  const match = text.match(pattern);
  if (!match) return undefined;
  const value = parseInt(match[1], 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseMsMetric(text: string, pattern: RegExp): number | undefined {
  const match = text.match(pattern);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseTimestampNs(raw: string | undefined): bigint | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = BigInt(trimmed);
  if (value <= 0n || value >= TIMESTAMP_SENTINEL_CEILING_NS) return undefined;
  return value;
}

const GFX_FAILURE_MARKER_REGEX =
  /\b(?:No process found|Permission denied|command not found|Exception occurred while executing)\b|\b(?:Can't find service|Unknown command):|(?:^|\r?\n)\s*(?:Error|Exception|Usage):|\b(?:Error|Exception):/i;

function extractFailureSnippet(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? 'unrecognized output';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

interface ProfileDataCounts {
  hasMarker: boolean;
  hasHeader: boolean;
  hasMalformedHeader: boolean;
  profiledFrames: number;
  framesOverBudget: number;
}

/**
 * Parses a single `---PROFILEDATA---` section body using its own CSV header row.
 * Only zero-flag rows with valid non-sentinel start/completion timestamps are counted.
 */
function parseSingleProfileSection(section: string, frameBudgetMs: number): {
  hasHeader: boolean;
  hasMalformedHeader: boolean;
  profiledFrames: number;
  framesOverBudget: number;
} {
  const lines = section
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { hasHeader: false, hasMalformedHeader: false, profiledFrames: 0, framesOverBudget: 0 };
  }

  const headers = lines[0].split(',').map((h) => h.trim());
  const flagsIdx = headers.indexOf('Flags');
  const intendedVsyncIdx = headers.indexOf('IntendedVsync');
  const vsyncIdx = headers.indexOf('Vsync');
  const startColIdx = intendedVsyncIdx >= 0 ? intendedVsyncIdx : vsyncIdx;
  const completedIdx = headers.indexOf('FrameCompleted');

  if (flagsIdx < 0 || startColIdx < 0 || completedIdx < 0) {
    return { hasHeader: false, hasMalformedHeader: true, profiledFrames: 0, framesOverBudget: 0 };
  }

  const requiredCols = Math.max(flagsIdx, startColIdx, completedIdx) + 1;
  let profiledFrames = 0;
  let framesOverBudget = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length < requiredCols) continue;

    const flagRaw = cols[flagsIdx].trim();
    if (!/^\d+$/.test(flagRaw) || BigInt(flagRaw) !== 0n) continue;

    const startNs = parseTimestampNs(cols[startColIdx]);
    const completedNs = parseTimestampNs(cols[completedIdx]);
    if (startNs === undefined || completedNs === undefined) continue;
    if (completedNs < startNs) continue;

    const durationMs = Number(completedNs - startNs) / 1e6;
    if (!Number.isFinite(durationMs) || durationMs < 0) continue;

    profiledFrames++;
    if (durationMs > frameBudgetMs) {
      framesOverBudget++;
    }
  }

  return { hasHeader: true, hasMalformedHeader: false, profiledFrames, framesOverBudget };
}

/**
 * Parses ALL `---PROFILEDATA---` sections inside a single PID block (Android emits one pair per
 * `ViewRootImpl` window). Empty or malformed-header sections never abort subsequent valid sections.
 */
function parseProfileData(block: string, frameBudgetMs: number): ProfileDataCounts {
  const marker = '---PROFILEDATA---';
  let cursor = 0;
  let hasMarker = false;
  let hasHeader = false;
  let hasMalformedHeader = false;
  let profiledFrames = 0;
  let framesOverBudget = 0;

  while (cursor < block.length) {
    const startIdx = block.indexOf(marker, cursor);
    if (startIdx === -1) break;
    hasMarker = true;

    const contentStart = startIdx + marker.length;
    const endIdx = block.indexOf(marker, contentStart);
    const section = endIdx === -1 ? block.slice(contentStart) : block.slice(contentStart, endIdx);

    const parsed = parseSingleProfileSection(section, frameBudgetMs);
    if (parsed.hasHeader) hasHeader = true;
    if (parsed.hasMalformedHeader) hasMalformedHeader = true;
    profiledFrames += parsed.profiledFrames;
    framesOverBudget += parsed.framesOverBudget;

    if (endIdx === -1) break;
    cursor = endIdx + marker.length;
  }

  return { hasMarker, hasHeader, hasMalformedHeader, profiledFrames, framesOverBudget };
}

/**
 * Parses `dumpsys gfxinfo <pkg>` or `dumpsys gfxinfo <pkg> framestats` output into pure physical facts.
 * Never mixes headers/rows across PIDs and never fabricates 0% jank or 0ms percentiles on empty frame data.
 */
export function parseGfxInfo(raw: string, options: GfxParseOptions): GfxParseResult {
  const refreshRateHz = Number.isFinite(options.refreshRateHz) && options.refreshRateHz > 0
    ? options.refreshRateHz
    : 60;
  const frameBudgetMs = computeFrameBudgetMs(refreshRateHz);
  const base: GfxFrameStats = {
    status: 'UNAVAILABLE',
    refreshRateHz,
    frameBudgetMs,
    refreshRateIsFallback: options.refreshRateIsFallback,
    multiPidDetected: false,
  };

  if (!raw || raw.trim().length === 0) {
    return { stats: base, hasSummaryLines: false };
  }

  const { body, multiPidDetected } = selectTargetBlock(raw, options.targetPackage, options.targetPid);
  base.multiPidDetected = multiPidDetected;

  if (!body.trim()) {
    return { stats: base, hasSummaryLines: false };
  }

  const summary = parseGfxSummaryCounters(body);
  const hasSummaryLines = summary.totalFrames !== undefined || summary.jankyFrames !== undefined;
  const profile = parseProfileData(body, frameBudgetMs);

  const hasValidSummaryFrames = summary.totalFrames !== undefined && summary.totalFrames > 0;
  const hasValidProfiledFrames = profile.profiledFrames > 0;

  // Explicit measurement errors or corrupt PROFILEDATA headers without usable data are UNAVAILABLE,
  // never NO_HWUI_FRAMES_OBSERVED.
  if (!hasSummaryLines && !hasValidProfiledFrames) {
    if (
      GFX_FAILURE_MARKER_REGEX.test(body) ||
      (profile.hasMarker && profile.hasMalformedHeader && !profile.hasHeader)
    ) {
      return {
        stats: base,
        hasSummaryLines: false,
        ...(GFX_FAILURE_MARKER_REGEX.test(body) ? { failureReason: extractFailureSnippet(body) } : {}),
      };
    }
  }

  const stats: GfxFrameStats = {
    ...base,
    ...(summary.totalFrames !== undefined ? { totalFrames: summary.totalFrames } : {}),
    ...(summary.jankyFrames !== undefined ? { jankyFrames: summary.jankyFrames } : {}),
  };

  const hasNoHwuiFrames =
    summary.totalFrames === 0 ||
    (!hasValidSummaryFrames && summary.jankyFrames === undefined && !hasValidProfiledFrames);

  if (hasNoHwuiFrames) {
    stats.status = 'NO_HWUI_FRAMES_OBSERVED';
    if (profile.hasHeader) {
      stats.profiledFrames = 0;
    }
    return { stats, hasSummaryLines };
  }

  stats.status = 'OK';
  if (summary.jankPercent !== undefined) {
    stats.jankyPercent = summary.jankPercent;
  }

  const p50Ms = parseMsMetric(body, /50th percentile:\s*(\d+(?:\.\d+)?)ms/i);
  const p90Ms = parseMsMetric(body, /90th percentile:\s*(\d+(?:\.\d+)?)ms/i);
  const p95Ms = parseMsMetric(body, /95th percentile:\s*(\d+(?:\.\d+)?)ms/i);
  const p99Ms = parseMsMetric(body, /99th percentile:\s*(\d+(?:\.\d+)?)ms/i);
  if (p50Ms !== undefined) stats.p50Ms = p50Ms;
  if (p90Ms !== undefined) stats.p90Ms = p90Ms;
  if (p95Ms !== undefined) stats.p95Ms = p95Ms;
  if (p99Ms !== undefined) stats.p99Ms = p99Ms;

  const missedVsync = parseIntCounter(body, /Number Missed Vsync:\s*(\d+)/i);
  const highInputLatency = parseIntCounter(body, /Number High input latency:\s*(\d+)/i);
  const slowUiThread = parseIntCounter(body, /Number Slow UI thread:\s*(\d+)/i);
  const slowBitmapUploads = parseIntCounter(body, /Number Slow bitmap uploads:\s*(\d+)/i);
  const slowIssueDrawCommands = parseIntCounter(body, /Number Slow issue draw commands:\s*(\d+)/i);
  const frameDeadlineMissed = parseIntCounter(body, /Number Frame deadline missed:\s*(\d+)/i);
  if (missedVsync !== undefined) stats.missedVsync = missedVsync;
  if (highInputLatency !== undefined) stats.highInputLatency = highInputLatency;
  if (slowUiThread !== undefined) stats.slowUiThread = slowUiThread;
  if (slowBitmapUploads !== undefined) stats.slowBitmapUploads = slowBitmapUploads;
  if (slowIssueDrawCommands !== undefined) stats.slowIssueDrawCommands = slowIssueDrawCommands;
  if (frameDeadlineMissed !== undefined) stats.frameDeadlineMissed = frameDeadlineMissed;

  if (profile.hasHeader) {
    stats.profiledFrames = profile.profiledFrames;
    if (profile.profiledFrames > 0) {
      stats.framesOverBudget = profile.framesOverBudget;
    }
  }

  return { stats, hasSummaryLines };
}
