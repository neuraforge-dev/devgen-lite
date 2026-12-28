import type { PNG } from 'pngjs';

export interface DownscaleOptions {
  /** Scaling factor between 0.05 and 1.0 (e.g. 0.5 for 50% scale) */
  scale?: number;
  /** Maximum width or height in pixels; preserves aspect ratio */
  maxDimension?: number;
  /** Integer divisor factor (e.g. 2 for half size); for backward compatibility */
  factor?: number;
}

export interface CachedScreenVisual {
  /** Truncated SHA-256 hex digest of the final (post-downscale) PNG buffer */
  hash: string;
  /** Host epoch ms when this entry was recorded */
  timestamp: number;
  /** Truncated SHA-256 hex digest of the raw PNG buffer from screencap */
  rawHash?: string;
  /** Key encoding the effective scale/maxDimension parameters used for this entry */
  scaleKey?: string;
  /** Blank-frame flag recorded during the last full decode */
  isBlank?: boolean;
  /** Returned image width recorded during the last full decode */
  width?: number;
  /** Returned image height recorded during the last full decode */
  height?: number;
  /** Returned PNG byte length recorded during the last full decode */
  byteLength?: number;
}

export interface CapturedFrame {
  /** Raw binary PNG buffer */
  buffer: Buffer;
  /** Base64-encoded string representation (ready for multimodal AI) */
  base64: string;
  /** Width in pixels parsed from PNG IHDR chunk (or downscaled width) */
  width: number;
  /** Height in pixels parsed from PNG IHDR chunk (or downscaled height) */
  height: number;
  /** Original physical display width before downscaling; present only when the frame was resampled */
  originalWidth?: number;
  /** Original physical display height before downscaling; present only when the frame was resampled */
  originalHeight?: number;
  /**
   * Downscale factor the resampler actually sampled with, exact and never rounded (a 0.375 request
   * reads 0.375; a maxDimension bound reads the ratio it derived, e.g. 0.4444444444444444 for 1280
   * on a 2880 px edge). Always present: a frame that was not resampled reports 1.0, and only that
   * unsampled frame carries no originalWidth or originalHeight.
   */
  scale: number;
  /** Screen orientation determined from dimensions */
  orientation: 'portrait' | 'landscape';
  /** Aspect ratio of the frame (width / height, rounded to 2 decimal places) */
  aspectRatio: number;
  /** Total payload size in bytes */
  byteLength: number;
  /** Time taken to capture from device in milliseconds */
  latencyMs: number;
  /** Host time after frame processing; not a device render timestamp. */
  timestamp: number;
  /** Host start of the successful raw capture request; excludes any failed attempt. */
  captureStartedAt?: number;
  /** Host completion of the successful raw capture response, before PNG processing. */
  captureCompletedAt?: number;
  /** Whether the frame is detected as completely blank/black (e.g. FLAG_SECURE window or display off) */
  isBlank?: boolean;
  /** Truncated SHA-256 hex digest of the raw PNG buffer returned by screencap */
  rawHash?: string;
  /** True when a matching rawHashMatch allowed skipping PNG decode, resize, blank scan, and re-encode */
  shortCircuited?: boolean;
  /** Already-decoded PNG instance, populated only when includeDecodedPng is true */
  decodedPng?: PNG;
}

export interface CaptureOptions {
  /** Optional target device serial */
  serial?: string;
  /** If true, checks whether the captured frame contains purely blank/black pixels */
  checkBlank?: boolean;
  /** Optional downscale ratio (between 0.05 and 1.0, e.g. 0.5 for 50% scale) */
  scale?: number;
  /** Optional maximum dimension in pixels (e.g. 1280); preserves aspect ratio */
  maxDimension?: number;
  /** If true, skips Base64 serialization on full frame to optimize memory/CPU when only binary buffer is needed (e.g. for ROI crop) */
  skipBase64?: boolean;
  /** Optional previous raw PNG hash; when matched after IHDR validation, skips decode/resize/blank-check */
  rawHashMatch?: string;
  /** Optional internal hint to attach the decoded PNG object on CapturedFrame (avoids redundant re-decode) */
  includeDecodedPng?: boolean;
  /** Optional AbortSignal for cancelling the underlying capture */
  signal?: AbortSignal;
}

