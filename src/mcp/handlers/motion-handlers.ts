import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric, BLANK_FRAME_NOTICE } from './handler-context.js';
import { CLONING_EVIDENCE_BOUNDARIES } from '../../types/operational-contract.js';

export async function handleMotionTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'devgen_capture_motion_reel':
    case 'devgen_lite_capture_motion_reel': {
      const durationMs = args.durationMs !== undefined ? parseNumeric(args.durationMs, 'durationMs') : undefined;
      const frameCount = args.frameCount !== undefined ? parseNumeric(args.frameCount, 'frameCount') : undefined;
      const maxDimension = args.maxDimension !== undefined ? parseNumeric(args.maxDimension, 'maxDimension') : undefined;
      const downscaleFactor = args.downscaleFactor !== undefined ? parseNumeric(args.downscaleFactor, 'downscaleFactor') : undefined;
      const serial = args.serial as string | undefined;

      const reel = await ctx.motionTracker.captureMotionReel({
        durationMs,
        frameCount,
        maxDimension,
        downscaleFactor,
        serial,
      });

      const hasBlankFrame = reel.keyframes.some((k) => k.isBlank);
      const payload = {
        frameCount: reel.frameCount,
        keyframeCount: reel.keyframes.length,
        emittedImageCount: reel.emittedImageCount,
        duplicateFrameCount: reel.duplicateFrameCount,
        totalDurationMs: reel.totalDurationMs,
        avgLatencyMs: reel.avgLatencyMs,
        effectiveFps: reel.effectiveFps,
        appliedMaxDimension: reel.appliedMaxDimension,
        keyframes: reel.keyframes.map((k) => ({
          index: k.index,
          stage: k.stage,
          timestampMs: k.timestampMs,
          offsetMs: k.offsetMs,
          intervalMs: k.intervalMs,
          latencyMs: k.latencyMs,
          byteLength: k.byteLength,
          width: k.width,
          height: k.height,
          isBlank: k.isBlank,
          isDuplicateOfPrevious: k.isDuplicateOfPrevious,
        })),
      };

      const lines: string[] = [
        `🎞️ **Motion Reel:** ${reel.keyframes.length} keyframe(s) (${reel.emittedImageCount} image(s) emitted, ${reel.duplicateFrameCount} duplicate(s) omitted | ${reel.totalDurationMs}ms total, ${reel.avgLatencyMs}ms avg latency, ${reel.effectiveFps} effective fps)`,
        ...reel.keyframes.map((k) =>
          `  • #${k.index} [${k.stage}] +${k.offsetMs}ms (Δ${k.intervalMs}ms) | ${k.width}x${k.height} px | ${k.byteLength}B | ${k.latencyMs}ms${k.isDuplicateOfPrevious ? ' | DUPLICATE (image omitted)' : ''}${k.isBlank ? ' | BLANK' : ''}`
        ),
      ];
      if (hasBlankFrame) {
        lines.push(BLANK_FRAME_NOTICE);
      }

      const content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }> = [
        {
          type: 'text',
          text: lines.join('\n'),
        },
      ];

      for (const kf of reel.keyframes) {
        if (!kf.isDuplicateOfPrevious) {
          content.push({
            type: 'image',
            data: kf.base64,
            mimeType: 'image/png',
          });
        }
      }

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
      const sampleWindowMs = args.sampleWindowMs !== undefined
        ? parseNumeric(args.sampleWindowMs, 'sampleWindowMs')
        : undefined;

      const profile = await ctx.motionPhysicsEngine.extractMotionPhysics({
        targetText: args.targetText as string | undefined,
        targetDesc: args.targetDesc as string | undefined,
        targetResourceId: args.targetResourceId as string | undefined,
        x,
        y,
        action: rawAction as 'tap' | 'swipe' | 'none' | undefined,
        swipeDirection: args.swipeDirection as 'up' | 'down' | 'left' | 'right' | undefined,
        sampleWindowMs,
        serial: args.serial as string | undefined,
      });

      const samplePointsSummary = profile.samplePoints.map(
        (p) => `  • ${p.timestampMs}ms: Changed pixels: ${p.pixelDeviation === undefined ? 'unavailable' : `${p.pixelDeviation}%`}`
      );

      const frameLabel = `${profile.sampledFrames} sampled frame${profile.sampledFrames === 1 ? '' : 's'}`;
      const temporal = profile.temporalEvidence;
      const requestedMs = temporal?.requestedSampleWindowMs ?? profile.sampleWindowMs;
      const appliedMs = temporal?.appliedSampleWindowMs ?? profile.sampleWindowMs;
      const elapsedMs = temporal?.observedSamplingDurationMs;
      const windowDetail = elapsedMs !== undefined
        ? `requested ${requestedMs}ms, applied ${appliedMs}ms, actual elapsed ${elapsedMs}ms`
        : `requested ${requestedMs}ms, applied ${appliedMs}ms`;
      const samplingSummary = `Sampling: ${frameLabel} (${windowDetail}; settledState: NOT_VERIFIED)`;

      const payload = {
        profile,
        evidenceBoundary: CLONING_EVIDENCE_BOUNDARIES.motion,
        screenAssociation: 'unverified; capture-window screen provenance is unavailable.',
        samplePointsSummary,
      };

      const lines: string[] = [
        `⚡ **Motion Timeline:** ${profile.summary}`,
        `• ${samplingSummary}`,
        `• Screen Association: unverified; capture-window screen provenance is unavailable.`,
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
