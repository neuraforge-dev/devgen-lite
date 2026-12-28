import crypto from 'node:crypto';
import type { AdbBridge } from '../device/adb-bridge.js';
import { assertShellOutputSucceeded, createAbortError, sleepAbortable } from '../device/runtime-constants.js';
import { DexDeployer, DexDeploymentError } from '../touch/dex-deployer.js';
import { CLEAN_ROOM_SLICE_DEX_BASE64 } from '../touch/clean-room-slice-dex.js';
import type {
  ContactSheetFrameMetadata,
  ContactSheetMetadata,
  HighFpsMotionReelResult,
  MotionReelCrop,
  MotionTelemetryGrid,
  MotionTriggerAction,
  MotionTriggerResult,
} from '../types/vision.js';

const SLICE_DEX_SHA256 = '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960';
const SLICE_REMOTE_DEX_PATH = `/data/local/tmp/devgen-lite-slice-cleanroom-${SLICE_DEX_SHA256.slice(0, 12)}.dex`;
const SLICE_BIT_RATE = 12_000_000;
const MAX_RECORDING_LONG_EDGE = 1920;
const NATIVE_CROP_LONG_EDGE_THRESHOLD = 640;
const NATIVE_SLICE_BIT_RATE = 20_000_000;
const NATIVE_MAX_RECORDING_LONG_EDGE = 2880;
const FALLBACK_SLICE_BIT_RATE = 10_000_000;
const FALLBACK_RECORDING_LONG_EDGE = 1920;
const MIN_RECORDING_DIM = 160;

const DEFAULT_HIGH_FPS_DURATION_MS = 1200;
const MIN_HIGH_FPS_DURATION_MS = 1000;
const MAX_HIGH_FPS_DURATION_MS = 5000;
const DEFAULT_HIGH_FPS_FRAME_COUNT = 12;
const MIN_HIGH_FPS_FRAME_COUNT = 2;
const MAX_HIGH_FPS_FRAME_COUNT = 30;
const DEFAULT_TILE_MAX_DIM = 720;
const MIN_TILE_MAX_DIM = 120;
const MAX_TILE_MAX_DIM = 1080;
const MIN_INTERVAL_MS = 16;
const MAX_INTERVAL_MS = 500;
const MIN_MAX_PER_SHEET = 1;
const MAX_MAX_PER_SHEET = 30;
const DEFAULT_HIGH_FPS_TRIGGER_DELAY_MS = 300;
const MIN_HIGH_FPS_TRIGGER_DELAY_MS = 100;
const MAX_TRIGGER_DELAY_MS = 1000;
const SAFE_KEYCODE_REGEX = /^[A-Z0-9_]+$/;
export const SAFE_CLIP_ID_REGEX = /^[a-zA-Z0-9_-]{4,32}$/;

/**
 * Validates, sorts ascending, and deduplicates caller-supplied `timestampsMs`.
 * Enforces 1..30 non-negative finite integers and reports collapsed duplicate input count.
 */
export function normalizeTimestampsMs(raw: unknown): { timestampsMs: number[]; dedupedInputCount: number } {
  if (!Array.isArray(raw)) {
    throw new Error('Parameter "timestampsMs" must be an array of 1 to 30 non-negative integers.');
  }
  if (raw.length < 1 || raw.length > MAX_HIGH_FPS_FRAME_COUNT) {
    throw new Error(`Parameter "timestampsMs" must contain between 1 and ${MAX_HIGH_FPS_FRAME_COUNT} timestamps (received ${raw.length}).`);
  }
  const values: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
      throw new Error(`Parameter "timestampsMs[${i}]" must be a non-negative finite integer (received ${String(val)}).`);
    }
    values.push(val);
  }
  values.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const ts of values) {
    if (unique.length === 0 || ts !== unique[unique.length - 1]) {
      unique.push(ts);
    }
  }
  return {
    timestampsMs: unique,
    dedupedInputCount: values.length - unique.length,
  };
}

/**
 * Scales a rectangle from recorded video pixel space into physical display pixel space,
 * preserving zero-sized empty boxes as `[0, 0, 0, 0]`.
 */