export interface RegionCaptureOptions {
  /** Optional target device serial */
  serial?: string;
  /** X coordinate of top-left corner */
  x: number;
  /** Y coordinate of top-left corner */
  y: number;
  /** Width of the target region in pixels */
  width: number;
  /** Height of the target region in pixels */
  height: number;
  /** Optional pre-captured frame (PNG or Buffer) to avoid redundant device screencap round-trips */
  sourceFrame?: PNG | Buffer;
  /** Optional AbortSignal for cancelling the underlying capture */
  signal?: AbortSignal;
}

export interface CroppedFrame {
  /** Raw binary PNG buffer of cropped area */
  buffer: Buffer;
  /** Base64-encoded string representation */
  base64: string;
  /** Width of cropped region in pixels */
  width: number;
  /** Height of cropped region in pixels */
  height: number;
  /** Aspect ratio of cropped region (width / height, rounded to 2 decimal places) */
  aspectRatio: number;
  /** Crop bounding box used */
  region: { x: number; y: number; width: number; height: number };
  /** Payload size in bytes */
  byteLength: number;
  /** Latency in milliseconds */
  latencyMs: number;
  /** Timestamp */
  timestamp: number;
  /** Total physical screen width before cropping */
  screenWidth?: number;
  /** Total physical screen height before cropping */
  screenHeight?: number;
  /** Whether the cropped region is detected as completely blank/black (e.g. FLAG_SECURE window or display off) */
  isBlank?: boolean;
  /** Parsed PNGjs object to allow zero-copy direct comparison without re-decoding */
  png?: PNG;
}

export interface TouchFeedbackResult {
  /** Whether visual feedback/ripple/state change was registered at touch site */
  feedbackDetected: boolean;
  /** Percentage of pixels changed in touch micro-region (0.0 to 100.0) */
  diffPercent: number;
  /** Absolute coordinates touched */
  coordinate: { x: number; y: number };
  /** Pre-tap micro-crop (Base64) */
  preBase64: string;
  /** Post-tap micro-crop capturing ripple / feedback (Base64) */
  postBase64: string;
  /** Latency in milliseconds */
  latencyMs: number;
}

export type MotionTriggerAction =
  | { type: 'tap'; x: number; y: number }
  | { type: 'swipe'; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: 'key'; keycode: string | number };

export interface MotionTriggerResult {
  /** Validated trigger action that was dispatched */
  action: MotionTriggerAction;
  /** Host ms offset from screenrecord spawn */
  offsetMs: number;
  /** Execution duration of the trigger shell command in ms */
  latencyMs: number;
  /** Explicit provenance confirming timing is host-side ADB dispatch, not on-device video timestamps */
  timingSource: 'host_adb_dispatch';
  /** Reference origin that offsetMs is measured from */
  offsetReference: 'screenrecord_spawn';
}

export interface MotionReelCrop {
  /** Crop top-left X coordinate in physical screen pixels */
  x: number;
  /** Crop top-left Y coordinate in physical screen pixels */
  y: number;
  /** Crop width in physical screen pixels */
  width: number;
  /** Crop height in physical screen pixels */
  height: number;
}

export interface MotionTelemetryGrid {
  /** Number of horizontal grid cells */
  cols: number;
  /** Number of vertical grid cells */
  rows: number;
  /** Coordinate space for tuple [x,y,w,h] and telemetryUnionBounds */
  coordSpace: 'recording' | 'physical';
  /** Fixed block-delta bucket used to include a block in bounding boxes */
  boundsMinBlockDelta: number;
  /** YUV planes included in signed block-mean deltas */
  planes: 'YUV';
}

