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

export interface MotionKeyframe {
  /** Zero-based burst position index */
  index: number;
  /** Positional stage label ('start' | 'mid' | 'settled' for 3 frames; 'frame_<n>' for other intermediate frames) */
  stage: string;
  /** Host epoch ms timestamp recorded before Base64 encoding */
  timestampMs: number;
  /** Frame offset relative to frame 0 timestampMs in ms (frame 0 = 0) */
  offsetMs: number;
  /** Delta from previous frame timestampMs in ms (frame 0 = 0) */
  intervalMs: number;
  /** Raw device screencap latency in ms */
  latencyMs: number;
  /** PNG payload size in bytes */
  byteLength: number;
  /** Downscaled Base64 image (empty string when isDuplicateOfPrevious is true) */
  base64: string;
  /** Frame dimensions */
  width: number;
  height: number;
  /** Whether the frame is detected as completely blank/black (e.g. FLAG_SECURE window or display off) */
  isBlank: boolean;
  /** True when consecutive frame content matched the previous frame and the image block is omitted */
  isDuplicateOfPrevious: boolean;
}

export type MotionTriggerAction =
  | { type: 'tap'; x: number; y: number }
  | { type: 'swipe'; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: 'key'; keycode: string | number };

export interface MotionTriggerResult {
  /** Validated trigger action that was dispatched */
  action: MotionTriggerAction;
  /** Host ms offset from frame #0 timestamp (burst) or screenrecord spawn (high_fps) */
  offsetMs: number;
  /** Execution duration of the trigger shell command in ms */
  latencyMs: number;
  /** Explicit provenance confirming timing is host-side ADB dispatch, not on-device video timestamps */
  timingSource: 'host_adb_dispatch';
  /** Reference origin that offsetMs is measured from */
  offsetReference: 'frame_0_timestamp' | 'screenrecord_spawn';
}

export interface MotionReelResult {
  /** Capture path used (screencap burst fallback) */
  mode?: 'burst';
  /** True when the primary screenrecord pipeline failed and internal burst fallback ran */
  fallbackUsed?: boolean;
  /** Short factual reason for falling back to screencap burst */
  fallbackReason?: string;
  /** Number of burst frames captured (after clamping) */
  frameCount: number;
  /** Number of non-duplicate Base64 images emitted */
  emittedImageCount: number;
  /** Number of consecutive duplicate frames whose images were omitted */
  duplicateFrameCount: number;
  /** Total sequence duration in ms */
  totalDurationMs: number;
  /** Captured motion keyframes */
  keyframes: MotionKeyframe[];
  /** Average frame capture latency */
  avgLatencyMs: number;
  /** Measured effective FPS across keyframe timestamps (null when lastTs <= firstTs) */
  effectiveFps: number | null;
  /** Applied maxDimension cap in px (undefined when explicit downscaleFactor governs scaling) */
  appliedMaxDimension?: number;
  /** Synchronized trigger timing evidence when triggerAction was supplied */
  triggerResult?: MotionTriggerResult;
}

export type MotionReelMode = 'burst' | 'high_fps';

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

export interface MotionReelOptions {
  /** Target device serial */
  serial?: string;
  /** Capture mode: 'burst' (default, screencap sequence) or 'high_fps' (screenrecord + DevGenSlice contact sheet) */
  mode?: MotionReelMode;
  /**
   * Intended pause target across the burst (default 450ms, accepted 100..5000ms).
   * In 'high_fps' mode, defaults to 1000ms and clamps to 1000..5000ms (converted to --time-limit seconds).
   */
  durationMs?: number;
  /** Number of frames to capture (default: 3 clamped 2..8 in 'burst'; default: 6 clamped 2..24 in 'high_fps') */
  frameCount?: number;
  /** Maximum width or height in px preserving aspect ratio for 'burst' mode (default: 1024, clamped to 1..4096) */
  maxDimension?: number;
  /** Optional integer downscale factor for backward compatibility in 'burst' mode (clamped to 1..8); overrides maxDimension when set */
  downscaleFactor?: number;
  /** Maximum tile width or height in px for 'high_fps' contact sheet mode (default: 720, clamped to 120..1080) */
  tileMaxDim?: number;
  /** Optional sampling interval in ms (clamped 16..500); capped to 1 sheet (<=9 tiles) unless frameCount > 9 */
  intervalMs?: number;
  /** Optional auto-trim of static lead-in/lead-out and settled tail frames (default: true) */
  autoTrim?: boolean;
  /** Optional auto-crop to the moving region for 'high_fps' mode when no explicit crop is provided (default: false) */
  autoCrop?: boolean;
  /** Optional crop region in physical screen pixels for 'high_fps' mode (scaled to recording dimensions before slicing) */
  crop?: MotionReelCrop;
  /** Optional cached clip ID from a prior 'high_fps' capture to re-slice without re-recording */
  clipId?: string;
  /** Optional explicit window start in ms for 'high_fps' mode */
  startMs?: number;
  /** Optional explicit window end in ms for 'high_fps' mode */
  endMs?: number;
  /** Optional synchronized input trigger fired after frame #0 (burst) or while screenrecord is active (high_fps) */
  triggerAction?: MotionTriggerAction;
  /** Optional delay in ms before firing triggerAction (burst: default 0 clamped 0..1000; high_fps: default 300 clamped 100..1000) */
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
  /** True when sampled pixels in this tile are near-black or uniform */
  isBlank: boolean;
  /** True when OPTION_CLOSEST returned null and DevGenSlice fell back to OPTION_CLOSEST_SYNC */
  usedSyncFallback: boolean;
  /** True when this tile is pixel-identical (Bitmap.sameAs) to the previous tile */
  isDuplicateOfPrevious: boolean;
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
  /** Cached on-device clip ID for subsequent surgical re-slicing */
  clipId?: string;
  /** True when sliced directly from an existing cached clipId without re-recording */
  reusedClip?: boolean;
  /** Scaled recording resolution passed to screenrecord */
  recordingSize: { width: number; height: number };
  /** Video duration reported by MediaMetadataRetriever in ms */
  videoDurationMs: number;
  /** Number of tiles extracted across all contact sheets */
  frameCount: number;
  /** Number of contact-sheet PNG images emitted */
  emittedImageCount: number;
  /** Average gap in ms between extracted frames */
  effectiveIntervalMs?: number;
  /** Active motion window start/end in ms after optional auto-trim */
  activeWindowStartMs?: number;
  activeWindowEndMs?: number;
  /** Whether auto-trim shortened the sampled window */
  autoTrimApplied?: boolean;
  /** Whether auto-crop selected a moving-region bounding box */
  autoCropApplied?: boolean;
  /** Effective crop rectangle in recorded video pixel coordinates, when applied */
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
  /** Count of pre-render candidate frames dropped by settled-duplicate filtering */
  droppedDuplicateCount?: number;
  /** Total PNG payload size in bytes across all emitted sheets */
  byteLength: number;
  /** Total host wall-clock duration of the high_fps capture pipeline in ms */
  totalDurationMs: number;
  /** Base64-encoded first contact sheet PNG (backward-compatible) */
  base64: string;
  /** All emitted contact sheets (1..3 sharp PNGs, max 9 tiles each) */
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


