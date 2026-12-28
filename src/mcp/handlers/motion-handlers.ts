import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric, BLANK_FRAME_NOTICE } from './handler-context.js';
import { CLONING_EVIDENCE_BOUNDARIES } from '../../types/operational-contract.js';
import type { MotionTriggerAction } from '../../types/vision.js';
import { formatTriggerActionSummary, normalizeTimestampsMs, validateClipId } from '../../vision/slice-helper.js';
import { MOTION_SWIPE_DIRECTIONS } from '../../vision/motion-physics-engine.js';

const SAFE_KEYCODE_NAME_REGEX = /^[A-Z0-9_]+$/;
const ALLOWED_MOTION_SWIPE_DIRECTIONS = new Set<string>(MOTION_SWIPE_DIRECTIONS);

function parseTriggerAction(raw: unknown): MotionTriggerAction | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Parameter "triggerAction" must be an object with a valid "type" ("tap" | "swipe" | "key").');
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (type === 'tap') {
    const x = parseNumeric(obj.x, 'triggerAction.x');
    const y = parseNumeric(obj.y, 'triggerAction.y');
    if (x < 0 || y < 0) {
      throw new Error(`triggerAction.tap coordinates cannot be negative (received x=${x}, y=${y}).`);
    }
    return { type: 'tap', x, y };
  }
  if (type === 'swipe') {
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
      const windowSummary = sheet.activeWindowStartMs !== undefined && sheet.activeWindowEndMs !== undefined
        ? ` | window ${sheet.activeWindowStartMs}..${sheet.activeWindowEndMs}ms`
        : '';
      const fpsSummary = typeof sheet.fps === 'number' ? `, ${Number(sheet.fps.toFixed(2))}fps` : '';
      const physicalSummary = sheet.physicalSize ? ` | physical ${sheet.physicalSize.width}x${sheet.physicalSize.height}` : '';
      const cropSummary = sheet.effectiveCrop
        ? ` | crop ${sheet.effectiveCrop.width}x${sheet.effectiveCrop.height}@(${sheet.effectiveCrop.x},${sheet.effectiveCrop.y})`
        : '';
      const clipSummary = sheet.clipId
        ? ` | ${sheet.reusedClip ? 'reused ' : ''}clipId=${sheet.clipId}`
        : '';
      const engineSummary = sheet.decodeEngine ? ` | engine=${sheet.decodeEngine}` : '';
      const dedupInputNotice = sheet.dedupedInputCount && sheet.dedupedInputCount > 0
        ? `Deduplicated ${sheet.dedupedInputCount} duplicate input timestamp(s) from timestampsMs.`
        : undefined;
      const telemetryRows = !sheet.reusedClip && sheet.telemetry && sheet.telemetry.length > 0
        ? sheet.telemetry
        : undefined;
      const telemetrySummary = telemetryRows
        ? [
            `Telemetry (raw YUV 16x16, ${telemetryRows.length} frame(s), coordSpace=${sheet.telemetryGrid?.coordSpace ?? 'recording'}): physicalSize=${sheet.physicalSize ? `${sheet.physicalSize.width}x${sheet.physicalSize.height}` : 'unknown'} | recordingSize=${sheet.recordingSize.width}x${sheet.recordingSize.height} | telemetryUnionBounds=${sheet.telemetryUnionBounds ? `${sheet.telemetryUnionBounds.width}x${sheet.telemetryUnionBounds.height}@(${sheet.telemetryUnionBounds.x},${sheet.telemetryUnionBounds.y})` : 'none'} | schema=${JSON.stringify(sheet.telemetrySchema ?? [])}`,
            `telemetry=${JSON.stringify(telemetryRows)}`,
            sheet.telemetryUnionBounds
              ? `Next (Step 2): re-call with clipId="${sheet.clipId}", unclipped physical crop from telemetryUnionBounds, and timestampsMs[] picked from active tMs rows (skip intervalMs; no extra post-settle capture needed if settled tMs is included).`
              : `Next (Step 2): telemetryUnionBounds is none (sub-threshold); inspect the Step 1 overview image directly, or re-call with clipId="${sheet.clipId}" and explicit crop/timestampsMs[] only if subtle motion is visible.`,
          ].join('\n')
        : undefined;

      const lines: string[] = [
        `🎞️ **Motion Contact Sheet (high_fps):** ${sheetSummary} (${sheet.frameCount} tile(s)${gapSummary}, ${sheet.videoDurationMs}ms video${fpsSummary}, ${sheet.sheetWidth}x${sheet.sheetHeight} px, ${sheet.byteLength}B, ${sheet.totalDurationMs}ms total${engineSummary}${physicalSummary} | recording ${sheet.recordingSize.width}x${sheet.recordingSize.height}${windowSummary}${cropSummary}${clipSummary})`,
        ...(zeroDurationNotice ? [`ℹ️ ${zeroDurationNotice}`] : []),
        ...(dedupInputNotice ? [`ℹ️ ${dedupInputNotice}`] : []),
        ...(syncFallbackNotice ? [`ℹ️ ${syncFallbackNotice}`] : []),
        ...(duplicateTileNotice ? [`ℹ️ ${duplicateTileNotice}`] : []),
        ...(telemetrySummary ? [`📊 ${telemetrySummary}`] : []),
        ...(sheet.triggerResult ? [formatTriggerActionSummary(sheet.triggerResult)] : []),
        ...sheet.frames.map((f) => {
          const sheetTag = sheetList.length > 1 && f.sheetIndex !== undefined ? `s${f.sheetIndex}:` : '';
          const ptsTag = f.actualPtsMs !== undefined && f.actualPtsMs !== null && f.actualPtsMs !== f.requestedMs
            ? ` (pts=${f.actualPtsMs}ms)`
            : '';
          const exactDupTag = f.exactDuplicateOf !== undefined && f.exactDuplicateOf !== null
            ? ` [exactDupOf=#${f.exactDuplicateOf}]`
            : '';
          return `  • #${f.index} [${sheetTag}r${f.row},c${f.col}] @ ${f.requestedMs}ms${ptsTag}${f.isBlank ? ' | BLANK' : ''}${f.usedSyncFallback ? ' [sync-fallback]' : ''}${f.isDuplicateOfPrevious ? ' [dup]' : ''}${exactDupTag}`;
        }),
      ];
      if (hasBlankTile) {
        lines.push(BLANK_FRAME_NOTICE);
      }

      const content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }> = [
        {
          type: 'text',
          text: lines.join('\n'),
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

    case 'devgen_extract_motion_physics':
    case 'devgen_lite_extract_motion_physics': {
      const x = args.x !== undefined ? parseNumeric(args.x, 'x') : undefined;
      const y = args.y !== undefined ? parseNumeric(args.y, 'y') : undefined;
      if ((x !== undefined && y === undefined) || (x === undefined && y !== undefined)) {
        throw new Error('Both "x" and "y" coordinates must be provided together for devgen_lite_extract_motion_physics.');
      }
      const rawAction = args.action as string | undefined;
      if (rawAction && !['tap', 'swipe', 'none'].includes(rawAction)) {
        throw new Error(`Invalid action "${rawAction}" for devgen_lite_extract_motion_physics. Allowed: "tap", "swipe", "none".`);
      }
      const rawSwipeDirection = args.swipeDirection;
      if (rawSwipeDirection !== undefined && (typeof rawSwipeDirection !== 'string' || !ALLOWED_MOTION_SWIPE_DIRECTIONS.has(rawSwipeDirection))) {
        throw new Error(
          `Invalid swipeDirection "${String(rawSwipeDirection)}" for devgen_lite_extract_motion_physics. Allowed: "up", "down", "left", "right".`
        );
      }
      const sampleWindowMs = args.sampleWindowMs !== undefined
        ? parseNumeric(args.sampleWindowMs, 'sampleWindowMs')
        : undefined;

      const serial = args.serial as string | undefined;
      const effectiveAction = (rawAction ?? 'tap') as 'tap' | 'swipe' | 'none';
      const targetSerialForInvalidation = effectiveAction !== 'none'
        ? (serial ?? (ctx.bridge?.resolveActiveSerial ? await ctx.bridge.resolveActiveSerial(undefined).catch(() => undefined) : undefined))
        : undefined;

      let profile;
      try {
        profile = await ctx.motionPhysicsEngine.extractMotionPhysics({
          targetText: args.targetText as string | undefined,
          targetDesc: args.targetDesc as string | undefined,
          targetResourceId: args.targetResourceId as string | undefined,
          x,
          y,
          action: rawAction as 'tap' | 'swipe' | 'none' | undefined,
          swipeDirection: rawSwipeDirection as 'up' | 'down' | 'left' | 'right' | undefined,
          sampleWindowMs,
          serial,
          ...(signal ? { signal } : {}),
        });
      } finally {
        if (targetSerialForInvalidation) {
          ctx.invalidateSettledFreshness?.(targetSerialForInvalidation);
        }
      }

      const samplePointsSummary = profile.samplePoints.map(
        (p) => `  • ${p.timestampMs}ms: Changed pixels: ${p.pixelDeviation === undefined ? 'unavailable' : `${p.pixelDeviation}%`}`
      );

      const frameLabel = `${profile.sampledFrames} intermediate frame${profile.sampledFrames === 1 ? '' : 's'}`;
      const temporal = profile.temporalEvidence;
      const requestedMs = temporal?.requestedSampleWindowMs ?? profile.sampleWindowMs;
      const appliedMs = temporal?.appliedSampleWindowMs ?? profile.sampleWindowMs;
      const elapsedMs = temporal?.observedSamplingDurationMs;
      const windowDetail = elapsedMs !== undefined
        ? `requested ${requestedMs}ms, applied ${appliedMs}ms, actual elapsed ${elapsedMs}ms`
        : `requested ${requestedMs}ms, applied ${appliedMs}ms`;
      const samplingSummary = `Sampling: ${frameLabel} (${windowDetail}; settledState: NOT_VERIFIED)`;
      const blankFrameCount = temporal?.blankFrameCount ?? temporal?.captures.filter((c) => c.isBlank === true).length ?? 0;
      const classification = temporal?.classification ?? 'NOT_REPORTED';
      const clock = temporal?.clock ?? 'HOST_WALL_CLOCK_MS';
      const provenanceSummary = `Provenance: classification=${classification} | clock=${clock} (host-side elapsed includes capture/decode overhead; baseline 0ms is a compatibility convention)`;

      const payload = {
        profile,
        evidenceBoundary: CLONING_EVIDENCE_BOUNDARIES.motion,
        screenAssociation: 'unverified; capture-window screen provenance is unavailable.',
        samplePointsSummary,
      };

      const lines: string[] = [
        `⚡ **Motion Timeline:** ${profile.summary}`,
        `• ${samplingSummary}`,
        `• ${provenanceSummary}`,
        `• Screen Association: unverified; capture-window screen provenance is unavailable.`,
        ...(blankFrameCount > 0
          ? [`⚠️ ${BLANK_FRAME_NOTICE} (${blankFrameCount} capture(s) flagged; 0% pixel change may reflect a blank/near-black/uniform or FLAG_SECURE capture rather than a static app UI.)`]
          : []),
        `• Sample Points:`,
        ...samplePointsSummary,
      ];

      return {
        structuredContent: payload,
        content: [
          {
            type: 'text',
            text: lines.join('\n'),
          },
        ],
      };
    }

    default:
      return undefined;
  }
}