export interface MotionReelOptions {
  /** Target device serial */
  serial?: string;
  /** Recording duration in ms (default 1200, clamped 1000..5000; converted to --time-limit seconds). */
  durationMs?: number;
  /** Number of uniform tiles to extract (default: 12, clamped 2..30; spills across sheets when needed). */
  frameCount?: number;
  /** Maximum tile width or height in px (default: 720, clamped to 120..1080) */
  tileMaxDim?: number;
  /** Optional sampling interval in ms (clamped 16..500); derives uniform frame count (up to 30, zero silent dropping). */
  intervalMs?: number;
  /** Optional max tiles per PNG sheet (1..30; spills across sheets when exceeded). */
  maxPerSheet?: number;
  /** Optional explicit 1..30 target timestamps in ms (mutually exclusive with startMs/endMs/intervalMs/frameCount). */
  timestampsMs?: number[];
  /** Internal toggle to emit raw YUV 16x16 telemetry tuples (defaults to true on fresh captures, false on clipId reuse). */
  emitTelemetry?: boolean;
  /** Optional crop region in physical screen pixels (scaled to recording dimensions). */
  crop?: MotionReelCrop;
  /** Optional cached clip ID from a prior capture to re-slice without re-recording */
  clipId?: string;
  /** Optional explicit window start in ms (video-absolute) */
  startMs?: number;
  /** Optional explicit window end in ms (video-absolute) */
  endMs?: number;
  /** Optional synchronized input trigger fired while screenrecord is active */
  triggerAction?: MotionTriggerAction;
  /** Optional delay in ms before firing triggerAction (default 300, clamped 100..1000) */
  triggerDelayMs?: number;
  /** Optional AbortSignal for cancelling the motion reel capture */
  signal?: AbortSignal;
}

export interface ContactSheetFrameMetadata {
  /** Zero-based frame position index inside the contact sheet */
  index: number;
  /** Zero-based sheet index when output splits across multiple PNGs */
  sheetIndex?: number;
  /** Zero-based grid row index */
  row: number;
  /** Zero-based grid column index */
  col: number;
  /** Requested timestamp in ms within the recorded MP4 */
  requestedMs: number;
  /** Actual decoded frame presentation timestamp in ms (null when unavailable in retriever_fallback). */
  actualPtsMs?: number | null;
  /** True when sampled pixels in this tile are near-black or uniform */
  isBlank: boolean;
  /** True when OPTION_CLOSEST returned null and DevGenSlice fell back to OPTION_CLOSEST_SYNC */
  usedSyncFallback: boolean;
  /** True when this tile is pixel-identical to the previous tile */
  isDuplicateOfPrevious: boolean;
  /** Earliest prior frame index with identical unscaled decoded PTS/YUV hash, or null if unique */
  exactDuplicateOf?: number | null;
}

export interface ContactSheetMetadata {
  /** Zero-based sheet index */
  index: number;
  /** Contact sheet grid column count */
  gridCols: number;
  /** Contact sheet grid row count */
  gridRows: number;
  /** Contact sheet PNG width in pixels */
  sheetWidth: number;
  /** Contact sheet PNG height in pixels */
  sheetHeight: number;
  /** Global index of the first frame in this sheet */
  frameStart: number;
  /** Number of tiles in this sheet */
  frameCount: number;
  /** PNG payload size in bytes */
  byteLength: number;
  /** Base64-encoded PNG data for this sheet */
  base64: string;
}

