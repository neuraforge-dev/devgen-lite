import { readFileSync } from 'node:fs';
import { handleTouchTool } from './handlers/touch-handlers.js';
import { OPERATIONAL_GUIDANCE } from '../types/operational-contract.js';
import { handleVisionTool } from './handlers/vision-handlers.js';
import { handleMotionTool } from './handlers/motion-handlers.js';
import { handleTelemetryTool } from './handlers/telemetry-handlers.js';
import {
  type ServerContext,
  type ContactObservation,
  describeContactSettle,
  formatDriftAlert,
  formatRadarAlert,
} from './handlers/handler-context.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AdbBridge, describeScreenRead, assertSafePackageName } from '../device/adb-bridge.js';
import { isAbortError, createAbortError } from '../device/runtime-constants.js';
import { ScreenCaptureService } from '../vision/screen-capture.js';
import { DexDeploymentError } from '../touch/dex-deployer.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { TelemetryService } from '../device/telemetry-service.js';
import { LaunchSpeedometer } from '../benchmark/launch-speedometer.js';
import { MotionTracker } from '../vision/motion-tracker.js';
import { SubconsciousAnomalyRadar } from '../device/crash-radar.js';
import { MotionPhysicsEngine } from '../vision/motion-physics-engine.js';
import { FrictionLogger } from './friction-logger.js';
import type { ScreenContext, HierarchySnapshot, HierarchyDumpSource } from '../types/device.js';
import type { CachedScreenVisual } from '../types/vision.js';

function readPackageVersion(): string {
  const manifestUrl = new URL('../../package.json', import.meta.url);
  const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error(`Invalid package version in ${manifestUrl.pathname}`);
  }
  return parsed.version.trim();
}

export const MCP_SERVER_VERSION = readPackageVersion();

const INTRINSICALLY_LONG_RUNNING_TOOLS = new Set([
  'devgen_lite_wait_for_change',
  'devgen_lite_capture_motion_reel',
  'devgen_lite_extract_motion_physics',
]);

/** Registered tool names, pinned to the literal tools/list catalogue by the architecture gate. */
const REGISTERED_TOOL_NAMES = [
  'devgen_lite_capture_screen',
  'devgen_lite_dispatch_gesture',
  'devgen_lite_input_keyboard',
  'devgen_lite_inspect_screen',
  'devgen_lite_wait_for_change',
  'devgen_lite_capture_motion_reel',
  'devgen_lite_extract_motion_physics',
  'devgen_lite_get_app_telemetry',
] as const;

/** Internal dispatch targets reached by delegation from a registered tool; never advertised to clients. */
const INTERNAL_DISPATCH_TARGETS = [
  'devgen_lite_tap',
  'devgen_lite_swipe',
  'devgen_lite_press_and_hold',
  'devgen_lite_pinch',
  'devgen_lite_input_text',
] as const;

const ADMITTED_TOOL_NAMES = new Set<string>([...REGISTERED_TOOL_NAMES, ...INTERNAL_DISPATCH_TARGETS]);

const TOOL_ALLOWED_PROPERTIES: Record<string, ReadonlySet<string>> = {
  devgen_lite_capture_screen: new Set([
    'targetPackage', 'x', 'y', 'width', 'height', 'crop', 'scale', 'maxDimension', 'serial', 'force',
  ]),
  devgen_lite_dispatch_gesture: new Set([
    'action', 'x', 'y', 'x1', 'y1', 'targetLabel', 'desc', 'resourceId', 'targetTag', 'className',
    'durationMs', 'x2', 'y2', 'direction', 'velocity', 'curved', 'arcFactor', 'centerX', 'centerY',
    'distance', 'angleDegrees', 'startX', 'startY', 'distanceFactor', 'refreshRateHz',
    'settle', 'settleTimeoutMs', 'inspectFeedback', 'radius', 'targetPackage', 'serial',
  ]),
  devgen_lite_input_keyboard: new Set([
    'action', 'text', 'keyCode', 'autoFocus', 'clearFirst', 'clearCount', 'submit', 'dismissKeyboard',
    'verifyDelivery', 'targetLabel', 'desc', 'resourceId', 'targetTag', 'className',
    'settle', 'settleTimeoutMs', 'targetPackage', 'serial',
  ]),
  devgen_lite_inspect_screen: new Set([
    'includeIcons', 'allTexts', 'verbose', 'trackLayoutShift', 'sampleWindowMs', 'targetPackage', 'fresh', 'forceFresh', 'serial',
  ]),
  devgen_lite_wait_for_change: new Set([
    'maxWaitMs', 'timeoutMs', 'serial',
  ]),
  devgen_lite_capture_motion_reel: new Set([
    'durationMs', 'frameCount', 'intervalMs', 'maxPerSheet', 'timestampsMs', 'tileMaxDim', 'crop', 'clipId', 'startMs', 'endMs', 'triggerAction', 'triggerDelayMs', 'serial',
  ]),
  devgen_lite_extract_motion_physics: new Set([
    'targetText', 'targetDesc', 'targetResourceId', 'x', 'y', 'action', 'swipeDirection', 'sampleWindowMs', 'serial',
  ]),
  devgen_lite_get_app_telemetry: new Set([
    'targetPackage', 'packageName', 'package', 'measureLaunchSpeed', 'iterations', 'serial',
  ]),
};

