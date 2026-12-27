import type { PNG } from 'pngjs';
import { AdbBridge } from '../device/adb-bridge.js';
import { createAbortError, sleepAbortable } from '../device/runtime-constants.js';
import { ScreenCaptureService } from './screen-capture.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import { decodePng } from './png-codec.js';
import { MotionTracker } from './motion-tracker.js';
import type {
  MotionPhysicsOptions,
  MotionPhysicsProfile,
  MotionSamplePoint,
  MotionTemporalEvidence,
} from '../types/vision.js';

/**
 * Scheduling window bounds. Actual observation can exceed this window because captures take time.
 * Out-of-range requests are clamped; the applied window and observed duration are reported separately.
 */
const MOTION_SAMPLE_WINDOW_MS = { min: 250, max: 1500, default: 600 } as const;

/**
 * Threshold (%) above which a sampled frame is reported as having measurable pixel change.
 */
const CHANGE_THRESHOLD_PERCENT = 0.1;

/**
 * Allowed swipe directions for motion sampling gestures.
 */
export const MOTION_SWIPE_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
const ALLOWED_SWIPE_DIRECTIONS = new Set<string>(MOTION_SWIPE_DIRECTIONS);

function roundPercent(value: number): number {
  return Number(value.toFixed(3));
}

/**
 * Samples raw framebuffer pixel-diff percentages and host wall-clock timestamps around an
 * optional interaction. Does not infer easing curves, springs, displacement, or original
 * animation parameters.
 */
export class MotionPhysicsEngine {
  private bridge: AdbBridge;
  private captureService: ScreenCaptureService;
  private touchEngine: TouchEngine;

  constructor(
    bridge?: AdbBridge,
    captureService?: ScreenCaptureService,
    touchEngine?: TouchEngine
  ) {
    this.bridge = bridge || new AdbBridge();
    this.captureService = captureService || new ScreenCaptureService(this.bridge);
    this.touchEngine = touchEngine || new TouchEngine(this.bridge);
  }