export interface HighFpsMotionReelResult {
  mode: 'high_fps';
  /** Decoder engine used by DevGenSlice */
  decodeEngine?: 'mediacodec' | 'retriever_fallback';
  /** Cached on-device clip ID for subsequent surgical re-slicing */
  clipId?: string;
  /** True when sliced directly from an existing cached clipId without re-recording */
  reusedClip?: boolean;
  /** Count of duplicate timestamps removed when normalizing caller-supplied timestampsMs */
  dedupedInputCount?: number;
  /** Orientation-aware physical display resolution in px (coordinate space for caller crop). */
  physicalSize?: { width: number; height: number };
  /** Scaled recording resolution passed to screenrecord */
  recordingSize: { width: number; height: number };
  /** Video duration reported by decoder in ms */
  videoDurationMs: number;
  /** Capture/derived frame rate, or null when unavailable. */
  fps?: number | null;
  /** Number of tiles extracted across all contact sheets */
  frameCount: number;
  /** Number of contact-sheet PNG images emitted */
  emittedImageCount: number;
  /** Average gap in ms between extracted frames */
  effectiveIntervalMs?: number;
  /** Sampled window start/end in ms (video-absolute). */
  activeWindowStartMs?: number;
  activeWindowEndMs?: number;
  /** Effective crop rectangle in recorded video pixel coordinates, when crop was supplied */
  effectiveCrop?: MotionReelCrop;
  /** First contact sheet grid column count (backward-compatible) */
  gridCols: number;
  /** First contact sheet grid row count (backward-compatible) */
  gridRows: number;
  /** First contact sheet PNG width in pixels (backward-compatible) */
  sheetWidth: number;
  /** First contact sheet PNG height in pixels (backward-compatible) */
  sheetHeight: number;
  /** Individual tile width in pixels */
  tileWidth: number;
  /** Individual tile height in pixels */
  tileHeight: number;
  /** Count of tiles that fell back to OPTION_CLOSEST_SYNC */
  syncFallbackCount: number;
  /** Count of tiles pixel-identical to their previous tile */
  duplicateFrameCount: number;
  /** Total PNG payload size in bytes across all emitted sheets */
  byteLength: number;
  /** Total host wall-clock duration of the high_fps capture pipeline in ms */
  totalDurationMs: number;
  /** Schema describing each row inside telemetry */
  telemetrySchema?: string[];
  /** Grid configuration and coordinate space for raw YUV telemetry */
  telemetryGrid?: MotionTelemetryGrid;
  /** Union bounding box across all changed blocks (scaled to physicalSize when available), or null */
  telemetryUnionBounds?: MotionReelCrop | null;
  /** Raw per-frame YUV 16x16 delta tuples emitted during single-pass Step 1 MediaCodec scan */
  telemetry?: number[][];
  /** Base64-encoded first contact sheet PNG (backward-compatible) */
  base64: string;
  /** All emitted contact sheets (multi-sheet spill when single-sheet crispness/pixel ceiling is exceeded) */
  sheets?: ContactSheetMetadata[];
  /** Per-tile grid metadata returned by DevGenSlice */
  frames: ContactSheetFrameMetadata[];
  /** Factual notice when screenrecord reported 0ms video duration (typically static screen) */
  zeroDurationNotice?: string;
  /** Synchronized trigger timing evidence when triggerAction was supplied */
  triggerResult?: MotionTriggerResult;
}

export interface UnlabeledIcon {
  /** Sequential index */
  index: number;
  /** Tap center point */
  center: { x: number; y: number };
  /** Exact element bounds */
  bounds: { left: number; top: number; right: number; bottom: number };
  /** Android widget class name (e.g. android.widget.ImageView) */
  className: string;
  /** Resource-id if present */
  resourceId?: string;
  /** Micro-crop PNG base64 */
  base64: string;
  /** Micro-crop dimensions */
  width: number;
  height: number;
}

export interface VisualIconInspectionResult {
  /** Total unlabeled clickable elements identified */
  totalFound: number;
  /** List of extracted icon crops */
  icons: UnlabeledIcon[];
  /** Latency in milliseconds */
  latencyMs: number;
}

export interface LayoutShiftItem {
  /** Label, text, or resource-id of the shifted element */
  label: string;
  /** Initial center coordinates */
  from: { x: number; y: number };
  /** Displaced center coordinates */
  to: { x: number; y: number };
  /** Absolute shift distance in pixels */
  shiftPx: number;
  /** Primary shift direction */
  direction: 'down' | 'up' | 'left' | 'right';
}

