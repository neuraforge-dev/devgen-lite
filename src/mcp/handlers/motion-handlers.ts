import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric, BLANK_FRAME_NOTICE } from './handler-context.js';
import type { MotionTriggerAction } from '../../types/vision.js';
import { formatTriggerActionSummary, normalizeTimestampsMs, validateClipId } from '../../vision/slice-helper.js';

const SAFE_KEYCODE_NAME_REGEX = /^[A-Z0-9_]+$/;
const TRIGGER_ALLOWED_KEYS: Record<'tap' | 'swipe' | 'key', ReadonlySet<string>> = {
  tap: new Set(['type', 'x', 'y']),
  swipe: new Set(['type', 'x1', 'y1', 'x2', 'y2', 'durationMs']),
  key: new Set(['type', 'keycode']),
};

function assertAllowedTriggerKeys(obj: Record<string, unknown>, type: 'tap' | 'swipe' | 'key'): void {
  const allowed = TRIGGER_ALLOWED_KEYS[type];
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid property "${key}" in triggerAction.${type}.`);
    }
  }
}

function parseTriggerAction(raw: unknown): MotionTriggerAction | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Parameter "triggerAction" must be an object with a valid "type" ("tap" | "swipe" | "key").');
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (type === 'tap') {
    assertAllowedTriggerKeys(obj, 'tap');
    const x = parseNumeric(obj.x, 'triggerAction.x');
    const y = parseNumeric(obj.y, 'triggerAction.y');
    if (x < 0 || y < 0) {
      throw new Error(`triggerAction.tap coordinates cannot be negative (received x=${x}, y=${y}).`);
    }
    return { type: 'tap', x, y };
  }
  if (type === 'swipe') {
    assertAllowedTriggerKeys(obj, 'swipe');
    const x1 = parseNumeric(obj.x1, 'triggerAction.x1');
    const y1 = parseNumeric(obj.y1, 'triggerAction.y1');
    const x2 = parseNumeric(obj.x2, 'triggerAction.x2');
    const y2 = parseNumeric(obj.y2, 'triggerAction.y2');
    if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0) {
      throw new Error(`triggerAction.swipe coordinates cannot be negative (received x1=${x1}, y1=${y1}, x2=${x2}, y2=${y2}).`);
    }
    const durationMs = obj.durationMs !== undefined
      ? Math.max(50, Math.min(Math.round(parseNumeric(obj.durationMs, 'triggerAction.durationMs')), 2000))
      : 300;
    return { type: 'swipe', x1, y1, x2, y2, durationMs };
  }
  if (type === 'key') {
    assertAllowedTriggerKeys(obj, 'key');
    const keycode = obj.keycode;
    if (typeof keycode === 'number') {
      if (!Number.isInteger(keycode) || keycode < 0) {
        throw new Error(`triggerAction.keycode must be a non-negative integer (received ${keycode}).`);
      }
      return { type: 'key', keycode };
    }
    if (typeof keycode === 'string' && SAFE_KEYCODE_NAME_REGEX.test(keycode)) {
      return { type: 'key', keycode };
    }
    throw new Error(`Invalid triggerAction.keycode "${String(keycode)}". Expected a non-negative integer or safe keycode name matching /^[A-Z0-9_]+$/.`);
  }
  throw new Error(`Invalid triggerAction.type "${String(type)}". Allowed: "tap", "swipe", "key".`);
}

export async function handleMotionTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'devgen_capture_motion_reel':
    case 'devgen_lite_capture_motion_reel': {
      const durationMs = args.durationMs !== undefined ? parseNumeric(args.durationMs, 'durationMs') : undefined;
      const frameCount = args.frameCount !== undefined ? parseNumeric(args.frameCount, 'frameCount') : undefined;
      const tileMaxDim = args.tileMaxDim !== undefined ? parseNumeric(args.tileMaxDim, 'tileMaxDim') : undefined;
      const intervalMs = args.intervalMs !== undefined ? parseNumeric(args.intervalMs, 'intervalMs') : undefined;
      const maxPerSheet = args.maxPerSheet !== undefined ? parseNumeric(args.maxPerSheet, 'maxPerSheet') : undefined;
      const clipId = args.clipId !== undefined ? validateClipId(args.clipId) : undefined;
      const startMs = args.startMs !== undefined ? parseNumeric(args.startMs, 'startMs') : undefined;
      const endMs = args.endMs !== undefined ? parseNumeric(args.endMs, 'endMs') : undefined;
      const hasTimestamps = args.timestampsMs !== undefined;
      if (hasTimestamps && (startMs !== undefined || endMs !== undefined || intervalMs !== undefined || frameCount !== undefined)) {
        throw new Error('Parameter "timestampsMs" cannot be combined with "startMs", "endMs", "intervalMs", or "frameCount".');
      }
      const timestampsMs = hasTimestamps ? normalizeTimestampsMs(args.timestampsMs).timestampsMs : undefined;
      if (maxPerSheet !== undefined && (!Number.isInteger(maxPerSheet) || maxPerSheet < 1 || maxPerSheet > 30)) {
        throw new Error(`Parameter "maxPerSheet" must be an integer between 1 and 30 (received ${maxPerSheet}).`);
      }
      if (startMs !== undefined && startMs < 0) {
        throw new Error(`Parameter "startMs" cannot be negative (received ${startMs}).`);
      }
      if (endMs !== undefined && endMs < 0) {
        throw new Error(`Parameter "endMs" cannot be negative (received ${endMs}).`);
      }
      if (startMs !== undefined && endMs !== undefined && endMs <= startMs) {
        throw new Error(`Invalid time window: endMs (${endMs}) must be greater than startMs (${startMs}).`);
      }
      const triggerAction = parseTriggerAction(args.triggerAction);
      const triggerDelayMs = args.triggerDelayMs !== undefined ? parseNumeric(args.triggerDelayMs, 'triggerDelayMs') : undefined;
      const serial = args.serial as string | undefined;

      let crop: { x: number; y: number; width: number; height: number } | undefined;
      if (args.crop !== undefined) {
        if (!args.crop || typeof args.crop !== 'object' || Array.isArray(args.crop)) {
          throw new Error('Parameter "crop" must be an object with numeric x, y, width, and height.');
        }
        const c = args.crop as Record<string, unknown>;
        const x = parseNumeric(c.x, 'crop.x');
        const y = parseNumeric(c.y, 'crop.y');
        const width = parseNumeric(c.width, 'crop.width');
        const height = parseNumeric(c.height, 'crop.height');
        if (x < 0 || y < 0) {
          throw new Error(`Crop coordinates cannot be negative (received x=${x}, y=${y}).`);
        }
        if (width <= 0 || height <= 0) {
          throw new Error(`Crop dimensions must be positive (received width=${width}, height=${height}).`);
        }
        crop = { x, y, width, height };
      }

      const targetSerialForInvalidation = triggerAction && !clipId
        ? (serial ?? (ctx.bridge?.resolveActiveSerial ? await ctx.bridge.resolveActiveSerial(undefined).catch(() => undefined) : undefined))
        : undefined;

      let sheet;
      try {
        sheet = await ctx.motionTracker.captureHighFpsMotionReel({
          durationMs,
          frameCount,
          tileMaxDim,
          ...(intervalMs !== undefined ? { intervalMs } : {}),
          ...(maxPerSheet !== undefined ? { maxPerSheet } : {}),
          ...(timestampsMs !== undefined ? { timestampsMs } : {}),
          crop,
          ...(clipId !== undefined ? { clipId } : {}),
          ...(startMs !== undefined ? { startMs } : {}),
          ...(endMs !== undefined ? { endMs } : {}),
          triggerAction,
          triggerDelayMs,
          serial,
          ...(signal ? { signal } : {}),
        });
      } finally {
        if (targetSerialForInvalidation) {
          ctx.invalidateSettledFreshness?.(targetSerialForInvalidation);
        }
      }

      const hasBlankTile = sheet.frames.some((f) => f.isBlank);
      const zeroDurationNotice = sheet.zeroDurationNotice ?? (
        sheet.videoDurationMs === 0
          ? 'screenrecord reported 0ms video duration (typically seen when the screen stayed static during capture); all tiles may reflect the same frame at 0ms.'
          : undefined
      );
      const sheetList = Array.isArray(sheet.sheets) && sheet.sheets.length > 0
        ? sheet.sheets
        : [
            {
              index: 0,
              gridCols: sheet.gridCols,
              gridRows: sheet.gridRows,
              sheetWidth: sheet.sheetWidth,
              sheetHeight: sheet.sheetHeight,
              frameStart: 0,
              frameCount: sheet.frameCount,
              byteLength: sheet.byteLength,
              base64: sheet.base64,
            },
          ];
      const payload = {
        mode: sheet.mode,
        ...(sheet.decodeEngine !== undefined ? { decodeEngine: sheet.decodeEngine } : {}),
        ...(sheet.clipId !== undefined ? { clipId: sheet.clipId } : {}),
        ...(sheet.reusedClip ? { reusedClip: true } : {}),
        ...(sheet.dedupedInputCount !== undefined ? { dedupedInputCount: sheet.dedupedInputCount } : {}),
        ...(sheet.physicalSize ? { physicalSize: sheet.physicalSize } : {}),
        recordingSize: sheet.recordingSize,
        videoDurationMs: sheet.videoDurationMs,
        ...(sheet.fps !== undefined ? { fps: sheet.fps } : {}),
        frameCount: sheet.frameCount,
        emittedImageCount: sheet.emittedImageCount,
        ...(sheet.effectiveIntervalMs !== undefined ? { effectiveIntervalMs: sheet.effectiveIntervalMs } : {}),
        ...(sheet.activeWindowStartMs !== undefined ? { activeWindowStartMs: sheet.activeWindowStartMs } : {}),
        ...(sheet.activeWindowEndMs !== undefined ? { activeWindowEndMs: sheet.activeWindowEndMs } : {}),
        ...(sheet.effectiveCrop ? { effectiveCrop: sheet.effectiveCrop } : {}),
        gridCols: sheet.gridCols,
        gridRows: sheet.gridRows,
        sheetWidth: sheet.sheetWidth,
        sheetHeight: sheet.sheetHeight,
        tileWidth: sheet.tileWidth,
        tileHeight: sheet.tileHeight,
        syncFallbackCount: sheet.syncFallbackCount,
        duplicateFrameCount: sheet.duplicateFrameCount,
        byteLength: sheet.byteLength,
        totalDurationMs: sheet.totalDurationMs,
        ...(sheet.telemetrySchema ? { telemetrySchema: sheet.telemetrySchema } : {}),
        ...(sheet.telemetryGrid ? { telemetryGrid: sheet.telemetryGrid } : {}),
        ...(sheet.telemetryUnionBounds !== undefined ? { telemetryUnionBounds: sheet.telemetryUnionBounds } : {}),
        ...(sheet.telemetry ? { telemetry: sheet.telemetry } : {}),
        sheets: sheetList.map((s) => ({
          index: s.index,
          gridCols: s.gridCols,
          gridRows: s.gridRows,
          sheetWidth: s.sheetWidth,
          sheetHeight: s.sheetHeight,
          frameStart: s.frameStart,
          frameCount: s.frameCount,
          byteLength: s.byteLength,
        })),
        frames: sheet.frames,
        ...(zeroDurationNotice ? { zeroDurationNotice } : {}),
        ...(sheet.triggerResult ? { triggerResult: sheet.triggerResult } : {}),
      };

      const syncFallbackNotice = sheet.syncFallbackCount > 0
        ? `${sheet.syncFallbackCount} tile(s) fell back to OPTION_CLOSEST_SYNC; exact decoded frame timestamps may differ from requestedMs.`
        : undefined;
      const duplicateTileNotice = sheet.duplicateFrameCount > 0
        ? `${sheet.duplicateFrameCount} tile(s) are pixel-identical to the previous tile.`
        : undefined;
      const sheetSummary = sheetList.length > 1
        ? `${sheetList.length} sheets`
        : `${sheet.gridCols}x${sheet.gridRows} grid`;
      const gapSummary = sheet.effectiveIntervalMs !== undefined ? `, ~${sheet.effectiveIntervalMs}ms avg requested gap` : '';
      const fpsSummary = typeof sheet.fps === 'number' ? `, ${Number(sheet.fps.toFixed(2))}fps` : '';
      const headerTags = [
        '`high_fps`',
        ...(sheet.clipId ? [`${sheet.reusedClip ? 'reused ' : ''}clipId="${sheet.clipId}"`] : []),
        ...(sheet.decodeEngine ? [`engine=${sheet.decodeEngine}`] : []),
      ];
      const dimensionParts = [
        ...(sheet.physicalSize ? [`physical ${sheet.physicalSize.width}x${sheet.physicalSize.height}`] : []),
        `recording ${sheet.recordingSize.width}x${sheet.recordingSize.height}`,
        ...(sheet.effectiveCrop
          ? [`crop ${sheet.effectiveCrop.width}x${sheet.effectiveCrop.height}@(${sheet.effectiveCrop.x},${sheet.effectiveCrop.y})`]
          : []),
        ...(sheet.activeWindowStartMs !== undefined && sheet.activeWindowEndMs !== undefined
          ? [`window ${sheet.activeWindowStartMs}..${sheet.activeWindowEndMs}ms`]
          : []),
      ];
      const dedupInputNotice = sheet.dedupedInputCount && sheet.dedupedInputCount > 0
        ? `Deduplicated ${sheet.dedupedInputCount} duplicate input timestamp(s) from timestampsMs.`
        : undefined;
      const telemetryRows = !sheet.reusedClip && sheet.telemetry && sheet.telemetry.length > 0
        ? sheet.telemetry
        : undefined;
      const telemetryLines = telemetryRows
        ? [
            `📊 **Telemetry** (raw YUV 16x16, ${telemetryRows.length} frame(s), coordSpace=${sheet.telemetryGrid?.coordSpace ?? 'recording'})`,
            `- telemetryUnionBounds=${sheet.telemetryUnionBounds ? `${sheet.telemetryUnionBounds.width}x${sheet.telemetryUnionBounds.height}@(${sheet.telemetryUnionBounds.x},${sheet.telemetryUnionBounds.y})` : 'none'}`,
            `- schema=${JSON.stringify(sheet.telemetrySchema ?? [])}`,
            `- telemetry=${JSON.stringify(telemetryRows)}`,
            sheet.telemetryUnionBounds
              ? `- ➡️ Next (Step 2): re-call with clipId="${sheet.clipId}", unclipped physical crop from telemetryUnionBounds, and timestampsMs[] picked from active tMs rows (skip intervalMs; no extra post-settle capture needed if settled tMs is included).`
              : `- ➡️ Next (Step 2): telemetryUnionBounds is none (sub-threshold); inspect the Step 1 overview image directly, or re-call with clipId="${sheet.clipId}" and explicit crop/timestampsMs[] only if subtle motion is visible.`,
          ]
        : undefined;

      const noticeLines = [
        ...(zeroDurationNotice ? [`> ℹ️ ${zeroDurationNotice}`] : []),
        ...(dedupInputNotice ? [`> ℹ️ ${dedupInputNotice}`] : []),
        ...(syncFallbackNotice ? [`> ℹ️ ${syncFallbackNotice}`] : []),
        ...(duplicateTileNotice ? [`> ℹ️ ${duplicateTileNotice}`] : []),
        ...(hasBlankTile ? [`> ℹ️ ${BLANK_FRAME_NOTICE}`] : []),
      ];

      const frameLines = sheet.frames.map((f) => {
        const sheetTag = sheetList.length > 1 && f.sheetIndex !== undefined ? `s${f.sheetIndex}:` : '';
        const ptsTag = f.actualPtsMs !== undefined && f.actualPtsMs !== null && f.actualPtsMs !== f.requestedMs
          ? ` (pts=${f.actualPtsMs}ms)`
          : '';
        const exactDupTag = f.exactDuplicateOf !== undefined && f.exactDuplicateOf !== null
          ? ` [exactDupOf=#${f.exactDuplicateOf}]`
          : '';
        return `- #${f.index} [${sheetTag}r${f.row},c${f.col}] @ ${f.requestedMs}ms${ptsTag}${f.isBlank ? ' | BLANK' : ''}${f.usedSyncFallback ? ' [sync-fallback]' : ''}${f.isDuplicateOfPrevious ? ' [dup]' : ''}${exactDupTag}`;
      });

      const sections: string[] = [
        `🎞️ **Motion Reel:** ${headerTags.join(' · ')}`,
        [
          `- 🖼️ Output: ${sheetSummary} (${sheet.frameCount} tile(s)${gapSummary}, ${sheet.sheetWidth}x${sheet.sheetHeight} px, ${sheet.byteLength}B)`,
          `- 🎬 Video: ${sheet.videoDurationMs}ms video${fpsSummary} (${sheet.totalDurationMs}ms total)`,
          `- 📐 Dimensions: ${dimensionParts.join(', ')}`,
          ...(sheet.triggerResult ? [`- 🎯 ${formatTriggerActionSummary(sheet.triggerResult)}`] : []),
        ].join('\n'),
        ...(telemetryLines ? [telemetryLines.join('\n')] : []),
        ...(noticeLines.length > 0 ? [noticeLines.join('\n')] : []),
        `**Frames (${sheet.frames.length}):**\n${frameLines.join('\n')}`,
      ];

      const content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }> = [
        {
          type: 'text',
          text: sections.join('\n\n'),
        },
        ...sheetList.map((s) => ({
          type: 'image' as const,
          data: s.base64,
          mimeType: 'image/png',
        })),
      ];

      return {
        structuredContent: payload,
        content,
      };
    }

    default:
      return undefined;
  }
}