  /**
   * Collects a raw pixel-change timeline triggered by an optional user interaction on the active display.
   */
  async extractMotionPhysics(options: MotionPhysicsOptions = {}): Promise<MotionPhysicsProfile> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw createAbortError('Motion physics sampling aborted');
    }
    const requestedSampleWindowMs = options.sampleWindowMs ?? MOTION_SAMPLE_WINDOW_MS.default;
    if (!Number.isFinite(requestedSampleWindowMs)) {
      throw new Error('Motion sampleWindowMs must be finite.');
    }
    const action = options.action ?? 'tap';
    if (options.swipeDirection !== undefined && !ALLOWED_SWIPE_DIRECTIONS.has(options.swipeDirection)) {
      throw new Error(
        `Invalid swipeDirection "${String(options.swipeDirection)}". Allowed: ${MOTION_SWIPE_DIRECTIONS.map((d) => `"${d}"`).join(', ')}.`
      );
    }

    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const windowMs = Math.max(
      MOTION_SAMPLE_WINDOW_MS.min,
      Math.min(requestedSampleWindowMs, MOTION_SAMPLE_WINDOW_MS.max)
    );

    // 1. Resolve Interaction Coordinates if Action is Specified
    let interactionTarget: string | undefined;
    let resolved: { x: number; y: number } | undefined;

    if (action !== 'none') {
      if (options.x !== undefined && options.y !== undefined) {
        resolved = await this.touchEngine.normalizePoint(options.x, options.y, serial);
        interactionTarget = `Element at (${resolved.x}, ${resolved.y})`;
      } else {
        const queryLabel = options.targetText || options.targetDesc || options.targetResourceId;
        if (!queryLabel) {
          throw new Error(
            `Cannot resolve a target for action "${action}": provide both x and y, or a text, desc or resourceId selector.`
          );
        }

        const xml = await this.bridge.dumpUiHierarchy(serial, {
          forceFresh: true,
          ...(signal ? { signal } : {}),
        });
        const match = UiNodeFinder.findElement(xml, {
          text: options.targetText,
          desc: options.targetDesc,
          resourceId: options.targetResourceId,
        });

        if (!match) {
          throw new Error(`Target UI element "${queryLabel}" was not found on the active screen to measure.`);
        }

        resolved = { x: match.center.x, y: match.center.y };
        interactionTarget = match.text || match.desc || match.resourceId || queryLabel;
      }
    }

    const originAt = Date.now();
    const captures: MotionTemporalEvidence['captures'] = [];
    let blankFrameCount = 0;

    // Retain only baseline + most recent decoded frame to stay single-pass without buffering every PNG.
    let baselineRef: { rawHash?: string; png: PNG; isBlank: boolean } | undefined;
    let lastRawHash: string | undefined;
    let lastPng: PNG | undefined;
    let lastIsBlank = false;

    const decodeAndInspect = (
      stage: 'BASELINE' | 'INTERMEDIATE' | 'LAST',
      frame: Awaited<ReturnType<ScreenCaptureService['captureFrame']>>
    ): { png: PNG; isBlank: boolean } => {
      if (frame.shortCircuited === true && lastPng) {
        return { png: lastPng, isBlank: lastIsBlank };
      }
      if (frame.rawHash !== undefined && baselineRef?.rawHash !== undefined && frame.rawHash === baselineRef.rawHash) {
        return { png: baselineRef.png, isBlank: baselineRef.isBlank };
      }
      const png = frame.decodedPng ?? decodePng(frame.buffer);
      if (!png) {
        const label = stage === 'BASELINE' ? 'baseline' : stage === 'LAST' ? 'final' : 'intermediate';
        throw new Error(`Motion profiling unavailable: ${label} PNG could not be decoded.`);
      }
      const isBlank = frame.isBlank ?? ScreenCaptureService.isBufferBlank(png);
      return { png, isBlank };
    };

    const capture = async (stage: 'BASELINE' | 'INTERMEDIATE' | 'LAST') => {
      if (signal?.aborted) {
        throw createAbortError('Motion physics sampling aborted');
      }
      const requestStartedOffsetMs = Math.max(0, Date.now() - originAt);
      const frame = await this.captureService.captureFrame({
        serial,
        skipBase64: true,
        checkBlank: true,
        includeDecodedPng: true,
        ...(lastRawHash !== undefined ? { rawHashMatch: lastRawHash } : {}),
        ...(signal ? { signal } : {}),
      });
      const responseCompletedOffsetMs = Math.max(requestStartedOffsetMs, Date.now() - originAt);
      const decoded = decodeAndInspect(stage, frame);
      if (decoded.isBlank) {
        blankFrameCount++;
      }
      lastRawHash = frame.rawHash;
      lastPng = decoded.png;
      lastIsBlank = decoded.isBlank;

      captures.push({
        stage,
        requestStartedOffsetMs,
        responseCompletedOffsetMs,
        ...(frame.captureStartedAt !== undefined ? { rawCaptureStartedOffsetMs: Math.max(0, frame.captureStartedAt - originAt) } : {}),
        ...(frame.captureCompletedAt !== undefined ? { rawCaptureCompletedOffsetMs: Math.max(0, frame.captureCompletedAt - originAt) } : {}),
        isBlank: decoded.isBlank,
      });
      return { frame, png: decoded.png, isBlank: decoded.isBlank };
    };

    // 2. Capture Baseline Frame
    const baseline = await capture('BASELINE');
    const baseFrame = baseline.frame;
    baselineRef = { rawHash: baseFrame.rawHash, png: baseline.png, isBlank: baseline.isBlank };

    // 3. Initiate Interaction
    const interactionStartedAt = action !== 'none' ? Date.now() : undefined;
    if (action === 'tap' && resolved) {
      await this.touchEngine.tap(resolved.x, resolved.y, 50, serial, signal);
    } else if (action === 'swipe' && resolved) {
      const startX = resolved.x;
      const startY = resolved.y;
      let toX = startX;
      let toY = startY;

      const dir = options.swipeDirection ?? 'up';
      if (dir === 'up') {
        toY = Math.min(Math.max(20, startY - 400), Math.max(10, startY - 30));
      } else if (dir === 'down') {
        toY = Math.max(Math.min(baseFrame.height - 20, startY + 400), Math.min(baseFrame.height - 10, startY + 30));
      } else if (dir === 'left') {
        toX = Math.min(Math.max(20, startX - 400), Math.max(10, startX - 30));
      } else if (dir === 'right') {
        toX = Math.max(Math.min(baseFrame.width - 20, startX + 400), Math.min(baseFrame.width - 10, startX + 30));
      }

      await this.touchEngine.swipe(startX, startY, toX, toY, 200, serial, signal);
    }
    const interactionCompletedAt = action !== 'none' ? Date.now() : undefined;

    // 4. Sample Temporal Sequence across Animation Window with Latency-Aware Adaptive Sampling
    // Observation begins after gesture completion/release.
    const startTime = Date.now();
    let maxElapsedMs = 0;
    const monotonicElapsedMs = () => {
      const raw = Date.now() - startTime;
      if (raw > maxElapsedMs) {
        maxElapsedMs = raw;
      }
      return Math.max(0, maxElapsedMs);
    };

    const transportLatencyMs = Math.max(25, baseFrame.latencyMs ?? 80);
    const availableSamplingBudgetMs = Math.max(windowMs - 60, transportLatencyMs);
    const feasibleSamples = Math.max(
      1,
      Math.min(5, Math.floor(availableSamplingBudgetMs / (transportLatencyMs + 15)))
    );

    const diffFromBaseline = (sampleFrame: Awaited<ReturnType<ScreenCaptureService['captureFrame']>>, samplePng: PNG): number => {
      if (baselineRef?.rawHash !== undefined && sampleFrame.rawHash === baselineRef.rawHash) {
        return 0;
      }
      return MotionTracker.comparePixelBuffers(baselineRef!.png, samplePng);
    };

    const intermediateDiffs: Array<{ timestampMs: number; difference: number }> = [];

    for (let i = 0; i < feasibleSamples; i++) {
      if (signal?.aborted) {
        throw createAbortError('Motion physics sampling aborted');
      }
      const elapsedBefore = monotonicElapsedMs();
      if (elapsedBefore >= windowMs && intermediateDiffs.length > 0) {
        break;
      }
      const targetTime = Math.round(((i + 1) / (feasibleSamples + 1)) * windowMs);
      const waitMs = Math.max(0, targetTime - elapsedBefore);
      if (waitMs > 0) {
        await sleepAbortable(waitMs, signal);
      }
      const sample = await capture('INTERMEDIATE');
      intermediateDiffs.push({
        timestampMs: monotonicElapsedMs(),
        difference: diffFromBaseline(sample.frame, sample.png),
      });
    }

    // 5. Capture Final Frame (a fixed wait does not verify settled state)
    const settleElapsed = monotonicElapsedMs();
    const settleTarget = Math.max(settleElapsed + 40, windowMs + 60);
    const finalWaitMs = Math.max(0, Math.min(settleTarget - settleElapsed, 1500));
    if (finalWaitMs > 0) {
      await sleepAbortable(finalWaitMs, signal);
    }
    const finalSample = await capture('LAST');
    const finalTimeMs = monotonicElapsedMs();
    const finalTotalDiff = diffFromBaseline(finalSample.frame, finalSample.png);

    // Release decoded PNG references explicitly before returning.
    baselineRef = undefined;
    lastPng = undefined;

    const samplePoints: MotionSamplePoint[] = [
      { timestampMs: 0, pixelDeviation: 0 },
      ...intermediateDiffs.map((sample) => ({
        timestampMs: sample.timestampMs,
        pixelDeviation: roundPercent(sample.difference),
      })),
      { timestampMs: finalTimeMs, pixelDeviation: roundPercent(finalTotalDiff) },
    ];

    // Evaluate threshold on unrounded values; emit consistent 3-decimal precision in both arrays.
    const peakDiff = Math.max(finalTotalDiff, ...intermediateDiffs.map((sample) => sample.difference));
    const changeSampled = peakDiff > CHANGE_THRESHOLD_PERCENT;
    const frameLabel = `${intermediateDiffs.length} intermediate frame${intermediateDiffs.length === 1 ? '' : 's'}`;
    const blankSuffix = blankFrameCount > 0 ? `, blankFrames: ${blankFrameCount}` : '';
    const summary =
      `Sampled ${frameLabel} over ${finalTimeMs}ms (peak pixel change ${peakDiff.toFixed(2)}%, ` +
      `final pixel change ${finalTotalDiff.toFixed(2)}%, settledState: NOT_VERIFIED${blankSuffix}).`;

    return {
      durationMs: finalTimeMs,
      sampledFrames: intermediateDiffs.length,
      sampleWindowMs: windowMs,
      interactionTarget,
      samplePoints,
      summary,
      temporalEvidence: {
        clock: 'HOST_WALL_CLOCK_MS',
        originAt,
        requestedSampleWindowMs,
        appliedSampleWindowMs: windowMs,
        samplingStartedOffsetMs: Math.max(0, startTime - originAt),
        observedSamplingDurationMs: finalTimeMs,
        action,
        ...(interactionStartedAt !== undefined && interactionCompletedAt !== undefined
          ? {
              interaction: {
                startedOffsetMs: Math.max(0, interactionStartedAt - originAt),
                completedOffsetMs: Math.max(0, interactionCompletedAt - originAt),
              },
            }
          : {}),
        captures,
        pixelDifferences: [
          { captureIndex: 0, changedPixelPercent: 0 },
          ...intermediateDiffs.map((sample, index) => ({
            captureIndex: index + 1,
            changedPixelPercent: roundPercent(sample.difference),
          })),
          { captureIndex: captures.length - 1, changedPixelPercent: roundPercent(finalTotalDiff) },
        ],
        classification: changeSampled ? 'CHANGE_SAMPLED' : 'NO_CHANGE_SAMPLED',
        settledState: 'NOT_VERIFIED',
        blankFrameCount,
        limitations: [
          'Host wall-clock intervals include transport and processing; clock adjustments can affect offsets. Device render timestamps are unavailable.',
          'Intermediate captures start after gesture completion; animation during dispatch and changes between samples can be missed.',
          'The last frame is not verified settled. Scheduled window, observation interval, and animation duration are different quantities.',
          'Pixel-change percentages do not measure physical displacement, transition completion, or original animation parameters.',
          'Baseline samplePoints timestamp zero is a compatibility convention; captures records the actual baseline interval on the host timeline.',
        ],
      },
    };
  }
}