export interface LayoutShiftResult {
  /** Whether any significant layout shift / jumping was detected */
  hasLayoutShift: boolean;
  /** Maximum shift distance observed on any single element in px */
  maxShiftPx: number;
  /** Number of shifted interactive/visible elements */
  shiftedCount: number;
  /** Risk classification for accidental clicks */
  risk: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  /** List of shifted items */
  shifts: LayoutShiftItem[];
  /** Sampling duration in ms */
  sampleWindowMs: number;
  /** Detection modality used: structural XML hierarchy or optical framebuffer fallback */
  detectionMode?: 'SEMANTIC_HIERARCHY' | 'OPTICAL_CANVAS';
  /** Optical pixel deviation percentage if optical analysis was performed */
  pixelDiffPercent?: number;
}

export interface ScrollHorizonContainer {
  /** Sequential index */
  index: number;
  /** Android widget class name */
  className: string;
  /** Resource-id if present */
  resourceId?: string;
  /** Bounding box of the scrollable container */
  bounds: { left: number; top: number; right: number; bottom: number };
  /** Center point */
  center: { x: number; y: number };
  /** Primary scrolling axis */
  orientation: 'vertical' | 'horizontal';
  /** Approximate number of visible child items currently inside this container */
  childCount: number;
  /** Actionable touch suggestion to reveal unseen items */
  suggestedAction: string;
}

export interface ScrollHorizonResult {
  /** Whether any scrollable container is present on screen */
  hasScrollableContent: boolean;
  /** Number of detected scrollable containers */
  totalContainers: number;
  /** List of scrollable containers */
  containers: ScrollHorizonContainer[];
}

export interface MotionSamplePoint {
  timestampMs: number;
  /** Percentage of changed pixels relative to the baseline frame, not displacement in pixels; absent when unavailable. */
  pixelDeviation?: number;
}

/** Host-side collection evidence; no device render timestamps or physical displacement are measured. */
export interface MotionTemporalEvidence {
  clock: 'HOST_WALL_CLOCK_MS';
  originAt: number;
  requestedSampleWindowMs: number;
  appliedSampleWindowMs: number;
  samplingStartedOffsetMs: number;
  observedSamplingDurationMs: number;
  action: 'tap' | 'swipe' | 'none';
  interaction?: { startedOffsetMs: number; completedOffsetMs: number };
  captures: Array<{
    stage: 'BASELINE' | 'INTERMEDIATE' | 'LAST';
    requestStartedOffsetMs: number;
    responseCompletedOffsetMs: number;
    rawCaptureStartedOffsetMs?: number;
    rawCaptureCompletedOffsetMs?: number;
    isBlank?: boolean;
  }>;
  pixelDifferences: Array<{ captureIndex: number; changedPixelPercent: number }>;
  classification: 'CHANGE_SAMPLED' | 'NO_CHANGE_SAMPLED';
  settledState: 'NOT_VERIFIED';
  blankFrameCount?: number;
  limitations: string[];
}

export interface MotionPhysicsProfile {
  /** Observed host wall-clock duration from sampling start to final capture in ms. */
  durationMs: number;
  /** Number of intermediate frames actually compared inside the sampling window. */
  sampledFrames: number;
  /** Applied scheduling window after clamping; capture latency can extend the actual observation. */
  sampleWindowMs: number;
  /** Element that was actually interacted with, as reported by the live UI hierarchy (absent when no action was requested). */
  interactionTarget?: string;
  samplePoints: MotionSamplePoint[];
  summary: string;
  /** Absent for legacy profiles; absence must not establish capture timing or settling. */
  temporalEvidence?: MotionTemporalEvidence;
}

export interface MotionPhysicsOptions {
  targetText?: string;
  targetDesc?: string;
  targetResourceId?: string;
  x?: number;
  y?: number;
  action?: 'tap' | 'swipe' | 'none';
  swipeDirection?: 'up' | 'down' | 'left' | 'right';
  /** Sampling window in ms; clamped to the engine's 250-1500ms bounds, and the window actually applied is reported in the profile */
  sampleWindowMs?: number;
  serial?: string;
  /** Optional AbortSignal for cancelling motion sampling */
  signal?: AbortSignal;
}