export function scaleBoundsToPhysicalSize(
  bounds: MotionReelCrop,
  recordingSize: { width: number; height: number },
  physicalSize: { width: number; height: number }
): MotionReelCrop {
  if (bounds.width <= 0 || bounds.height <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const scaleX = physicalSize.width / recordingSize.width;
  const scaleY = physicalSize.height / recordingSize.height;
  const x = Math.max(0, Math.min(physicalSize.width - 1, Math.round(bounds.x * scaleX)));
  const y = Math.max(0, Math.min(physicalSize.height - 1, Math.round(bounds.y * scaleY)));
  const width = Math.max(1, Math.min(physicalSize.width - x, Math.round(bounds.width * scaleX)));
  const height = Math.max(1, Math.min(physicalSize.height - y, Math.round(bounds.height * scaleY)));
  return { x, y, width, height };
}

/**
 * Scales raw YUV telemetry tuples (`[tMs, pkDelta, blk1, blk2, blk4, blk10, x, y, w, h]`)
 * and `telemetryUnionBounds` from `recordingSize` into `physicalSize`.
 */
export function scaleTelemetryToPhysicalSize(
  telemetry: number[][] | undefined,
  unionBounds: MotionReelCrop | null | undefined,
  grid: MotionTelemetryGrid | undefined,
  recordingSize: { width: number; height: number },
  physicalSize: { width: number; height: number }
): {
  telemetry?: number[][];
  telemetryUnionBounds?: MotionReelCrop | null;
  telemetryGrid?: MotionTelemetryGrid;
} {
  if (!telemetry && unionBounds === undefined && !grid) {
    return {};
  }
  const shouldScale =
    recordingSize.width > 0 &&
    recordingSize.height > 0 &&
    physicalSize.width > 0 &&
    physicalSize.height > 0;
  const scaledTelemetry = telemetry?.map((row) => {
    if (!shouldScale || row.length < 10 || row[8] <= 0 || row[9] <= 0) {
      return row.slice();
    }
    const rect = scaleBoundsToPhysicalSize(
      { x: row[6], y: row[7], width: row[8], height: row[9] },
      recordingSize,
      physicalSize
    );
    const next = row.slice();
    next[6] = rect.x;
    next[7] = rect.y;
    next[8] = rect.width;
    next[9] = rect.height;
    return next;
  });
  const scaledUnion = unionBounds === null
    ? null
    : unionBounds && shouldScale
      ? scaleBoundsToPhysicalSize(unionBounds, recordingSize, physicalSize)
      : unionBounds;
  const scaledGrid: MotionTelemetryGrid | undefined = grid
    ? { ...grid, coordSpace: shouldScale ? 'physical' : grid.coordSpace }
    : undefined;
  return {
    ...(scaledTelemetry !== undefined ? { telemetry: scaledTelemetry } : {}),
    ...(scaledUnion !== undefined ? { telemetryUnionBounds: scaledUnion } : {}),
    ...(scaledGrid !== undefined ? { telemetryGrid: scaledGrid } : {}),
  };
}

/**
 * Validates a caller-supplied cached clip ID strictly against `[a-zA-Z0-9_-]{4,32}`
 * so it can never inject shell metacharacters or path traversal segments.
 */
export function validateClipId(raw: unknown): string {
  if (typeof raw !== 'string' || !SAFE_CLIP_ID_REGEX.test(raw)) {
    throw new Error(
      `Invalid clipId "${String(raw)}". Expected 4-32 characters matching /^[a-zA-Z0-9_-]{4,32}$/.`
    );
  }
  return raw;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

interface CachedClipMetadata {
  serial: string;
  clipId: string;
  physicalSize: { width: number; height: number };
  recordingSize: { width: number; height: number };
}

let cachedSliceDeployer: DexDeployer | undefined;
const cachedClipBySerial = new Map<string, CachedClipMetadata>();

function getOrCreateSliceDeployer(): DexDeployer {
  if (cachedSliceDeployer) {
    return cachedSliceDeployer;
  }
  const bytes = Buffer.from(CLEAN_ROOM_SLICE_DEX_BASE64, 'base64');
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== SLICE_DEX_SHA256) {
    throw new DexDeploymentError(
      'DEX_INTEGRITY_FAILED',
      'slice_digest_mismatch',
      `Embedded DevGenSlice DEX SHA-256 mismatch (expected ${SLICE_DEX_SHA256}, got ${actualSha256}).`
    );
  }
  cachedSliceDeployer = new DexDeployer({
    remotePath: SLICE_REMOTE_DEX_PATH,
    base64: CLEAN_ROOM_SLICE_DEX_BASE64,
    requireSha256: true,
  });
  return cachedSliceDeployer;
}

function hasValidPngSignature(buffer: Buffer): boolean {
  if (buffer.length < 24) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function parseWmSize(output: string): { width: number; height: number } | undefined {
  const overrideMatch = output.match(/Override size:\s*(\d+)x(\d+)/i);
  const physicalMatch = output.match(/Physical size:\s*(\d+)x(\d+)/i);
  const genericMatch = output.match(/size:\s*(\d+)x(\d+)/i);
  const match = overrideMatch || physicalMatch || genericMatch;
  if (!match) return undefined;
  const width = parseInt(match[1], 10);
  const height = parseInt(match[2], 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { width, height };
}

/**
 * Resolves active orientation-aware display dimensions from `dumpsys window displays`,
 * falling back to `wm size` (preferring Override over Physical) plus active rotation.
 */
export function resolveSliceDisplaySize(
  displayOut: string,
  wmOutput: string,
  rotOutput = ''
): { width: number; height: number } | undefined {
  const curMatch = displayOut.match(/cur=(\d+)x(\d+)/);
  if (curMatch) {
    const width = parseInt(curMatch[1], 10);
    const height = parseInt(curMatch[2], 10);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  const baseSize = parseWmSize(wmOutput);
  if (!baseSize) return undefined;
  const isRotated90or270 =
    rotOutput.includes('ROTATION_90') ||
    rotOutput.includes('ROTATION_270') ||
    /\bmRotation=(?:1|3)\b/.test(rotOutput) ||
    /\bmCurrentRotation=(?:1|3)\b/.test(rotOutput);
  if (isRotated90or270) {
    return { width: baseSize.height, height: baseSize.width };
  }
  return baseSize;
}

/**
 * Computes safe multiple-of-16 recording dimensions preserving aspect ratio
 * up to `maxLongEdge` (default 1920px), rounding each dimension down to a multiple of 16 (min 160).
 */
export function computeRecordingSize(
  physicalWidth: number,
  physicalHeight: number,
  maxLongEdge: number = MAX_RECORDING_LONG_EDGE
): { width: number; height: number } {
  const roundDown16 = (dim: number) => Math.max(MIN_RECORDING_DIM, Math.floor(dim / 16) * 16);
  const longEdge = Math.max(physicalWidth, physicalHeight);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  return {
    width: roundDown16(physicalWidth * scale),
    height: roundDown16(physicalHeight * scale),
  };
}

/**
 * Scales a crop rectangle from physical display pixel coordinates into the recorded video
 * coordinate space, clamping safely inside `[0..recW, 0..recH]`.
 */
export function scaleCropToRecordingSize(
  crop: MotionReelCrop,
  physicalSize: { width: number; height: number },
  recordingSize: { width: number; height: number }
): MotionReelCrop {
  const scaleX = recordingSize.width / physicalSize.width;
  const scaleY = recordingSize.height / physicalSize.height;
  const x = Math.max(0, Math.min(recordingSize.width - 1, Math.round(crop.x * scaleX)));
  const y = Math.max(0, Math.min(recordingSize.height - 1, Math.round(crop.y * scaleY)));
  const width = Math.max(1, Math.min(recordingSize.width - x, Math.round(crop.width * scaleX)));
  const height = Math.max(1, Math.min(recordingSize.height - y, Math.round(crop.height * scaleY)));
  return { x, y, width, height };
}

interface RawSliceSheet {
  index: number;
  path: string;
  gridCols: number;
  gridRows: number;
  sheetWidth: number;
  sheetHeight: number;
  frameStart: number;
  frameCount: number;
}

interface RawSliceOutput {
  status: string;
  decodeEngine?: 'mediacodec' | 'retriever_fallback';
  videoDurationMs: number;
  fps?: number | null;
  frameCount: number;
  sheetCount?: number;
  gridCols: number;
  gridRows: number;
  sheetWidth: number;
  sheetHeight: number;
  tileWidth: number;
  tileHeight: number;
  effectiveIntervalMs?: number;
  activeWindowStartMs?: number;
  activeWindowEndMs?: number;
  effectiveCrop?: MotionReelCrop;
  syncFallbackCount: number;
  duplicateFrameCount: number;
  telemetrySchema?: string[];
  telemetryGrid?: MotionTelemetryGrid;
  telemetryUnionBounds?: MotionReelCrop | null;
  telemetry?: number[][];
  sheets?: RawSliceSheet[];
  frames: ContactSheetFrameMetadata[];
  code?: string;
  message?: string;
}

function parseSliceOutput(rawStdout: string): RawSliceOutput {
  const trimmed = rawStdout.trim();
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jsonLine = [...lines].reverse().find((line) => line.startsWith('{') && line.endsWith('}')) ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonLine);
  } catch {
    throw new Error(`DevGenSlice returned invalid JSON output: ${trimmed.slice(0, 200) || '<empty>'}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('DevGenSlice returned a non-object JSON payload.');
  }
  const obj = parsed as Partial<RawSliceOutput>;
  if (obj.status !== 'ok') {
    const code = typeof obj.code === 'string' ? obj.code : 'UNKNOWN';
    const message = typeof obj.message === 'string' ? obj.message : 'Slice failed';
    const secureHint = code === 'OPEN_FAILED' || code === 'MISSING_DURATION'
      ? ' (this can also occur on FLAG_SECURE screens or empty/truncated MP4 recordings)'
      : '';
    throw new Error(`DevGenSlice error (${code}): ${message}${secureHint}`);
  }
  const requiredNums: Array<keyof RawSliceOutput> = [
    'videoDurationMs',
    'frameCount',
    'gridCols',
    'gridRows',
    'sheetWidth',
    'sheetHeight',
    'tileWidth',
    'tileHeight',
    'syncFallbackCount',
    'duplicateFrameCount',
  ];
  for (const field of requiredNums) {
    if (typeof obj[field] !== 'number' || !Number.isFinite(obj[field] as number)) {
      throw new Error(`DevGenSlice output is missing valid numeric field "${field}".`);
    }
  }
  if (!Number.isInteger(obj.syncFallbackCount) || (obj.syncFallbackCount as number) < 0) {
    throw new Error('DevGenSlice output has invalid non-negative integer field "syncFallbackCount".');
  }
  if (!Number.isInteger(obj.duplicateFrameCount) || (obj.duplicateFrameCount as number) < 0) {
    throw new Error('DevGenSlice output has invalid non-negative integer field "duplicateFrameCount".');
  }
  if (
    obj.fps !== undefined &&
    obj.fps !== null &&
    (typeof obj.fps !== 'number' || !Number.isFinite(obj.fps) || obj.fps <= 0)
  ) {
    throw new Error('DevGenSlice output has invalid numeric/null field "fps".');
  }
  if (
    obj.decodeEngine !== undefined &&
    obj.decodeEngine !== 'mediacodec' &&
    obj.decodeEngine !== 'retriever_fallback'
  ) {
    throw new Error('DevGenSlice output has invalid field "decodeEngine".');
  }
  if (obj.telemetry !== undefined) {
    if (!Array.isArray(obj.telemetry)) {
      throw new Error('DevGenSlice output has invalid "telemetry" array.');
    }
    for (let i = 0; i < obj.telemetry.length; i++) {
      const row = obj.telemetry[i];
      if (!Array.isArray(row) || row.length !== 10 || row.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error(`DevGenSlice output telemetry[${i}] must be a 10-element finite numeric tuple.`);
      }
    }
  }
  if (!Array.isArray(obj.frames)) {
    throw new Error('DevGenSlice output is missing valid "frames" array.');
  }
  for (let i = 0; i < obj.frames.length; i++) {
    const f = obj.frames[i] as unknown as Record<string, unknown>;
    if (!f || typeof f !== 'object') {
      throw new Error(`DevGenSlice output frames[${i}] must be an object.`);
    }
    for (const nf of ['index', 'row', 'col', 'requestedMs'] as const) {
      if (typeof f[nf] !== 'number' || !Number.isFinite(f[nf] as number)) {
        throw new Error(`DevGenSlice output frames[${i}] is missing valid numeric field "${nf}".`);
      }
    }
    for (const bf of ['isBlank', 'usedSyncFallback', 'isDuplicateOfPrevious'] as const) {
      if (typeof f[bf] !== 'boolean') {
        throw new Error(`DevGenSlice output frames[${i}] is missing valid boolean field "${bf}".`);
      }
    }
    if (
      f.actualPtsMs !== undefined &&
      f.actualPtsMs !== null &&
      (typeof f.actualPtsMs !== 'number' || !Number.isFinite(f.actualPtsMs) || f.actualPtsMs < 0)
    ) {
      throw new Error(`DevGenSlice output frames[${i}] has invalid field "actualPtsMs".`);
    }
    if (
      f.exactDuplicateOf !== undefined &&
      f.exactDuplicateOf !== null &&
      (typeof f.exactDuplicateOf !== 'number' || !Number.isInteger(f.exactDuplicateOf) || f.exactDuplicateOf < 0)
    ) {
      throw new Error(`DevGenSlice output frames[${i}] has invalid field "exactDuplicateOf".`);
    }
  }
  return obj as RawSliceOutput;
}

export function formatTriggerActionSummary(result: MotionTriggerResult): string {
  const { action, offsetMs, latencyMs } = result;
  let desc: string;
  if (action.type === 'tap') {
    desc = `tap(${action.x}, ${action.y})`;
  } else if (action.type === 'swipe') {
    const dur = action.durationMs !== undefined ? `, ${action.durationMs}ms` : '';
    desc = `swipe(${action.x1}, ${action.y1} -> ${action.x2}, ${action.y2}${dur})`;
  } else {
    desc = `key(${action.keycode})`;
  }
  return `Trigger (host-side ADB dispatch): ${desc} at +${offsetMs}ms after screenrecord spawn (${latencyMs}ms); not on-device video requestedMs`;
}

/**
 * Executes a sanitized `input tap` / `input swipe` / `input keyevent` command via `AdbBridge`,
 * measuring its host-side dispatch offset relative to `originTimestampMs` and command latency.
 */
export async function executeMotionTrigger(
  bridge: AdbBridge,
  serial: string,
  action: MotionTriggerAction,
  originTimestampMs: number,
  offsetReference: 'screenrecord_spawn',
  signal?: AbortSignal
): Promise<MotionTriggerResult> {
  if (signal?.aborted) {
    throw createAbortError('Motion trigger aborted');
  }
  const triggerStart = Date.now();
  const offsetMs = Math.max(0, triggerStart - originTimestampMs);
  let cmd: string;
  if (action.type === 'tap') {
    cmd = `input tap ${Math.round(action.x)} ${Math.round(action.y)}`;
  } else if (action.type === 'swipe') {
    const durationMs =
      action.durationMs !== undefined && Number.isFinite(action.durationMs)
        ? Math.max(50, Math.min(Math.round(action.durationMs), 2000))
        : 300;
    cmd = `input swipe ${Math.round(action.x1)} ${Math.round(action.y1)} ${Math.round(action.x2)} ${Math.round(action.y2)} ${durationMs}`;
  } else if (action.type === 'key') {
    if (typeof action.keycode === 'number') {
      if (!Number.isInteger(action.keycode) || action.keycode < 0) {
        throw new Error(`Invalid numeric keycode: ${action.keycode}. Expected a non-negative integer.`);
      }
      cmd = `input keyevent ${action.keycode}`;
    } else if (typeof action.keycode === 'string' && SAFE_KEYCODE_REGEX.test(action.keycode)) {
      cmd = `input keyevent ${action.keycode}`;
    } else {
      throw new Error(`Invalid keycode "${String(action.keycode)}". Expected non-negative integer or safe /^[A-Z0-9_]+$/ name.`);
    }
  } else {
    throw new Error(`Invalid triggerAction type "${String((action as { type?: unknown }).type)}".`);
  }

  const triggerOut = await bridge.executeShell(serial, cmd, 10_000, false, signal);
  assertShellOutputSucceeded(triggerOut, 'Motion trigger');
  return {
    action,
    offsetMs,
    latencyMs: Date.now() - triggerStart,
    timingSource: 'host_adb_dispatch',
    offsetReference,
  };
}

export interface SliceCaptureOptions {
  serial?: string;
  durationMs?: number;
  frameCount?: number;
  tileMaxDim?: number;
  intervalMs?: number;
  maxPerSheet?: number;
  timestampsMs?: number[];
  emitTelemetry?: boolean;
  crop?: MotionReelCrop;
  clipId?: string;
  startMs?: number;
  endMs?: number;
  triggerAction?: MotionTriggerAction;
  triggerDelayMs?: number;
  signal?: AbortSignal;
}

/**
 * Clean-room on-device runner for `screenrecord` + `devgen.DevGenSlice` MP4 contact-sheet extraction.
 * Uses the exact same SHA-256 verified `DexDeployer` caching pattern as `PinchHelper`/`InspectHelper`.
 */
export class SliceHelper {
  static clearDeploymentCache(serial?: string): void {
    if (serial) {
      cachedSliceDeployer?.clearDeploymentCache(serial);
      cachedClipBySerial.delete(serial);
    } else {
      cachedSliceDeployer?.clearDeploymentCache();
      cachedSliceDeployer = undefined;
      cachedClipBySerial.clear();
    }
  }

  /** Prunes cached clip metadata entries for serials not in `activeSerials`. */
  static pruneClipMetadata(activeSerials: ReadonlySet<string>): void {
    for (const serial of cachedClipBySerial.keys()) {
      if (!activeSerials.has(serial)) {
        cachedClipBySerial.delete(serial);
      }
    }
  }

  static async captureContactSheet(
    bridge: AdbBridge,
    options: SliceCaptureOptions = {}
  ): Promise<HighFpsMotionReelResult> {
    const start = Date.now();
    const signal = options.signal;
    if (signal?.aborted) {
      throw createAbortError('High-FPS motion reel aborted');
    }

    const reusedClip = options.clipId !== undefined;
    const clipId = reusedClip ? validateClipId(options.clipId) : crypto.randomBytes(6).toString('hex');
    const startMs =
      options.startMs !== undefined && Number.isFinite(options.startMs)
        ? Math.max(0, Math.round(options.startMs))
        : undefined;
    const endMs =
      options.endMs !== undefined && Number.isFinite(options.endMs)
        ? Math.max(0, Math.round(options.endMs))
        : undefined;
    if (options.startMs !== undefined && !Number.isFinite(options.startMs)) {
      throw new Error(`Invalid startMs "${String(options.startMs)}". Expected a non-negative finite integer.`);
    }
    if (options.endMs !== undefined && !Number.isFinite(options.endMs)) {
      throw new Error(`Invalid endMs "${String(options.endMs)}". Expected a non-negative finite integer.`);
    }
    if (startMs !== undefined && endMs !== undefined && endMs <= startMs) {
      throw new Error(`Invalid time window: endMs (${endMs}) must be greater than startMs (${startMs}).`);
    }

    const hasTimestamps = options.timestampsMs !== undefined;
    if (
      hasTimestamps &&
      (options.startMs !== undefined ||
        options.endMs !== undefined ||
        options.intervalMs !== undefined ||
        options.frameCount !== undefined)
    ) {
      throw new Error('Parameter "timestampsMs" cannot be combined with "startMs", "endMs", "intervalMs", or "frameCount".');
    }
    const normalizedTs = hasTimestamps ? normalizeTimestampsMs(options.timestampsMs) : undefined;
    const maxPerSheet =
      options.maxPerSheet !== undefined
        ? (() => {
            if (!Number.isFinite(options.maxPerSheet) || !Number.isInteger(options.maxPerSheet) || options.maxPerSheet < MIN_MAX_PER_SHEET || options.maxPerSheet > MAX_MAX_PER_SHEET) {
              throw new Error(`Parameter "maxPerSheet" must be an integer between ${MIN_MAX_PER_SHEET} and ${MAX_MAX_PER_SHEET}.`);
            }
            return options.maxPerSheet;
          })()
        : undefined;
    const emitTelemetry = options.emitTelemetry !== undefined ? options.emitTelemetry : !reusedClip;

    const serial = await bridge.resolveActiveSerial(options.serial);
    if (signal?.aborted) {
      throw createAbortError('High-FPS motion reel aborted');
    }
    const deployer = getOrCreateSliceDeployer();
    await deployer.ensureDeployed(bridge, serial, signal ? { signal } : undefined);
    if (signal?.aborted) {
      throw createAbortError('High-FPS motion reel aborted');
    }

    const durationMs =
      options.durationMs !== undefined && Number.isFinite(options.durationMs)
        ? Math.max(MIN_HIGH_FPS_DURATION_MS, Math.min(options.durationMs, MAX_HIGH_FPS_DURATION_MS))
        : DEFAULT_HIGH_FPS_DURATION_MS;
    const timeLimitSec = Math.max(1, Math.min(5, Math.ceil(durationMs / 1000)));
    const frameCount =
      options.frameCount !== undefined && Number.isFinite(options.frameCount)
        ? Math.max(MIN_HIGH_FPS_FRAME_COUNT, Math.min(Math.round(options.frameCount), MAX_HIGH_FPS_FRAME_COUNT))
        : DEFAULT_HIGH_FPS_FRAME_COUNT;
    const tileMaxDim =
      options.tileMaxDim !== undefined && Number.isFinite(options.tileMaxDim)
        ? Math.max(MIN_TILE_MAX_DIM, Math.min(Math.round(options.tileMaxDim), MAX_TILE_MAX_DIM))
        : DEFAULT_TILE_MAX_DIM;
    const intervalMs =
      options.intervalMs !== undefined && Number.isFinite(options.intervalMs)
        ? Math.max(MIN_INTERVAL_MS, Math.min(Math.round(options.intervalMs), MAX_INTERVAL_MS))
        : undefined;

    const mp4Path = `/data/local/tmp/devgen_clip_${clipId}.mp4`;
    let clipMeta: CachedClipMetadata | undefined;
    if (reusedClip) {
      const existsOut = await bridge.executeShell(
        serial,
        `[ -f ${mp4Path} ] && echo EXISTS || echo MISSING`,
        5000,
        false,
        signal
      );
      if (signal?.aborted) {
        throw createAbortError('High-FPS motion reel aborted');
      }
      if (!existsOut.includes('EXISTS')) {
        if (cachedClipBySerial.get(serial)?.clipId === clipId) {
          cachedClipBySerial.delete(serial);
        }
        throw new Error(
          `Cached clip "${clipId}" was not found on device (missing or expired). Run a new devgen_lite_capture_motion_reel call without clipId.`
        );
      }
      clipMeta = cachedClipBySerial.get(serial);
      if (!clipMeta || clipMeta.clipId !== clipId || clipMeta.serial !== serial) {
        throw new Error(
          `Metadata for cached clip "${clipId}" is unavailable (server restarted or clip evicted). Run a new devgen_lite_capture_motion_reel call without clipId.`
        );
      }
    }

    const displayOut = await bridge
      .executeShell(serial, "dumpsys window displays | grep -E 'cur=[0-9]+x[0-9]+'", 4000, false, signal)
      .catch(() => '');
    if (signal?.aborted) {
      throw createAbortError('High-FPS motion reel aborted');
    }
    let wmOutput = '';
    let rotOutput = '';
    let physicalSize = resolveSliceDisplaySize(displayOut, '');
    if (!physicalSize) {
      wmOutput = await bridge.executeShell(serial, 'wm size', 6000, false, signal);
      if (signal?.aborted) {
        throw createAbortError('High-FPS motion reel aborted');
      }
      rotOutput = await bridge
        .executeShell(serial, "dumpsys window | grep -E 'mCurrentRotation|mDisplayRotation|mRotation'", 4000, false, signal)
        .catch(() => '');
      if (signal?.aborted) {
        throw createAbortError('High-FPS motion reel aborted');
      }
      physicalSize = resolveSliceDisplaySize('', wmOutput, rotOutput);
    }
    if (!physicalSize) {
      throw new Error(`Unable to determine physical display size from "wm size" output: ${wmOutput.trim() || '<empty>'}`);
    }
    if (
      clipMeta &&
      (physicalSize.width !== clipMeta.physicalSize.width || physicalSize.height !== clipMeta.physicalSize.height)
    ) {
      throw new Error(
        `Display dimensions/orientation changed since clip "${clipId}" was captured (recorded at ${clipMeta.physicalSize.width}x${clipMeta.physicalSize.height}, now ${physicalSize.width}x${physicalSize.height}). Run a new devgen_lite_capture_motion_reel call without clipId.`
      );
    }
    const wantsNativeResolution =
      !reusedClip &&
      options.crop !== undefined &&
      Math.max(options.crop.width, options.crop.height) <= NATIVE_CROP_LONG_EDGE_THRESHOLD;
    const targetMaxLongEdge = wantsNativeResolution ? NATIVE_MAX_RECORDING_LONG_EDGE : MAX_RECORDING_LONG_EDGE;
    const targetBitRate = wantsNativeResolution ? NATIVE_SLICE_BIT_RATE : SLICE_BIT_RATE;
    let recordingSize = clipMeta
      ? clipMeta.recordingSize
      : computeRecordingSize(physicalSize.width, physicalSize.height, targetMaxLongEdge);
    if (clipMeta) {
      physicalSize = clipMeta.physicalSize;
    }
    let scaledCrop = options.crop
      ? scaleCropToRecordingSize(options.crop, physicalSize, recordingSize)
      : undefined;

    const runId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const pngPrefix = `/data/local/tmp/devgen_reel_${runId}`;
    const pngPath = `${pngPrefix}.png`;
    const pidPath = `/data/local/tmp/devgen_reel_${runId}.pid`;
    let recordHandle: { promise: Promise<string>; terminate: () => void } | undefined;
    let triggerResult: MotionTriggerResult | undefined;
    let triggerFailed = false;
    let keepCachedMp4 = reusedClip;
    const remoteSheetPaths: string[] = [];

    const startAndAwaitRecord = async (
      targetSize: { width: number; height: number },
      bitRate: number
    ): Promise<void> => {
      cachedClipBySerial.delete(serial);
      const recordCmd =
        `rm -f /data/local/tmp/devgen_clip_*.mp4 ${pidPath} ${mp4Path}; ` +
        `screenrecord --time-limit ${timeLimitSec} --size ${targetSize.width}x${targetSize.height} --bit-rate ${bitRate} ${mp4Path} & ` +
        `SR_PID=$!; echo "$SR_PID" > ${pidPath}; wait "$SR_PID"; EXIT_CODE=$?; rm -f ${pidPath}; exit "$EXIT_CODE"`;
      const recordStart = Date.now();
      recordHandle = bridge.startShell(serial, recordCmd, (timeLimitSec + 15) * 1000, signal);
      // Prevent unhandled rejection if screenrecord fails while triggerAction is waiting/running.
      recordHandle.promise.catch(() => {});

      if (options.triggerAction && !triggerResult) {
        const triggerDelayMs =
          options.triggerDelayMs !== undefined && Number.isFinite(options.triggerDelayMs)
            ? Math.max(MIN_HIGH_FPS_TRIGGER_DELAY_MS, Math.min(Math.round(options.triggerDelayMs), MAX_TRIGGER_DELAY_MS))
            : DEFAULT_HIGH_FPS_TRIGGER_DELAY_MS;
        await sleepAbortable(triggerDelayMs, signal);
        try {
          triggerResult = await executeMotionTrigger(
            bridge,
            serial,
            options.triggerAction,
            recordStart,
            'screenrecord_spawn',
            signal
          );
        } catch (triggerErr: unknown) {
          triggerFailed = true;
          throw triggerErr;
        }
      }

      try {
        await recordHandle.promise;
      } finally {
        recordHandle = undefined;
      }
    };

    try {
      if (!reusedClip) {
        try {
          await startAndAwaitRecord(recordingSize, targetBitRate);
        } catch (err: unknown) {
          if (signal?.aborted) {
            throw createAbortError('High-FPS motion reel aborted');
          }
          if (triggerFailed) {
            throw err;
          }
          const fallbackSize = computeRecordingSize(physicalSize.width, physicalSize.height, FALLBACK_RECORDING_LONG_EDGE);
          const canFallback =
            !triggerResult &&
            (recordingSize.width !== fallbackSize.width ||
              recordingSize.height !== fallbackSize.height);
          if (!canFallback) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`screenrecord failed on device (${recordingSize.width}x${recordingSize.height}, ${timeLimitSec}s): ${message}`);
          }
          // Retry once at 1920px long-edge / 10 Mbps if encoder rejected native resolution.
          recordingSize = fallbackSize;
          scaledCrop = options.crop
            ? scaleCropToRecordingSize(options.crop, physicalSize, recordingSize)
            : undefined;
          try {
            await startAndAwaitRecord(recordingSize, FALLBACK_SLICE_BIT_RATE);
          } catch (fallbackErr: unknown) {
            if (signal?.aborted) {
              throw createAbortError('High-FPS motion reel aborted');
            }
            const message = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            throw new Error(`screenrecord failed on device (${recordingSize.width}x${recordingSize.height}, ${timeLimitSec}s): ${message}`);
          }
        }
      }

      if (signal?.aborted) {
        throw createAbortError('High-FPS motion reel aborted');
      }

      const cropArg = scaledCrop
        ? `${scaledCrop.x},${scaledCrop.y},${scaledCrop.width},${scaledCrop.height}`
        : 'none';
      const extraArgs: string[] = [];
      if (normalizedTs) {
        extraArgs.push(`timestampsMs=${normalizedTs.timestampsMs.join(',')}`);
      } else {
        if (intervalMs !== undefined) {
          extraArgs.push(`intervalMs=${intervalMs}`);
        }
        if (startMs !== undefined) {
          extraArgs.push(`startMs=${startMs}`);
        }
        if (endMs !== undefined) {
          extraArgs.push(`endMs=${endMs}`);
        }
      }
      if (maxPerSheet !== undefined) {
        extraArgs.push(`maxPerSheet=${maxPerSheet}`);
      }
      if (!emitTelemetry) {
        extraArgs.push('telemetry=false');
      }
      const effectiveFrameArg = normalizedTs ? normalizedTs.timestampsMs.length : frameCount;
      const trailing = extraArgs.length > 0 ? ` ${extraArgs.join(' ')}` : '';
      const sliceCmd = `CLASSPATH=${SLICE_REMOTE_DEX_PATH} app_process /system/bin devgen.DevGenSlice ${mp4Path} ${pngPath} ${effectiveFrameArg} ${tileMaxDim} ${cropArg}${trailing}`;
      let sliceStdout: string;
      try {
        sliceStdout = await bridge.executeShell(serial, sliceCmd, 45_000, false, signal);
      } catch (err: unknown) {
        if (signal?.aborted) {
          throw createAbortError('High-FPS motion reel aborted');
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`DevGenSlice execution failed: ${message}`);
      }

      const meta = parseSliceOutput(sliceStdout);
      keepCachedMp4 = true;
      if (!reusedClip) {
        cachedClipBySerial.set(serial, {
          serial,
          clipId,
          physicalSize: { width: physicalSize.width, height: physicalSize.height },
          recordingSize: { width: recordingSize.width, height: recordingSize.height },
        });
      }
      const rawSheets: RawSliceSheet[] = Array.isArray(meta.sheets) && meta.sheets.length > 0
        ? meta.sheets
        : [
            {
              index: 0,
              path: pngPath,
              gridCols: meta.gridCols,
              gridRows: meta.gridRows,
              sheetWidth: meta.sheetWidth,
              sheetHeight: meta.sheetHeight,
              frameStart: 0,
              frameCount: meta.frameCount,
            },
          ];

      const sheets: ContactSheetMetadata[] = [];
      let totalByteLength = 0;
      for (const s of rawSheets) {
        if (typeof s.path === 'string' && s.path.length > 0) {
          remoteSheetPaths.push(s.path);
        }
        const sheetBuffer = await bridge.readBinaryStream(
          serial,
          ['exec-out', 'cat', s.path],
          15_000,
          signal ? { signal } : undefined
        );
        if (!hasValidPngSignature(sheetBuffer)) {
          throw new Error(`DevGenSlice output PNG (sheet #${s.index}) failed 8-byte PNG signature validation (${sheetBuffer.length} bytes).`);
        }
        totalByteLength += sheetBuffer.length;
        sheets.push({
          index: s.index,
          gridCols: s.gridCols,
          gridRows: s.gridRows,
          sheetWidth: s.sheetWidth,
          sheetHeight: s.sheetHeight,
          frameStart: s.frameStart,
          frameCount: s.frameCount,
          byteLength: sheetBuffer.length,
          base64: sheetBuffer.toString('base64'),
        });
      }

      const frames: ContactSheetFrameMetadata[] = meta.frames.map((frame) => ({
        index: frame.index,
        ...(frame.sheetIndex !== undefined ? { sheetIndex: frame.sheetIndex } : {}),
        row: frame.row,
        col: frame.col,
        requestedMs: frame.requestedMs,
        ...(frame.actualPtsMs !== undefined ? { actualPtsMs: frame.actualPtsMs } : {}),
        isBlank: frame.isBlank,
        usedSyncFallback: frame.usedSyncFallback,
        isDuplicateOfPrevious: frame.isDuplicateOfPrevious,
        ...(frame.exactDuplicateOf !== undefined ? { exactDuplicateOf: frame.exactDuplicateOf } : {}),
      }));

      const scaledTelemetryPayload = emitTelemetry
        ? scaleTelemetryToPhysicalSize(
            meta.telemetry,
            meta.telemetryUnionBounds,
            meta.telemetryGrid,
            recordingSize,
            physicalSize
          )
        : {};

      const zeroDurationNotice = meta.videoDurationMs === 0
        ? 'screenrecord reported 0ms video duration (typically seen when the screen stayed static during capture); all tiles may reflect the same frame at 0ms.'
        : undefined;

      const firstSheet = sheets[0];
      return {
        mode: 'high_fps',
        ...(meta.decodeEngine !== undefined ? { decodeEngine: meta.decodeEngine } : {}),
        clipId,
        ...(reusedClip ? { reusedClip: true } : {}),
        ...(normalizedTs && normalizedTs.dedupedInputCount > 0 ? { dedupedInputCount: normalizedTs.dedupedInputCount } : {}),
        physicalSize,
        recordingSize,
        videoDurationMs: meta.videoDurationMs,
        fps: meta.fps ?? null,
        frameCount: meta.frameCount,
        emittedImageCount: sheets.length,
        ...(meta.effectiveIntervalMs !== undefined ? { effectiveIntervalMs: meta.effectiveIntervalMs } : {}),
        ...(meta.activeWindowStartMs !== undefined ? { activeWindowStartMs: meta.activeWindowStartMs } : {}),
        ...(meta.activeWindowEndMs !== undefined ? { activeWindowEndMs: meta.activeWindowEndMs } : {}),
        ...(meta.effectiveCrop ? { effectiveCrop: meta.effectiveCrop } : {}),
        gridCols: firstSheet.gridCols,
        gridRows: firstSheet.gridRows,
        sheetWidth: firstSheet.sheetWidth,
        sheetHeight: firstSheet.sheetHeight,
        tileWidth: meta.tileWidth,
        tileHeight: meta.tileHeight,
        syncFallbackCount: meta.syncFallbackCount,
        duplicateFrameCount: meta.duplicateFrameCount,
        byteLength: totalByteLength,
        totalDurationMs: Date.now() - start,
        ...(emitTelemetry && meta.telemetrySchema ? { telemetrySchema: meta.telemetrySchema } : {}),
        ...scaledTelemetryPayload,
        base64: firstSheet.base64,
        sheets,
        frames,
        ...(zeroDurationNotice ? { zeroDurationNotice } : {}),
        ...(triggerResult ? { triggerResult } : {}),
      };
    } finally {
      if (recordHandle) {
        // Stop only this invocation's remote screenrecord PID (SIGINT first, bounded poll, SIGKILL fallback).
        const stopCmd =
          `if [ -f ${pidPath} ]; then ` +
          `SR_PID=$(cat ${pidPath} 2>/dev/null); ` +
          `case "$SR_PID" in ''|*[!0-9]*) ;; *) ` +
          `kill -INT "$SR_PID" 2>/dev/null || true; ` +
          `i=0; while kill -0 "$SR_PID" 2>/dev/null && [ "$i" -lt 10 ]; do sleep 0.1 2>/dev/null || sleep 1; i=$((i+1)); done; ` +
          `if kill -0 "$SR_PID" 2>/dev/null; then kill -KILL "$SR_PID" 2>/dev/null || true; fi;; ` +
          `esac; fi`;
        await bridge.executeShell(serial, stopCmd, 5000).catch(() => '');
        // Await local handle exit (bounded) before terminating and unlinking temp files.
        await Promise.race([
          recordHandle.promise.catch(() => ''),
          new Promise<void>((r) => setTimeout(r, 1000)),
        ]);
        recordHandle.terminate();
      }
      const cleanupList = keepCachedMp4
        ? [pngPath, pidPath, ...remoteSheetPaths]
        : [mp4Path, pngPath, pidPath, ...remoteSheetPaths];
      const cleanupTargets = Array.from(new Set(cleanupList)).join(' ');
      await bridge.executeShell(serial, `rm -f ${cleanupTargets} ${pngPrefix}_*.png`, 4000).catch(() => '');
    }
  }
}