/**
 * Resolves a requested name to an admitted name. Pre-rename `devgen_` names are accepted only when
 * their `devgen_lite_` form is admitted; every other unadmitted name resolves to undefined so the
 * caller rejects it instead of silently dispatching an undeclared surface.
 */
function resolveAdmittedToolName(requested: string): string | undefined {
  if (ADMITTED_TOOL_NAMES.has(requested)) return requested;
  if (!requested.startsWith('devgen_')) return undefined;
  const candidate = `devgen_lite_${requested.slice('devgen_'.length)}`;
  return ADMITTED_TOOL_NAMES.has(candidate) ? candidate : undefined;
}

/**
 * Reads the package a tool call named, accepting either `targetPackage` or the legacy `packageName`
 * alias, and reporting nothing when neither was a string.
 */
function resolveDiagnosticTargetPackage(args?: Record<string, unknown>): string | undefined {
  if (typeof args?.targetPackage === 'string') return args.targetPackage;
  if (typeof args?.packageName === 'string') return args.packageName;
  return undefined;
}

function computeSlowToolThreshold(name: string, args?: Record<string, unknown>): number {
  if (INTRINSICALLY_LONG_RUNNING_TOOLS.has(name)) {
    return Infinity;
  }
  if (name === 'devgen_lite_get_app_telemetry' && args?.measureLaunchSpeed === true) {
    return Infinity;
  }
  const base = FrictionLogger.SLOW_TOOL_THRESHOLD_MS;
  const durationMs = typeof args?.durationMs === 'number' ? args.durationMs : 0;
  const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 0;
  const sampleWindowMs = typeof args?.sampleWindowMs === 'number' ? args.sampleWindowMs : 0;
  const explicitWait = Math.max(durationMs, timeoutMs, sampleWindowMs);
  return explicitWait > 0 ? explicitWait + base : base;
}

const DEVGEN_SERVER_INSTRUCTIONS = `DevGen Lite is a local stateless Android MCP bridge; the connected agent interprets observations and decides actions.

ADB REPLACEMENT ROUTING (use devgen_lite_* instead of ad-hoc adb shell commands):
- uiautomator dump -> devgen_lite_inspect_screen (text tokens; coverage is incomplete)
- screencap -> devgen_lite_capture_screen
- input tap/swipe -> devgen_lite_dispatch_gesture (settle: true default; skip wait_for_change after settled gestures)
- input text/keyevent -> devgen_lite_input_keyboard (settle: true default; tap unlabeled fields first + autoFocus: false)
- screenrecord / animations -> devgen_lite_capture_motion_reel (2-step: Step 1 uncropped full-frame + telemetry -> Step 2 clipId + crop + timestampsMs[])
- dumpsys meminfo/cpu/gfxinfo -> devgen_lite_get_app_telemetry (measureLaunchSpeed force-stops app)
- numeric pixel-diff % -> devgen_lite_extract_motion_physics

INVARIANTS:
- Read-only target app source; observations do not verify UX outcomes or clone parity.
- Execution is non-transactional; NOMINAL means checks found no deviations (missing metrics are not health evidence).
- FIFO concurrency per device serial; parallel across distinct serials.
- Invoke prompt devgen_lite_hardware_instrument for full operational, authority, and evidence-boundary guidance.`;

export class DevGenLiteMcpServer implements ServerContext {
  private server: Server;
  public bridge: AdbBridge;
  public captureService: ScreenCaptureService;
  public touchEngine: TouchEngine;
  public telemetryService: TelemetryService;
  public launchSpeedometer: LaunchSpeedometer;
  public motionTracker: MotionTracker;
  public motionPhysicsEngine: MotionPhysicsEngine;
  public lastScreenVisualHash: Map<string, CachedScreenVisual> = new Map();
  public settledFreshnessMap: Map<string, { context: ScreenContext; timestamp: number }> = new Map();
  private deviceQueues: Map<string, Promise<unknown>> = new Map();
  static readonly FRESHNESS_WINDOW_MS = 1500;

  constructor() {
    this.bridge = new AdbBridge();
    this.captureService = new ScreenCaptureService(this.bridge);
    this.touchEngine = new TouchEngine(this.bridge);
    this.telemetryService = new TelemetryService(this.bridge);
    this.launchSpeedometer = new LaunchSpeedometer(this.bridge);
    this.motionTracker = new MotionTracker(this.bridge, this.captureService, this.touchEngine);
    this.motionPhysicsEngine = new MotionPhysicsEngine(this.bridge, this.captureService, this.touchEngine);
    this.bridge.setDevicePruneListener((activeSerials) => this.pruneDeviceCaches(activeSerials));

    this.server = new Server(
      {
        name: 'devgen-lite-mcp-server',
        version: MCP_SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
          prompts: {},
        },
        instructions: DEVGEN_SERVER_INSTRUCTIONS,
      }
    );

    this.registerHandlers();
  }

  private registerHandlers() {
    // 1. List Available DevGen Lite Tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'devgen_lite_capture_screen',
            description: 'Take an Android screenshot PNG (use instead of adb exec-out screencap) for visual layout, WebViews/canvases, or crops. Skip for routine structure/selectors — use devgen_lite_inspect_screen instead; for transitions, use devgen_lite_capture_motion_reel instead. Returns Base64 PNG with isBlank, clamped crop, and hash dedup (treat isBlank: true factually). Default long-edge cap 1440 px unless scale (1 = native) or maxDimension is set.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetPackage: {
                  type: 'string',
                  description: 'Expected app package; warns on drift.',
                },
                x: { type: 'number', description: 'Crop X in px (with y, width, height).' },
                y: { type: 'number', description: 'Crop Y in px.' },
                width: { type: 'number', description: 'Crop width in px.' },
                height: { type: 'number', description: 'Crop height in px.' },
                crop: {
                  type: 'object',
                  description: 'Crop box {x,y,width,height} in px.',
                  additionalProperties: false,
                  required: ['x', 'y', 'width', 'height'],
                  properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                  },
                },
                scale: {
                  type: 'number',
                  description: 'Downscale ratio 0.05-1.0 (1 = native).',
                },
                maxDimension: {
                  type: 'number',
                  description: 'Max width/height in px (preserves aspect).',
                },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
                force: {
                  type: 'boolean',
                  description: 'Bypass dedup and return full PNG.',
                },
              },
            },
          },
          {
            name: 'devgen_lite_dispatch_gesture',
            description: 'Tap, press-and-hold, swipe, scroll, fling, or pinch on Android (use instead of adb shell input tap/swipe). Pixel differences do not establish a ripple, pressed state, or intended outcome. Not transactional: partial effects can remain on failure. settle:true (default) runs settle watch and returns Next Screen Elements; settle:false skips post-contact observation while running the drift/crash probe.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                action: {
                  type: 'string',
                  enum: ['tap', 'press_and_hold', 'swipe', 'scroll', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right', 'fling', 'pinch'],
                  description: 'Action (inferred if omitted). For scroll_*, direction is finger swipe movement (not viewport scroll direction): scroll_down drags finger downward (reveals above); scroll_up drags finger upward (reveals below); scroll_left reveals right; scroll_right reveals left. "scroll" defaults to "down".',
                },
                x: { type: 'number', description: 'X (0-1 or px).' },
                y: { type: 'number', description: 'Y (0-1 or px).' },
                x1: { type: 'number', description: 'Alias: x/startX.' },
                y1: { type: 'number', description: 'Alias: y/startY.' },
                targetLabel: { type: 'string', description: 'Text/desc/id selector.' },
                desc: { type: 'string', description: 'Content-desc.' },
                resourceId: { type: 'string', description: 'Resource-id.' },
                targetTag: { type: 'string', description: 'testTag/id/desc selector.' },
                className: { type: 'string', description: 'Class substring.' },
                durationMs: { type: 'number', description: 'Duration ms for tap/swipe/pinch (65; 600 hold); not an input for "text". Direction-based fling ignores this value. Returned durationMs excludes the post-contact settle watch.' },
                x2: { type: 'number', description: 'End X.' },
                y2: { type: 'number', description: 'End Y.' },
                direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'in', 'out'], description: 'Cardinal finger-movement direction for swipe/fling/scroll (not viewport direction), or "in"/"out" for pinch.' },
                velocity: { type: 'string', enum: ['normal', 'fast'], description: 'normal|fast.' },
                curved: { type: 'boolean', description: 'Bezier path (false).' },
                arcFactor: { type: 'number', description: 'Arc -0.5..0.5 (0.15).' },
                centerX: { type: 'number', description: 'Pinch center X (0.5).' },
                centerY: { type: 'number', description: 'Pinch center Y (0.5).' },
                distance: { type: 'number', description: 'Pinch distance px.' },
                angleDegrees: { type: 'number', description: 'Pinch deg (45).' },
                startX: { type: 'number', description: 'Fling X.' },
                startY: { type: 'number', description: 'Fling Y.' },
                distanceFactor: { type: 'number', description: 'Fling factor.' },
                refreshRateHz: { type: 'number', description: 'Display Hz.' },
                settle: { type: 'boolean', description: 'Wait for settling (true). When false on flick, revealsContent is omitted.' },
                settleTimeoutMs: { type: 'number', description: 'Settle budget ms (1200); bounds when each new hierarchy dump may start.' },
                inspectFeedback: { type: 'boolean', description: 'Pre/post crop (false).' },
                radius: { type: 'number', description: 'Crop radius px (90).' },
                targetPackage: { type: 'string', description: 'Expected package.' },
                serial: { type: 'string', description: 'Device serial (FIFO).' },
              },
            },
          },
          {
            name: 'devgen_lite_input_keyboard',
            description: 'Type text, press hardware keys, or dismiss the keyboard on Android (use instead of adb shell input text/keyevent). For unlabeled coordinate-only fields, tap via devgen_lite_dispatch_gesture first and pass autoFocus: false. Not transactional: partial effects can remain on failure. settle:true (default) runs settle watch and returns Next Screen Elements.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                action: {
                  type: 'string',
                  enum: ['text', 'key', 'dismiss_keyboard'],
                  description: 'Action (inferred from keyCode/text if omitted).',
                },
                text: { type: 'string', description: 'Text to type. "%s"=space; tabs may drop; non-ASCII uses DevGenClip (API 34 + shell_v2). Targeted "text" defaults clearFirst:true.' },
                keyCode: { type: 'number', description: 'Keyevent code (4 BACK; 66 ENTER).' },
                autoFocus: { type: 'boolean', description: 'Focus selector before typing (true).' },
                clearFirst: { type: 'boolean', description: 'Clear field first.' },
                clearCount: { type: 'number', description: 'Clear backspaces (requires clearFirst:true).' },
                submit: { type: 'boolean', description: 'Send ENTER (false).' },
                dismissKeyboard: { type: 'boolean', description: 'Hide IME (true).' },
                verifyDelivery: { type: 'boolean', description: 'Verify typed text (true); false to skip the delivery-verification dump.' },
                targetLabel: { type: 'string', description: 'Focus text/desc/id selector.' },
                desc: { type: 'string', description: 'Focus content-desc.' },
                resourceId: { type: 'string', description: 'Focus resource-id.' },
                targetTag: { type: 'string', description: 'Focus testTag/id/desc selector.' },
                className: { type: 'string', description: 'Focus class substring.' },
                settle: { type: 'boolean', description: 'Wait for settling (true).' },
                settleTimeoutMs: { type: 'number', description: 'Settle budget ms (800); bounds when each new hierarchy dump may start.' },
                targetPackage: { type: 'string', description: 'Expected package.' },
                serial: { type: 'string', description: 'Device serial (FIFO).' },
              },
            },
          },
          {
            name: 'devgen_lite_inspect_screen',
            description: 'Read live Android UI tree, bounds, clickable/input selectors, scroll areas, keyboard state, and tags ([disabled], [checked], [selected], [hidden]) (use instead of adb shell uiautomator dump). Skip for visuals/WebViews — use devgen_lite_capture_screen instead. Does not verify visual appearance, navigation outcome or flagship UX standards. Consumes text tokens; coverage is incomplete. includeIcons adds unlabeled metadata (not recognition); trackLayoutShift samples displacement (not CLS).',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                includeIcons: { type: 'boolean', description: 'Include unlabeled clickable crops/metadata (default: false).' },
                allTexts: { type: 'boolean', description: 'Disable visible text cap (default: false).' },
                verbose: { type: 'boolean', description: 'Disable clickable/input/text caps (default: false).' },
                trackLayoutShift: { type: 'boolean', description: 'Sample layout displacement (default: false).' },
                sampleWindowMs: { type: 'number', description: 'Layout-shift window in ms (default: 600).' },
                targetPackage: { type: 'string', description: 'Target package (default: foreground app).' },
                fresh: { type: 'boolean', description: 'Bypass settled cache for live dump (default: false).' },
                forceFresh: { type: 'boolean', description: 'Alias for fresh.' },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
              },
            },
          },
          {
            name: 'devgen_lite_wait_for_change',
            description: 'Wait for Android UI settling and diff added/removed elements (zero image tokens). Skip after a settled devgen_lite_dispatch_gesture (settle: true, default); use after settle: false, key, or async UI changes.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                maxWaitMs: { type: 'number', description: 'Settle budget in ms (default: 1500); checked between dumps.' },
                timeoutMs: { type: 'number', description: 'Alias for maxWaitMs.' },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
              },
            },
          },
          {
            name: 'devgen_lite_capture_motion_reel',
            description: 'Capture Android animation/transition frames as a deterministic temporal motion reel contact sheet (use instead of adb shell screenrecord; zero heuristic trimming/cropping/dropping; multi-sheet spill). 2-step workflow: (1) Step 1 — always call WITHOUT crop (durationMs: 1200, frameCount: 12, optional triggerAction) to get clipId, overview PNG, telemetryUnionBounds, and raw YUV 16x16 telemetry; (2) Step 2 — re-call with clipId, crop (from telemetryUnionBounds), and timestampsMs[] (from active tMs rows) instead of intervalMs/startMs/endMs, which can snap to duplicate PTS on VFR clips. Tiles are not verified transition phases or settled state; treat isBlank: true factually.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                durationMs: {
                  type: 'number',
                  description: 'Duration in ms (default 1200, 1000-5000).',
                },
                frameCount: {
                  type: 'number',
                  description: 'Target uniform tiles (default 12, 2-30; spills across sheets instead of dropping frames).',
                },
                intervalMs: {
                  type: 'number',
                  description: 'Uniform gap in ms (16-500); derives up to 30 frames across startMs..endMs with zero silent dropping. VFR caveat: on VFR screenrecord clips, uniform targets can snap to the same encoded PTS and produce duplicate tiles (e.g., 0ms, 0ms, 0ms); prefer timestampsMs[] picked from Step 1 telemetry tMs values.',
                },
                maxPerSheet: {
                  type: 'number',
                  description: 'Optional max tiles per PNG sheet (1-30; spills across sheets when exceeded).',
                },
                timestampsMs: {
                  type: 'array',
                  items: { type: 'number' },
                  description: 'Primary Step 2 precision path: explicit 1-30 target timestamps in ms (sorted/deduped; pick actual encoded tMs values from Step 1 telemetry — dense on active deltas, sparse/omitted on static holds — to avoid VFR duplicate snaps; mutually exclusive with startMs, endMs, intervalMs, frameCount).',
                },
                tileMaxDim: {
                  type: 'number',
                  description: 'Tile max px (default: 720, 120-1080).',
                },
                crop: {
                  type: 'object',
                  description: 'Physical-pixel crop {x,y,width,height}. Step 2 only (pass with clipId, derived from Step 1 telemetryUnionBounds): do NOT pass on Step 1, or expanding menus, sheets, and ripples will be clipped.',
                  additionalProperties: false,
                  required: ['x', 'y', 'width', 'height'],
                  properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                  },
                },
                clipId: {
                  type: 'string',
                  description: 'Cached clip ID from Step 1 to re-slice without re-recording.',
                },
                startMs: {
                  type: 'number',
                  description: 'Video-absolute window start in ms (prefer timestampsMs[] on Step 2 to avoid VFR duplicate snaps).',
                },
                endMs: {
                  type: 'number',
                  description: 'Video-absolute window end in ms (prefer timestampsMs[] on Step 2 to avoid VFR duplicate snaps).',
                },
                triggerAction: {
                  type: 'object',
                  description: 'Optional input fired during capture.',
                  oneOf: [
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['type', 'x', 'y'],
                      properties: {
                        type: { type: 'string', const: 'tap' },
                        x: { type: 'number' },
                        y: { type: 'number' },
                      },
                    },
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['type', 'x1', 'y1', 'x2', 'y2'],
                      properties: {
                        type: { type: 'string', const: 'swipe' },
                        x1: { type: 'number' },
                        y1: { type: 'number' },
                        x2: { type: 'number' },
                        y2: { type: 'number' },
                        durationMs: { type: 'number' },
                      },
                    },
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['type', 'keycode'],
                      properties: {
                        type: { type: 'string', const: 'key' },
                        keycode: { anyOf: [{ type: 'number' }, { type: 'string' }] },
                      },
                    },
                  ],
                },
                triggerDelayMs: {
                  type: 'number',
                  description: 'Delay before triggerAction in ms (default 300, 100-1000).',
                },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
              },
            },
          },
          {
            name: 'devgen_lite_extract_motion_physics',
            description: 'Measure numeric pixel-change % timeline after an interaction without image tokens (host clock only; no easing/spring recovery). Use devgen_lite_capture_motion_reel for visual frames. Sampling starts after gesture completion; final frame is not verified settled. Reports isBlank factually.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetText: { type: 'string', description: 'Target element text.' },
                targetDesc: { type: 'string', description: 'Target content-desc.' },
                targetResourceId: { type: 'string', description: 'Target resource-id.' },
                x: { type: 'number', description: 'Target X (0-1 or px).' },
                y: { type: 'number', description: 'Target Y (0-1 or px).' },
                action: { type: 'string', enum: ['tap', 'swipe', 'none'], description: 'Pre-sample action (default: "tap"; "none" skips interaction).' },
                swipeDirection: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Swipe direction when action is "swipe".' },
                sampleWindowMs: { type: 'number', description: 'Window in ms, clamped 250-1500 (default: 600).' },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
              },
            },
          },
          {
            name: 'devgen_lite_get_app_telemetry',
            description: 'Read Android RAM (MB), CPU %, frames/jank, and optional cold/warm launch latency (use instead of adb shell dumpsys). Missing metrics report as not measured, never 0.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetPackage: { type: 'string', description: 'Target package (default: foreground app).' },
                packageName: { type: 'string', description: 'Alias for targetPackage.' },
                package: { type: 'string', description: 'Alias for targetPackage.' },
                measureLaunchSpeed: { type: 'boolean', description: 'Measure cold/warm launch via am start -W (force-stops app).' },
                iterations: { type: 'number', description: 'Launch iterations (default: 2; clamped 1-3).' },
                serial: { type: 'string', description: 'Device serial (FIFO per serial).' },
              },
            },
          },
        ],
      };
    });

    // Prompts Handlers
    this.server.setRequestHandler(ListPromptsRequestSchema, async () => {
      return {
        prompts: [
          {
            name: 'devgen_lite_hardware_instrument',
            title: 'DevGen Lite Hardware Instrument Guidelines',
            description: 'Guidance for Android observation and interaction, motion evidence limits, and telemetry bounds. Does not certify UX quality, action outcomes or latency.',
          },
        ],
      };
    });

    this.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      if (request.params.name === 'devgen_lite_hardware_instrument' || request.params.name === 'devgen_hardware_instrument') {
        return {
          description: 'DevGen Lite Hardware Instrument Guidelines',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${DEVGEN_SERVER_INSTRUCTIONS}\n\n${OPERATIONAL_GUIDANCE}`,
              },
            },
          ],
        };
      }
      throw new Error(`Prompt '${request.params.name}' not found.`);
    });

    // 2. Handle Tool Invocations
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args = {} } = request.params;
      const toolStartTime = Date.now();
      let resolvedSerialForLog: string | undefined;

      try {
        const canonicalName = resolveAdmittedToolName(name);
        if (!canonicalName) {
          throw new Error(`Unknown DevGen Lite MCP tool: ${name}`);
        }

        const argsRecord = (args ?? {}) as Record<string, unknown>;
        const allowedProps = TOOL_ALLOWED_PROPERTIES[canonicalName] ?? (
          canonicalName === 'devgen_lite_input_text'
            ? TOOL_ALLOWED_PROPERTIES['devgen_lite_input_keyboard']
            : (INTERNAL_DISPATCH_TARGETS as readonly string[]).includes(canonicalName)
              ? TOOL_ALLOWED_PROPERTIES['devgen_lite_dispatch_gesture']
              : undefined
        );
        if (allowedProps) {
          for (const key of Object.keys(argsRecord)) {
            if (!allowedProps.has(key)) {
              throw new Error(`Invalid argument "${key}" for tool "${name}". This tool does not accept "${key}".`);
            }
          }
        }
        if ((canonicalName === 'devgen_lite_capture_screen' || canonicalName === 'devgen_lite_capture_motion_reel') && argsRecord.crop && typeof argsRecord.crop === 'object') {
          const allowedCrop = new Set(['x', 'y', 'width', 'height']);
          for (const k of Object.keys(argsRecord.crop as Record<string, unknown>)) {
            if (!allowedCrop.has(k)) {
              throw new Error(`Invalid property "${k}" in crop box for tool "${name}".`);
            }
          }
        }
        const rawSerial = typeof argsRecord.serial === 'string' && argsRecord.serial.trim().length > 0
          ? argsRecord.serial.trim()
          : undefined;
        if (rawSerial !== undefined) {
          argsRecord.serial = rawSerial;
        }
        const targetSerial = rawSerial ?? (
          this.bridge?.resolveActiveSerial
            ? await this.bridge.resolveActiveSerial(undefined)
            : 'default'
        );
        resolvedSerialForLog = targetSerial !== 'default' ? targetSerial : undefined;

        const result = await this.serializeForDevice(targetSerial, async () => {
          const touch = await handleTouchTool(this, canonicalName, argsRecord, extra?.signal);
          if (touch) return touch;

          const vision = await handleVisionTool(this, canonicalName, argsRecord, extra?.signal);
          if (vision) return vision;

          const motion = await handleMotionTool(this, canonicalName, argsRecord, extra?.signal);
          if (motion) return motion;

          const telemetry = await handleTelemetryTool(this, canonicalName, argsRecord, extra?.signal);
          if (telemetry) return telemetry;

          throw new Error(`Unknown DevGen Lite MCP tool: ${name}`);
        }, extra?.signal);

      const latencyMs = Date.now() - toolStartTime;
      const slowThreshold = computeSlowToolThreshold(name, argsRecord);
      if (latencyMs > slowThreshold) {
        FrictionLogger.record({
          timestamp: new Date().toISOString(),
          toolName: name,
          errorMessage: `Execution latency spike: tool completed in ${latencyMs}ms (threshold: ${slowThreshold}ms)`,
          type: 'LATENCY_SPIKE',
          targetPackage: resolveDiagnosticTargetPackage(argsRecord),
          serial: typeof args?.serial === 'string' ? (args.serial as string) : (targetSerial !== 'default' ? targetSerial : undefined),
          latencyMs,
          argsSummary: FrictionLogger.sanitizeArgs(argsRecord),
        });
      }

      return result;
    } catch (err: unknown) {
      const errorMessage = FrictionLogger.sanitizeError(err instanceof Error ? err.message : String(err), args as Record<string, unknown>);
      const latencyMs = Date.now() - toolStartTime;
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: name,
        errorMessage,
        type: 'ERROR',
        targetPackage: resolveDiagnosticTargetPackage(args),
        serial: typeof args?.serial === 'string' && args.serial.trim().length > 0
          ? args.serial.trim()
          : resolvedSerialForLog,
        latencyMs,
        argsSummary: FrictionLogger.sanitizeArgs(args as Record<string, unknown>),
      });
      return {
        content: [
          {
            type: 'text',
            text: `❌ Tool execution failed: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  });
  }

  /**
   * Resolves the target package for a tool invocation from the explicit parameter only. An unnamed
   * package stays unnamed so callers fall back to the live foreground app rather than a remembered one.
   */
  public resolveTargetPackage(explicitPackage: unknown): string | undefined {
    if (typeof explicitPackage !== 'string') return undefined;
    const trimmed = explicitPackage.trim();
    if (trimmed.length === 0) return undefined;
    assertSafePackageName(trimmed);
    return trimmed;
  }

  /**
   * Instances built from `Object.create(DevGenLiteMcpServer.prototype)`, which the test seams use to
   * bypass hardware construction, never run the constructor, so maps may be uninitialized.
   */
  public getDeviceQueues(): Map<string, Promise<unknown>> {
    if (!this.deviceQueues) {
      this.deviceQueues = new Map();
    }
    return this.deviceQueues;
  }

  /**
   * Serializes operations targeting the same device serial to guarantee FIFO execution
   * and prevent race conditions or physical touch command interleaving on the hardware.
   * Operations targeting distinct device serials execute concurrently.
   */
  public serializeForDevice<T>(serial: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('Queued device operation aborted before enqueue'));
    }
    const queues = this.getDeviceQueues();
    const currentQueue = queues.get(serial) ?? Promise.resolve();

    const runTask = currentQueue
      .catch(() => {})
      .then(async () => {
        if (signal?.aborted) {
          throw createAbortError('Queued device operation aborted before execution');
        }
        return await task();
      });

    const cleanupTask = runTask
      .catch(() => {})
      .finally(() => {
        if (queues.get(serial) === cleanupTask) {
          queues.delete(serial);
        }
      });

    queues.set(serial, cleanupTask);

    return runTask;
  }

  /**
   * Instances built from `Object.create(DevGenLiteMcpServer.prototype)`, which the test seams use to
   * bypass hardware construction, never run the constructor, so the freshness map may be uninitialized.
   */
  public getFreshnessMap(): Map<string, { context: ScreenContext; timestamp: number }> {
    if (!this.settledFreshnessMap) {
      this.settledFreshnessMap = new Map();
    }
    return this.settledFreshnessMap;
  }

  public recordSettledFreshness(serial: string, context: ScreenContext): void {
    if (context.settled === true && context.consistent === true && context.xml) {
      this.getFreshnessMap().set(serial, {
        context,
        timestamp: Date.now(),
      });
    }
  }

  public invalidateSettledFreshness(serial: string): void {
    this.getFreshnessMap().delete(serial);
  }

  public pruneDeviceCaches(activeSerials: ReadonlySet<string> | null): void {
    if (activeSerials === null) {
      this.settledFreshnessMap?.clear();
      this.lastScreenVisualHash?.clear();
      return;
    }
    if (this.settledFreshnessMap) {
      for (const serial of this.settledFreshnessMap.keys()) {
        if (!activeSerials.has(serial)) {
          this.settledFreshnessMap.delete(serial);
        }
      }
    }
    if (this.lastScreenVisualHash) {
      for (const serial of this.lastScreenVisualHash.keys()) {
        if (!activeSerials.has(serial)) {
          this.lastScreenVisualHash.delete(serial);
        }
      }
    }
  }

  public getSettledFreshness(serial: string, targetPackage?: string): ScreenContext | undefined {
    const map = this.getFreshnessMap();
    const entry = map.get(serial);
    if (!entry) return undefined;
    if (Date.now() - entry.timestamp > DevGenLiteMcpServer.FRESHNESS_WINDOW_MS) {
      map.delete(serial);
      return undefined;
    }
    if (targetPackage && entry.context.foregroundPackage !== targetPackage) {
      map.delete(serial);
      return undefined;
    }
    return entry.context;
  }

  /**
   * Reuses a recent settled read for the same device and package; coordinate baselines may request a
   * single un-settled reading. The returned context carries its provenance so a reused tree is never
   * presented as a fresh dump of the screen a contact was aimed with.
   */
  public async readInteractionSource(serial: string, targetPackage?: string, requireSettled = true): Promise<ScreenContext | undefined> {
    const fresh = this.getSettledFreshness(serial, targetPackage);
    if (fresh) {
      return { ...fresh, readProvenance: 'REUSED_SETTLED_READ' };
    }
    const read = await this.bridge.readScreenContext(serial, { settle: requireSettled }).catch((err: unknown) => {
      if (err instanceof DexDeploymentError || isAbortError(err)) {
        throw err;
      }
      return undefined;
    });
    if (read && read.settled === true && read.consistent === true) {
      this.recordSettledFreshness(serial, read);
    }
    return read ? { ...read, readProvenance: 'LIVE_READ' } : undefined;
  }

  public async observeContactOutcome(
    serial: string,
    options: {
      baselineXml?: string;
      initialDumpSource?: HierarchyDumpSource;
      initialSnapshot?: HierarchySnapshot;
      redactValues?: readonly string[];
      targetPackage?: string;
      settleTimeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<ContactObservation> {
    const observation: ContactObservation = { settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null };

    const postContext = await this.bridge
      .readScreenContext(serial, {
        settle: true,
        changedSince: options.baselineXml,
        ...(options.initialDumpSource !== undefined ? { initialDumpSource: options.initialDumpSource } : {}),
        initialSnapshot: options.initialSnapshot,
        redactValues: options.redactValues,
        maxWaitMs: options.settleTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      .catch((err: unknown) => {
        if (err instanceof DexDeploymentError || isAbortError(err)) {
          throw err;
        }
        return undefined;
      });

    if (!postContext) {
      // The post-contact read could not be taken. The window probe is a separate read of its own, so
      // ask it directly instead of guessing at a foreground app the hierarchy read never reported.
      observation.driftAlert = await this.checkInteractionHealth(serial, options.targetPackage);
      return observation;
    }

    if (postContext.settled === true && postContext.consistent === true) {
      this.recordSettledFreshness(serial, postContext);
    }

    observation.settleNote = describeContactSettle(postContext);
    observation.postReadProblem = describeScreenRead(postContext);
    observation.postContext = postContext;

    if (options.targetPackage) {
      observation.driftAlert = formatDriftAlert(
        { packageName: postContext.foregroundPackage, activityName: postContext.foregroundActivity },
        options.targetPackage
      );
    }

    const effectivePackage = postContext.consistent ? postContext.foregroundPackage : undefined;
    observation.anomaly = await SubconsciousAnomalyRadar.inspectCrash(
      this.bridge,
      serial,
      effectivePackage
    );

    if (observation.anomaly?.type === 'APP_CRASH_OR_ANR') {
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: 'subconscious_radar_anomaly',
        errorMessage: observation.anomaly.summary,
        type: 'APP_CRASH',
        targetPackage: effectivePackage,
        serial,
        details: observation.anomaly.details,
      });
    }

    return observation;
  }

  /**
   * Evaluates post-interaction device health: concurrently checks for window drift and silent Android OS crashes/ANRs.
   * If a crash or ANR is trapped in logcat, emits a redacted 'APP_CRASH' diagnostic to stderr and appends
   * a formatted radar alert so Antigravity IDE is alerted immediately.
   */
  public async checkInteractionHealth(
    serial: string,
    targetPackage?: string,
    knownFocused?: { packageName: string; activityName: string }
  ): Promise<string> {
    let effectiveTarget = targetPackage;
    let focused = knownFocused?.packageName ? knownFocused : { packageName: '', activityName: '' };

    if (!effectiveTarget && !focused.packageName) {
      focused = await this.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' }));
      effectiveTarget = focused.packageName || undefined;
    }

    const [resolvedFocused, crash] = await Promise.all([
      focused.packageName
        ? Promise.resolve(focused)
        : effectiveTarget
        ? this.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' }))
        : Promise.resolve({ packageName: '', activityName: '' }),
      effectiveTarget
        ? SubconsciousAnomalyRadar.inspectCrash(this.bridge, serial, effectiveTarget).catch(() => null)
        : Promise.resolve(null),
    ]);

    let crashAlert = '';
    if (crash) {
      crashAlert = formatRadarAlert(crash);
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: 'gesture_crash_watchdog',
        errorMessage: crash.summary,
        type: 'APP_CRASH',
        targetPackage: effectiveTarget,
        serial,
        details: crash.details,
      });
    }

    const driftAlert = effectiveTarget ? formatDriftAlert(resolvedFocused, effectiveTarget) : '';
    return driftAlert + crashAlert;
  }


  /**
   * Start the MCP server using standard Stdio transport
   */
  async start() {
    // A stdio server's lifeline is its stdin: when the IDE closes it there is nothing left to serve, so the
    // process simply ends. Shutting DevGen Lite off is not a reason to touch the device; closing what a session
    // opened is the caller's instruction, given to a tool while the session is still alive.
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('close', () => process.exit(0));
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('DevGen Lite MCP Server is running over Stdio transport.');
  }
}
