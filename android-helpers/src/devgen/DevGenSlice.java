// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ayan Majumdar
// Clean-room implementation of devgen.DevGenSlice for DevGen Lite.
// Single-pass MediaExtractor + MediaCodec YUV_420_888 raw telemetry sensor and
// deterministic MP4 contact-sheet extractor (with MediaMetadataRetriever fallback).
// Public Android API 26+ only; zero hidden APIs, zero heuristics, zero frame dropping.

package devgen;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaDataSource;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

/**
 * Stateless Android MP4 raw motion telemetry sensor and contact-sheet extractor
 * executed via app_process under shell UID (2000).
 *
 * Usage:
 *   DevGenSlice <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [cropX,cropY,cropW,cropH|none] [key=value...]
 *
 * Optional key=value flags:
 * - intervalMs=<16..500>: derive uniform frame count across active window (up to 30 frames).
 * - maxPerSheet=<1..30>: optional max tiles per PNG sheet (default 0 = dynamic single-sheet with multi-sheet spill).
 * - startMs=<>=0>: explicit window start timestamp in ms, clamped to [0, videoDurationMs].
 * - endMs=<>=0>: explicit window end timestamp in ms, clamped to [0, videoDurationMs].
 * - timestampsMs=<t1,t2,...>: explicit 1..30 ascending non-negative ms timestamps (mutually exclusive with window/interval flags).
 * - telemetry=<true|false>: emit raw YUV 16x16 per-frame delta tuples (default true).
 *
 * Privacy and safety invariants:
 * - Zero network, subprocess, VMRuntime, or hidden-API operations.
 * - Writes only to the explicitly supplied outputPngPath (or <prefix>_<idx>.png for multi-sheet).
 * - Never emits raw exception messages or Java stack traces.
 */
public final class DevGenSlice {
    private static final int MIN_FRAME_COUNT = 2;
    private static final int MAX_FRAME_COUNT = 30;
    private static final int DEFAULT_FRAME_COUNT = 12;

    private static final int MIN_TILE_MAX_DIM = 120;
    private static final int MAX_TILE_MAX_DIM = 1080;
    private static final int DEFAULT_TILE_MAX_DIM = 720;

    private static final int MIN_INTERVAL_MS = 16;
    private static final int MAX_INTERVAL_MS = 500;

    private static final int MIN_PER_SHEET = 1;
    private static final int MAX_PER_SHEET = 30;
    private static final int DEFAULT_PER_SHEET = 0;

    private static final int MIN_CRISP_TILE_LONG_EDGE = 240;
    private static final int FALLBACK_CRISP_TILE_LONG_EDGE = 180;
    private static final int MAX_SHEET_DIM_PX = 4096;
    private static final long MAX_SHEET_PIXELS = 12_000_000L;
    private static final double TARGET_SHEET_ASPECT_MIN = 1.0;
    private static final double TARGET_SHEET_ASPECT_MAX = 1.6;

    private static final int TELEMETRY_COLS = 16;
    private static final int TELEMETRY_ROWS = 16;
    private static final int TELEMETRY_BLOCK_COUNT = TELEMETRY_COLS * TELEMETRY_ROWS;
    private static final float TELEMETRY_BOUNDS_MIN_DELTA = 2.0f;

    private static final long CODEC_DEQUEUE_TIMEOUT_US = 10_000L;
    private static final long CODEC_LOOP_DEADLINE_MS = 25_000L;
    private static final int CODEC_MAX_EMPTY_OUTPUT_POLLS = 200;
    private static final long STEP2_SEEK_LEAD_US = 50_000L;
    private static final long STEP2_EARLY_STOP_TAIL_US = 200_000L;

    private static final int BLANK_BLACK_THRESHOLD = 5;
    private static final int UNIFORM_CHANNEL_TOLERANCE = 2;
    private static final int BLANK_SAMPLE_GRID = 16;

    private static final int GRID_GAP_PX = 2;
    private static final int GRID_BG_COLOR = Color.rgb(42, 46, 54);
    private static final int BADGE_BG_COLOR = Color.argb(190, 12, 14, 18);
    private static final String[] BADGE_FONT_PATHS = new String[] {
        "/system/fonts/DroidSansMono.ttf",
        "/system/fonts/Roboto-Regular.ttf",
        "/system/fonts/RobotoStatic-Regular.ttf",
    };

    private static final class CropSpec {
        final int x;
        final int y;
        final int w;
        final int h;

        CropSpec(int x, int y, int w, int h) {
            this.x = x;
            this.y = y;
            this.w = w;
            this.h = h;
        }
    }

    private static final class GridLayout {
        final int cols;
        final int rows;
        final int tileW;
        final int tileH;
        final int sheetW;
        final int sheetH;

        GridLayout(int cols, int rows, int tileW, int tileH, int sheetW, int sheetH) {
            this.cols = cols;
            this.rows = rows;
            this.tileW = tileW;
            this.tileH = tileH;
            this.sheetW = sheetW;
            this.sheetH = sheetH;
        }
    }

    private static final class ParsedArgs {
        final String mp4Path;
        final String outputPngPath;
        final int frameCount;
        final int tileMaxDim;
        final CropSpec cropSpec;
        final int intervalMs;
        final int maxPerSheet;
        final long explicitStartMs;
        final long explicitEndMs;
        final long[] explicitTimestampsMs;
        final boolean emitTelemetry;

        ParsedArgs(
                String mp4Path,
                String outputPngPath,
                int frameCount,
                int tileMaxDim,
                CropSpec cropSpec,
                int intervalMs,
                int maxPerSheet,
                long explicitStartMs,
                long explicitEndMs,
                long[] explicitTimestampsMs,
                boolean emitTelemetry) {
            this.mp4Path = mp4Path;
            this.outputPngPath = outputPngPath;
            this.frameCount = frameCount;
            this.tileMaxDim = tileMaxDim;
            this.cropSpec = cropSpec;
            this.intervalMs = intervalMs;
            this.maxPerSheet = maxPerSheet;
            this.explicitStartMs = explicitStartMs;
            this.explicitEndMs = explicitEndMs;
            this.explicitTimestampsMs = explicitTimestampsMs;
            this.emitTelemetry = emitTelemetry;
        }
    }

    private static final class DecodedResult {
        final String decodeEngine;
        final long durationMs;
        final Double fps;
        final int frameCount;
        final long windowStartMs;
        final long windowEndMs;
        final CropSpec effectiveCrop;
        final Bitmap[] tiles;
        final long[] requestedMs;
        final Long[] actualPtsMs;
        final boolean[] usedSyncFallback;
        final int syncFallbackCount;
        final String[] unscaledHashes;
        final int tileWidth;
        final int tileHeight;
        final int refSrcW;
        final int refSrcH;
        final List<int[]> telemetryTuples;
        final CropSpec telemetryUnionBounds;

        DecodedResult(
                String decodeEngine,
                long durationMs,
                Double fps,
                int frameCount,
                long windowStartMs,
                long windowEndMs,
                CropSpec effectiveCrop,
                Bitmap[] tiles,
                long[] requestedMs,
                Long[] actualPtsMs,
                boolean[] usedSyncFallback,
                int syncFallbackCount,
                String[] unscaledHashes,
                int tileWidth,
                int tileHeight,
                int refSrcW,
                int refSrcH,
                List<int[]> telemetryTuples,
                CropSpec telemetryUnionBounds) {
            this.decodeEngine = decodeEngine;
            this.durationMs = durationMs;
            this.fps = fps;
            this.frameCount = frameCount;
            this.windowStartMs = windowStartMs;
            this.windowEndMs = windowEndMs;
            this.effectiveCrop = effectiveCrop;
            this.tiles = tiles;
            this.requestedMs = requestedMs;
            this.actualPtsMs = actualPtsMs;
            this.usedSyncFallback = usedSyncFallback;
            this.syncFallbackCount = syncFallbackCount;
            this.unscaledHashes = unscaledHashes;
            this.tileWidth = tileWidth;
            this.tileHeight = tileHeight;
            this.refSrcW = refSrcW;
            this.refSrcH = refSrcH;
            this.telemetryTuples = telemetryTuples;
            this.telemetryUnionBounds = telemetryUnionBounds;
        }
    }

    private static final class FileMediaDataSource extends MediaDataSource {
        private final RandomAccessFile raf;
        private final long size;

        FileMediaDataSource(String path) throws IOException {
            this.raf = new RandomAccessFile(path, "r");
            this.size = this.raf.length();
        }

        @Override
        public synchronized int readAt(long position, byte[] buffer, int offset, int readSize) throws IOException {
            if (readSize == 0) {
                return 0;
            }
            if (position < 0L || position >= this.size) {
                return -1;
            }
            this.raf.seek(position);
            int toRead = (int) Math.min((long) readSize, this.size - position);
            return this.raf.read(buffer, offset, toRead);
        }

        @Override
        public long getSize() {
            return this.size;
        }

        @Override
        public synchronized void close() throws IOException {
            this.raf.close();
        }
    }

    private DevGenSlice() {
    }

    public static void main(String[] args) {
        int code = run(args);
        System.exit(code);
    }

    private static int run(String[] args) {
        ParsedArgs parsed = parseArgs(args);
        if (parsed == null) {
            return 2;
        }

        DecodedResult decoded = null;
        try {
            // Attempt fast single-pass MediaExtractor + MediaCodec pipeline first.
            decoded = decodeWithMediaCodec(parsed);
            if (decoded == null) {
                decoded = decodeWithRetriever(parsed);
            }
            if (decoded == null) {
                emitError("SLICE_FAILED", "No decoder produced frames");
                return 4;
            }
            return writeContactSheetsAndJson(parsed, decoded);
        } catch (IllegalArgumentException badArg) {
            emitError("INVALID_ARGS", sanitizeJson(badArg.getMessage() != null ? badArg.getMessage() : "Invalid argument"));
            return 2;
        } catch (Throwable err) {
            emitError("SLICE_FAILED", safeClassName(err));
            return 6;
        } finally {
            if (decoded != null) {
                recycleUniqueBitmaps(decoded.tiles);
            }
        }
    }

    private static ParsedArgs parseArgs(String[] args) {
        if (args == null || args.length < 3 || args.length > 11) {
            emitError("INVALID_ARGS", "Expected 3 to 11 arguments: <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [crop|none] [key=value...]");
            return null;
        }

        String mp4Path = args[0];
        String outputPngPath = args[1];
        if (mp4Path == null || mp4Path.length() == 0 || outputPngPath == null || outputPngPath.length() == 0) {
            emitError("INVALID_ARGS", "mp4Path and outputPngPath must be non-empty");
            return null;
        }

        int frameCount;
        int tileMaxDim = DEFAULT_TILE_MAX_DIM;
        CropSpec cropSpec = null;
        int intervalMs = 0;
        int maxPerSheet = DEFAULT_PER_SHEET;
        long explicitStartMs = -1L;
        long explicitEndMs = -1L;
        long[] explicitTimestampsMs = null;
        boolean emitTelemetry = true;

        try {
            if (args[2] == null || args[2].length() == 0) {
                frameCount = DEFAULT_FRAME_COUNT;
            } else {
                frameCount = clamp(Integer.parseInt(args[2]), MIN_FRAME_COUNT, MAX_FRAME_COUNT);
            }
            if (args.length >= 4 && args[3] != null && args[3].length() > 0) {
                tileMaxDim = clamp(Integer.parseInt(args[3]), MIN_TILE_MAX_DIM, MAX_TILE_MAX_DIM);
            }
            if (args.length >= 5 && args[4] != null && args[4].length() > 0
                    && !"none".equalsIgnoreCase(args[4]) && !"-".equals(args[4])) {
                cropSpec = parseCrop(args[4]);
            }
            for (int a = 5; a < args.length; a++) {
                String token = args[a];
                if (token == null || token.length() == 0) {
                    continue;
                }
                int eq = token.indexOf('=');
                if (eq <= 0 || eq == token.length() - 1) {
                    emitError("INVALID_ARGS", "Optional arguments must use key=value syntax");
                    return null;
                }
                String key = token.substring(0, eq);
                String val = token.substring(eq + 1);
                if ("intervalMs".equals(key)) {
                    intervalMs = clamp(Integer.parseInt(val), MIN_INTERVAL_MS, MAX_INTERVAL_MS);
                } else if ("maxPerSheet".equals(key)) {
                    maxPerSheet = clamp(Integer.parseInt(val), MIN_PER_SHEET, MAX_PER_SHEET);
                } else if ("startMs".equals(key)) {
                    long parsedVal = Long.parseLong(val);
                    if (parsedVal < 0L) {
                        emitError("INVALID_ARGS", "startMs must be non-negative");
                        return null;
                    }
                    explicitStartMs = parsedVal;
                } else if ("endMs".equals(key)) {
                    long parsedVal = Long.parseLong(val);
                    if (parsedVal < 0L) {
                        emitError("INVALID_ARGS", "endMs must be non-negative");
                        return null;
                    }
                    explicitEndMs = parsedVal;
                } else if ("timestampsMs".equals(key)) {
                    explicitTimestampsMs = parseTimestampsMs(val);
                } else if ("telemetry".equals(key)) {
                    if ("true".equalsIgnoreCase(val)) {
                        emitTelemetry = true;
                    } else if ("false".equalsIgnoreCase(val)) {
                        emitTelemetry = false;
                    } else {
                        emitError("INVALID_ARGS", "telemetry must be true or false");
                        return null;
                    }
                } else {
                    emitError("INVALID_ARGS", "Unknown option key");
                    return null;
                }
            }
        } catch (IllegalArgumentException badArg) {
            emitError("INVALID_ARGS", "Failed to parse argument");
            return null;
        }

        if (explicitTimestampsMs != null && (explicitStartMs >= 0L || explicitEndMs >= 0L || intervalMs > 0)) {
            emitError("INVALID_ARGS", "timestampsMs cannot be combined with startMs, endMs, or intervalMs");
            return null;
        }
        if (explicitStartMs >= 0L && explicitEndMs >= 0L && explicitEndMs <= explicitStartMs) {
            emitError("INVALID_ARGS", "endMs must be greater than startMs");
            return null;
        }

        return new ParsedArgs(
                mp4Path,
                outputPngPath,
                frameCount,
                tileMaxDim,
                cropSpec,
                intervalMs,
                maxPerSheet,
                explicitStartMs,
                explicitEndMs,
                explicitTimestampsMs,
                emitTelemetry);
    }

    private static long[] parseTimestampsMs(String raw) {
        String[] parts = raw.split(",", -1);
        if (parts.length < 1 || parts.length > MAX_FRAME_COUNT) {
            throw new IllegalArgumentException("timestampsMs must contain 1 to 30 comma-separated integers");
        }
        long[] values = new long[parts.length];
        for (int i = 0; i < parts.length; i++) {
            long ts = Long.parseLong(parts[i].trim());
            if (ts < 0L) {
                throw new IllegalArgumentException("timestampsMs values must be non-negative");
            }
            values[i] = ts;
        }
        Arrays.sort(values);
        int uniqueCount = 0;
        for (int i = 0; i < values.length; i++) {
            if (uniqueCount == 0 || values[i] != values[uniqueCount - 1]) {
                values[uniqueCount++] = values[i];
            }
        }
        return uniqueCount == values.length ? values : Arrays.copyOf(values, uniqueCount);
    }

    private static long[] resolveWindowAndTimestamps(
            ParsedArgs parsed,
            long durationMs,
            long[] windowOut) {
        if (parsed.explicitTimestampsMs != null) {
            long[] clamped = new long[parsed.explicitTimestampsMs.length];
            int unique = 0;
            for (int i = 0; i < parsed.explicitTimestampsMs.length; i++) {
                long ts = clampLong(parsed.explicitTimestampsMs[i], 0L, durationMs);
                if (unique == 0 || ts != clamped[unique - 1]) {
                    clamped[unique++] = ts;
                }
            }
            long[] finalTs = unique == clamped.length ? clamped : Arrays.copyOf(clamped, unique);
            windowOut[0] = finalTs[0];
            windowOut[1] = finalTs[finalTs.length - 1];
            return finalTs;
        }

        long windowStartMs = 0L;
        long windowEndMs = durationMs;
        if (parsed.explicitStartMs >= 0L || parsed.explicitEndMs >= 0L) {
            long ws = parsed.explicitStartMs >= 0L ? clampLong(parsed.explicitStartMs, 0L, durationMs) : 0L;
            long we = parsed.explicitEndMs >= 0L ? clampLong(parsed.explicitEndMs, 0L, durationMs) : durationMs;
            if (durationMs > 0L && we <= ws) {
                throw new IllegalArgumentException("endMs must be greater than startMs after clamping to videoDurationMs");
            }
            windowStartMs = ws;
            windowEndMs = we;
        }

        long windowSpanMs = Math.max(0L, windowEndMs - windowStartMs);
        int finalFrameCount = parsed.frameCount;
        if (parsed.intervalMs > 0 && windowSpanMs > 0L) {
            int derived = (int) Math.floor((double) windowSpanMs / (double) parsed.intervalMs) + 1;
            finalFrameCount = clamp(derived, MIN_FRAME_COUNT, MAX_FRAME_COUNT);
        }

        long[] requestedTimestamps = new long[finalFrameCount];
        for (int i = 0; i < finalFrameCount; i++) {
            if (windowSpanMs == 0L || finalFrameCount <= 1) {
                requestedTimestamps[i] = windowStartMs;
            } else {
                requestedTimestamps[i] = windowStartMs
                        + Math.round(((double) windowSpanMs * (double) i) / (double) (finalFrameCount - 1));
            }
        }
        windowOut[0] = windowStartMs;
        windowOut[1] = windowEndMs;
        return requestedTimestamps;
    }

    private static DecodedResult decodeWithMediaCodec(ParsedArgs parsed) {
        FileMediaDataSource dataSource = null;
        MediaExtractor extractor = null;
        MediaCodec codec = null;
        Bitmap[] bestTiles = null;
        List<Bitmap> allocatedTiles = new ArrayList<Bitmap>();
        boolean succeeded = false;
        try {
            dataSource = new FileMediaDataSource(parsed.mp4Path);
            extractor = new MediaExtractor();
            extractor.setDataSource(dataSource);

            int videoTrackIndex = -1;
            MediaFormat trackFormat = null;
            int trackCount = extractor.getTrackCount();
            for (int i = 0; i < trackCount; i++) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String mime = fmt.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("video/")) {
                    videoTrackIndex = i;
                    trackFormat = fmt;
                    break;
                }
            }
            if (videoTrackIndex < 0 || trackFormat == null) {
                return null;
            }

            // MediaMetadataRetriever auto-rotates; fall back on non-zero rotation so bounds match display orientation.
            if (trackFormat.containsKey(MediaFormat.KEY_ROTATION)) {
                int rotation = trackFormat.getInteger(MediaFormat.KEY_ROTATION);
                if (rotation != 0) {
                    return null;
                }
            }

            String mime = trackFormat.getString(MediaFormat.KEY_MIME);
            if (mime == null || mime.length() == 0) {
                return null;
            }

            long durationMs = -1L;
            if (trackFormat.containsKey(MediaFormat.KEY_DURATION)) {
                durationMs = Math.max(0L, Math.round((double) trackFormat.getLong(MediaFormat.KEY_DURATION) / 1000.0));
            }
            if (durationMs < 0L) {
                // Fall back to retriever if container lacks duration metadata.
                return null;
            }

            Double fps = null;
            if (trackFormat.containsKey(MediaFormat.KEY_FRAME_RATE)) {
                int fpsInt = trackFormat.getInteger(MediaFormat.KEY_FRAME_RATE);
                if (fpsInt > 0) {
                    fps = Double.valueOf((double) fpsInt);
                }
            }

            int formatW = trackFormat.containsKey(MediaFormat.KEY_WIDTH) ? trackFormat.getInteger(MediaFormat.KEY_WIDTH) : 0;
            int formatH = trackFormat.containsKey(MediaFormat.KEY_HEIGHT) ? trackFormat.getInteger(MediaFormat.KEY_HEIGHT) : 0;
            if (formatW <= 0 || formatH <= 0) {
                return null;
            }

            int colorStandard = trackFormat.containsKey(MediaFormat.KEY_COLOR_STANDARD)
                    ? trackFormat.getInteger(MediaFormat.KEY_COLOR_STANDARD)
                    : (Math.max(formatW, formatH) >= 1280 ? MediaFormat.COLOR_STANDARD_BT709 : MediaFormat.COLOR_STANDARD_BT601_PAL);
            int colorRange = trackFormat.containsKey(MediaFormat.KEY_COLOR_RANGE)
                    ? trackFormat.getInteger(MediaFormat.KEY_COLOR_RANGE)
                    : MediaFormat.COLOR_RANGE_LIMITED;

            long[] windowBounds = new long[2];
            long[] requestedTimestamps = resolveWindowAndTimestamps(parsed, durationMs, windowBounds);
            int finalFrameCount = requestedTimestamps.length;

            CropSpec clampedCrop = null;
            if (parsed.cropSpec != null) {
                int[] rect = clampCropRect(parsed.cropSpec, formatW, formatH);
                clampedCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
            }
            int refSrcW = clampedCrop != null ? clampedCrop.w : formatW;
            int refSrcH = clampedCrop != null ? clampedCrop.h : formatH;

            int effectivePerSheet = computeEffectivePerSheet(parsed.maxPerSheet, finalFrameCount, refSrcW, refSrcH, parsed.tileMaxDim);
            int firstSheetCount = Math.min(effectivePerSheet, finalFrameCount);
            GridLayout refLayout = solveBestGrid(firstSheetCount, refSrcW, refSrcH, parsed.tileMaxDim);
            if (refLayout == null) {
                refLayout = solveGridLayout(firstSheetCount, refSrcW, refSrcH, parsed.tileMaxDim, MIN_TILE_MAX_DIM);
            }
            int tileWidth = refLayout != null ? refLayout.tileW : computeTileSize(refSrcW, refSrcH, parsed.tileMaxDim)[0];
            int tileHeight = refLayout != null ? refLayout.tileH : computeTileSize(refSrcW, refSrcH, parsed.tileMaxDim)[1];

            bestTiles = new Bitmap[finalFrameCount];
            long[] bestDistUs = new long[finalFrameCount];
            long[] bestPtsUs = new long[finalFrameCount];
            Long[] actualPtsMs = new Long[finalFrameCount];
            String[] unscaledHashes = new String[finalFrameCount];
            boolean[] usedSyncFallback = new boolean[finalFrameCount];
            Arrays.fill(bestDistUs, Long.MAX_VALUE);
            Arrays.fill(bestPtsUs, -1L);

            long[] requestedUs = new long[finalFrameCount];
            for (int i = 0; i < finalFrameCount; i++) {
                requestedUs[i] = requestedTimestamps[i] * 1000L;
            }
            long lastRequestedUs = requestedUs[finalFrameCount - 1];

            extractor.selectTrack(videoTrackIndex);
            // Fast path for Step 2 re-slicing: jump to preceding sync frame when full-clip telemetry is disabled.
            if (!parsed.emitTelemetry && requestedUs[0] > 0L) {
                long seekTargetUs = Math.max(0L, requestedUs[0] - STEP2_SEEK_LEAD_US);
                extractor.seekTo(seekTargetUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            }

            trackFormat.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(trackFormat, null, null, 0);
            codec.start();

            MediaCodec.BufferInfo bufferInfo = new MediaCodec.BufferInfo();
            boolean inputDone = false;
            boolean outputDone = false;
            int emptyOutputPolls = 0;
            long deadlineMs = System.currentTimeMillis() + CODEC_LOOP_DEADLINE_MS;

            float[] prevY = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] prevU = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] prevV = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] baseY = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] baseU = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] baseV = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] currY = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] currU = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            float[] currV = parsed.emitTelemetry ? new float[TELEMETRY_BLOCK_COUNT] : null;
            boolean hasPrevTelemetry = false;
            List<int[]> telemetryTuples = parsed.emitTelemetry ? new ArrayList<int[]>() : null;
            int unionMinX = Integer.MAX_VALUE;
            int unionMinY = Integer.MAX_VALUE;
            int unionMaxX = -1;
            int unionMaxY = -1;
            int[] argbScratch = null;
            YuvRowScratch rowScratch = new YuvRowScratch();
            int decodedFrameCount = 0;
            long firstFramePtsUs = -1L;
            long lastFramePtsUs = -1L;

            // Phase 1: Full-rate telemetry (when enabled) + PTS winner matching only.
            // Zero convertCropToTile(), zero computeCropYuvHash(), and zero Bitmap allocations here.
            while (!outputDone) {
                if (System.currentTimeMillis() > deadlineMs) {
                    return null;
                }

                if (!inputDone) {
                    int inIdx = codec.dequeueInputBuffer(CODEC_DEQUEUE_TIMEOUT_US);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        if (inBuf == null) {
                            return null;
                        }
                        int sampleSize = extractor.readSampleData(inBuf, 0);
                        if (sampleSize < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            long ptsUs = extractor.getSampleTime();
                            codec.queueInputBuffer(inIdx, 0, sampleSize, Math.max(0L, ptsUs), 0);
                            extractor.advance();
                        }
                    }
                }

                int outIdx = codec.dequeueOutputBuffer(bufferInfo, CODEC_DEQUEUE_TIMEOUT_US);
                if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                    if (inputDone) {
                        emptyOutputPolls++;
                        if (emptyOutputPolls > CODEC_MAX_EMPTY_OUTPUT_POLLS) {
                            break;
                        }
                    }
                    continue;
                }
                emptyOutputPolls = 0;

                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat outFmt = codec.getOutputFormat();
                    if (outFmt.containsKey(MediaFormat.KEY_COLOR_STANDARD)) {
                        colorStandard = outFmt.getInteger(MediaFormat.KEY_COLOR_STANDARD);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_COLOR_RANGE)) {
                        colorRange = outFmt.getInteger(MediaFormat.KEY_COLOR_RANGE);
                    }
                    continue;
                }

                if (outIdx < 0) {
                    continue;
                }

                boolean isEos = (bufferInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (bufferInfo.size > 0) {
                    long ptsUs = Math.max(0L, bufferInfo.presentationTimeUs);
                    long tMs = Math.round((double) ptsUs / 1000.0);
                    Image image = codec.getOutputImage(outIdx);
                    try {
                        if (image == null || image.getFormat() != ImageFormat.YUV_420_888) {
                            return null;
                        }
                        Image.Plane[] planes = image.getPlanes();
                        if (planes == null || planes.length < 3) {
                            return null;
                        }

                        Rect cropRect = image.getCropRect();
                        int imgW = cropRect.width();
                        int imgH = cropRect.height();
                        if (imgW <= 0 || imgH <= 0) {
                            return null;
                        }

                        if (decodedFrameCount == 0) {
                            firstFramePtsUs = ptsUs;
                            if (imgW != formatW || imgH != formatH) {
                                formatW = imgW;
                                formatH = imgH;
                                if (parsed.cropSpec != null) {
                                    int[] rect = clampCropRect(parsed.cropSpec, formatW, formatH);
                                    clampedCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
                                }
                                refSrcW = clampedCrop != null ? clampedCrop.w : formatW;
                                refSrcH = clampedCrop != null ? clampedCrop.h : formatH;
                                GridLayout recalc = solveBestGrid(firstSheetCount, refSrcW, refSrcH, parsed.tileMaxDim);
                                if (recalc != null) {
                                    tileWidth = recalc.tileW;
                                    tileHeight = recalc.tileH;
                                }
                            }
                        }
                        lastFramePtsUs = ptsUs;
                        decodedFrameCount++;

                        // 1. Single-pass 16x16 signed YUV block-mean telemetry
                        if (parsed.emitTelemetry) {
                            computeYuvBlockMeans(planes, cropRect, currY, currU, currV, rowScratch);
                            if (!hasPrevTelemetry) {
                                System.arraycopy(currY, 0, baseY, 0, TELEMETRY_BLOCK_COUNT);
                                System.arraycopy(currU, 0, baseU, 0, TELEMETRY_BLOCK_COUNT);
                                System.arraycopy(currV, 0, baseV, 0, TELEMETRY_BLOCK_COUNT);
                                telemetryTuples.add(new int[] { (int) tMs, 0, 0, 0, 0, 0, 0, 0, 0, 0 });
                                hasPrevTelemetry = true;
                            } else {
                                int[] tuple = computeTelemetryTuple(tMs, imgW, imgH, prevY, prevU, prevV, currY, currU, currV);
                                telemetryTuples.add(tuple);
                                if (tuple[8] > 0 && tuple[9] > 0) {
                                    unionMinX = Math.min(unionMinX, tuple[6]);
                                    unionMinY = Math.min(unionMinY, tuple[7]);
                                    unionMaxX = Math.max(unionMaxX, tuple[6] + tuple[8]);
                                    unionMaxY = Math.max(unionMaxY, tuple[7] + tuple[9]);
                                }
                                // Include cumulative delta vs Frame 0 so smooth 120/144Hz fades never drop out of union bounds.
                                for (int by = 0; by < TELEMETRY_ROWS; by++) {
                                    int y0 = (by * imgH) / TELEMETRY_ROWS;
                                    int y1 = ((by + 1) * imgH) / TELEMETRY_ROWS;
                                    for (int bx = 0; bx < TELEMETRY_COLS; bx++) {
                                        int bi = by * TELEMETRY_COLS + bx;
                                        if (Math.abs(currY[bi] - baseY[bi]) >= TELEMETRY_BOUNDS_MIN_DELTA
                                                || Math.abs(currU[bi] - baseU[bi]) >= TELEMETRY_BOUNDS_MIN_DELTA
                                                || Math.abs(currV[bi] - baseV[bi]) >= TELEMETRY_BOUNDS_MIN_DELTA) {
                                            int x0 = (bx * imgW) / TELEMETRY_COLS;
                                            int x1 = ((bx + 1) * imgW) / TELEMETRY_COLS;
                                            if (x0 < unionMinX) unionMinX = x0;
                                            if (y0 < unionMinY) unionMinY = y0;
                                            if (x1 > unionMaxX) unionMaxX = x1;
                                            if (y1 > unionMaxY) unionMaxY = y1;
                                        }
                                    }
                                }
                            }
                            float[] tmpY = prevY; prevY = currY; currY = tmpY;
                            float[] tmpU = prevU; prevU = currU; currU = tmpU;
                            float[] tmpV = prevV; prevV = currV; currV = tmpV;
                        }

                        // 2. Record only winning PTS/distance per requested target (zero Bitmap work in Phase 1).
                        for (int k = 0; k < finalFrameCount; k++) {
                            long distUs = Math.abs(ptsUs - requestedUs[k]);
                            if (distUs < bestDistUs[k]) {
                                bestDistUs[k] = distUs;
                                bestPtsUs[k] = ptsUs;
                                actualPtsMs[k] = Long.valueOf(tMs);
                            }
                        }

                        if (!parsed.emitTelemetry && ptsUs > lastRequestedUs + STEP2_EARLY_STOP_TAIL_US) {
                            outputDone = true;
                        }
                    } finally {
                        if (image != null) {
                            image.close();
                        }
                    }
                }

                codec.releaseOutputBuffer(outIdx, false);
                if (isEos) {
                    outputDone = true;
                }
            }

            if (decodedFrameCount == 0) {
                return null;
            }
            for (int k = 0; k < finalFrameCount; k++) {
                if (bestPtsUs[k] < 0L) {
                    return null;
                }
            }

            // Collect sorted unique winning PTS targets for Phase 2 exact extraction.
            long[] sortedWinners = Arrays.copyOf(bestPtsUs, finalFrameCount);
            Arrays.sort(sortedWinners);
            long[] uniqueTargetPtsUs = new long[finalFrameCount];
            int uniqueCount = 0;
            for (int i = 0; i < sortedWinners.length; i++) {
                if (uniqueCount == 0 || sortedWinners[i] != uniqueTargetPtsUs[uniqueCount - 1]) {
                    uniqueTargetPtsUs[uniqueCount++] = sortedWinners[i];
                }
            }
            long minTargetPtsUs = uniqueTargetPtsUs[0];
            long maxTargetPtsUs = uniqueTargetPtsUs[uniqueCount - 1];
            boolean[] extractedUnique = new boolean[uniqueCount];
            int extractedCount = 0;

            // Phase 2: Seek once to preceding sync frame and convert/hash only the unique winning frames.
            extractor.seekTo(Math.max(0L, minTargetPtsUs - STEP2_SEEK_LEAD_US), MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec.flush();
            inputDone = false;
            outputDone = false;
            emptyOutputPolls = 0;

            int cx = clampedCrop != null ? clampedCrop.x : 0;
            int cy = clampedCrop != null ? clampedCrop.y : 0;
            int cw = clampedCrop != null ? clampedCrop.w : formatW;
            int ch = clampedCrop != null ? clampedCrop.h : formatH;

            while (!outputDone) {
                if (System.currentTimeMillis() > deadlineMs) {
                    return null;
                }

                if (!inputDone) {
                    int inIdx = codec.dequeueInputBuffer(CODEC_DEQUEUE_TIMEOUT_US);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        if (inBuf == null) {
                            return null;
                        }
                        int sampleSize = extractor.readSampleData(inBuf, 0);
                        if (sampleSize < 0) {
                            codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            long ptsUs = extractor.getSampleTime();
                            codec.queueInputBuffer(inIdx, 0, sampleSize, Math.max(0L, ptsUs), 0);
                            extractor.advance();
                        }
                    }
                }

                int outIdx = codec.dequeueOutputBuffer(bufferInfo, CODEC_DEQUEUE_TIMEOUT_US);
                if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                    if (inputDone) {
                        emptyOutputPolls++;
                        if (emptyOutputPolls > CODEC_MAX_EMPTY_OUTPUT_POLLS) {
                            break;
                        }
                    }
                    continue;
                }
                emptyOutputPolls = 0;

                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat outFmt = codec.getOutputFormat();
                    if (outFmt.containsKey(MediaFormat.KEY_COLOR_STANDARD)) {
                        colorStandard = outFmt.getInteger(MediaFormat.KEY_COLOR_STANDARD);
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_COLOR_RANGE)) {
                        colorRange = outFmt.getInteger(MediaFormat.KEY_COLOR_RANGE);
                    }
                    continue;
                }

                if (outIdx < 0) {
                    continue;
                }

                boolean isEos = (bufferInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (bufferInfo.size > 0) {
                    long ptsUs = Math.max(0L, bufferInfo.presentationTimeUs);
                    int matchIdx = Arrays.binarySearch(uniqueTargetPtsUs, 0, uniqueCount, ptsUs);
                    if (matchIdx >= 0 && !extractedUnique[matchIdx]) {
                        Image image = codec.getOutputImage(outIdx);
                        try {
                            if (image == null || image.getFormat() != ImageFormat.YUV_420_888) {
                                return null;
                            }
                            Image.Plane[] planes = image.getPlanes();
                            if (planes == null || planes.length < 3) {
                                return null;
                            }
                            Rect cropRect = image.getCropRect();
                            if (cropRect.width() <= 0 || cropRect.height() <= 0) {
                                return null;
                            }
                            if (argbScratch == null || argbScratch.length < cw * ch) {
                                argbScratch = new int[cw * ch];
                            }
                            Bitmap frameTile = convertCropToTile(
                                    planes,
                                    cropRect,
                                    cx,
                                    cy,
                                    cw,
                                    ch,
                                    tileWidth,
                                    tileHeight,
                                    colorStandard,
                                    colorRange,
                                    argbScratch,
                                    rowScratch);
                            String frameUnscaledHash = computeCropYuvHash(planes, cropRect, cx, cy, cw, ch, rowScratch);
                            allocatedTiles.add(frameTile);
                            for (int k = 0; k < finalFrameCount; k++) {
                                if (bestPtsUs[k] == ptsUs) {
                                    bestTiles[k] = frameTile;
                                    unscaledHashes[k] = frameUnscaledHash;
                                }
                            }
                            extractedUnique[matchIdx] = true;
                            extractedCount++;
                        } finally {
                            if (image != null) {
                                image.close();
                            }
                        }
                    }

                    if (extractedCount >= uniqueCount || ptsUs > maxTargetPtsUs + STEP2_EARLY_STOP_TAIL_US) {
                        outputDone = true;
                    }
                }

                codec.releaseOutputBuffer(outIdx, false);
                if (isEos) {
                    outputDone = true;
                }
            }

            for (int k = 0; k < finalFrameCount; k++) {
                if (bestTiles[k] == null) {
                    return null;
                }
            }

            if (fps == null && decodedFrameCount >= 2 && lastFramePtsUs > firstFramePtsUs) {
                double derivedFps = ((double) (decodedFrameCount - 1) * 1_000_000.0) / (double) (lastFramePtsUs - firstFramePtsUs);
                if (Double.isFinite(derivedFps) && derivedFps > 0.0) {
                    fps = Double.valueOf(derivedFps);
                }
            }

            CropSpec unionBounds = null;
            if (parsed.emitTelemetry && unionMaxX > unionMinX && unionMaxY > unionMinY) {
                unionBounds = new CropSpec(unionMinX, unionMinY, unionMaxX - unionMinX, unionMaxY - unionMinY);
            }

            // Recompute duration if container duration differed slightly from actual decoded tail.
            long effectiveDurationMs = durationMs;
            if (lastFramePtsUs > 0L) {
                long decodedTailMs = Math.round((double) lastFramePtsUs / 1000.0);
                if (decodedTailMs > effectiveDurationMs) {
                    effectiveDurationMs = decodedTailMs;
                }
            }

            succeeded = true;
            return new DecodedResult(
                    "mediacodec",
                    effectiveDurationMs,
                    fps,
                    finalFrameCount,
                    windowBounds[0],
                    windowBounds[1],
                    clampedCrop,
                    bestTiles,
                    requestedTimestamps,
                    actualPtsMs,
                    usedSyncFallback,
                    0,
                    unscaledHashes,
                    tileWidth,
                    tileHeight,
                    refSrcW,
                    refSrcH,
                    telemetryTuples,
                    unionBounds);
        } catch (IllegalArgumentException badArg) {
            throw badArg;
        } catch (Throwable ignored) {
            return null;
        } finally {
            for (int i = 0; i < allocatedTiles.size(); i++) {
                Bitmap candidate = allocatedTiles.get(i);
                if (candidate == null || candidate.isRecycled()) {
                    continue;
                }
                boolean stillUsed = false;
                if (succeeded && bestTiles != null) {
                    for (int k = 0; k < bestTiles.length; k++) {
                        if (bestTiles[k] == candidate) {
                            stillUsed = true;
                            break;
                        }
                    }
                }
                if (!stillUsed) {
                    candidate.recycle();
                }
            }
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Throwable ignored) {
                    // Ignore stop failure during teardown.
                }
                try {
                    codec.release();
                } catch (Throwable ignored) {
                    // Ignore release failure during teardown.
                }
            }
            if (extractor != null) {
                try {
                    extractor.release();
                } catch (Throwable ignored) {
                    // Ignore release failure during teardown.
                }
            }
            if (dataSource != null) {
                try {
                    dataSource.close();
                } catch (IOException ignored) {
                    // Ignore close failure during teardown.
                }
            }
        }
    }

    private static final class YuvRowScratch {
        byte[] yRow = new byte[0];
        byte[] uRow = new byte[0];
        byte[] vRow = new byte[0];
        byte[] hashYRow = new byte[0];
        byte[] hashUvRow = new byte[0];

        void ensureY(int size) {
            if (this.yRow.length < size) {
                this.yRow = new byte[size];
            }
        }

        void ensureU(int size) {
            if (this.uRow.length < size) {
                this.uRow = new byte[size];
            }
        }

        void ensureV(int size) {
            if (this.vRow.length < size) {
                this.vRow = new byte[size];
            }
        }

        void ensureHashRows(int yLen, int uvLen) {
            if (this.hashYRow.length < yLen) {
                this.hashYRow = new byte[yLen];
            }
            if (this.hashUvRow.length < uvLen) {
                this.hashUvRow = new byte[uvLen];
            }
        }
    }

    private static int readPlaneRow(
            ByteBuffer buf,
            int limit,
            int rowOff,
            int startCol,
            int count,
            int pxStride,
            byte[] dst) {
        if (count <= 0) {
            return 0;
        }
        int startIdx = rowOff + startCol * pxStride;
        if (startIdx < 0 || startIdx >= limit) {
            return 0;
        }
        int needed = (count - 1) * pxStride + 1;
        int avail = Math.min(needed, limit - startIdx);
        if (avail <= 0) {
            return 0;
        }
        int oldPos = buf.position();
        buf.position(startIdx);
        buf.get(dst, 0, avail);
        buf.position(oldPos);
        return avail;
    }

    private static void computeYuvBlockMeans(
            Image.Plane[] planes,
            Rect cropRect,
            float[] outY,
            float[] outU,
            float[] outV,
            YuvRowScratch scratch) {
        int cropLeft = cropRect.left;
        int cropTop = cropRect.top;
        int imgW = cropRect.width();
        int imgH = cropRect.height();

        ByteBuffer yBuf = planes[0].getBuffer();
        ByteBuffer uBuf = planes[1].getBuffer();
        ByteBuffer vBuf = planes[2].getBuffer();
        int yRowStride = planes[0].getRowStride();
        int yPxStride = planes[0].getPixelStride();
        int uRowStride = planes[1].getRowStride();
        int uPxStride = planes[1].getPixelStride();
        int vRowStride = planes[2].getRowStride();
        int vPxStride = planes[2].getPixelStride();
        int yLimit = yBuf.limit();
        int uLimit = uBuf.limit();
        int vLimit = vBuf.limit();

        int uvStartCol = cropLeft >> 1;
        int uvEndCol = (cropLeft + imgW - 1) >> 1;
        int uvCount = Math.max(0, uvEndCol - uvStartCol + 1);
        scratch.ensureY((imgW - 1) * yPxStride + 1);
        scratch.ensureU(uvCount > 0 ? (uvCount - 1) * uPxStride + 1 : 0);
        scratch.ensureV(uvCount > 0 ? (uvCount - 1) * vPxStride + 1 : 0);
        byte[] yRow = scratch.yRow;
        byte[] uRow = scratch.uRow;
        byte[] vRow = scratch.vRow;

        int[] xStarts = new int[TELEMETRY_COLS];
        int[] xEnds = new int[TELEMETRY_COLS];
        int[] stepXs = new int[TELEMETRY_COLS];
        for (int bx = 0; bx < TELEMETRY_COLS; bx++) {
            int xs = (bx * imgW) / TELEMETRY_COLS;
            int xe = ((bx + 1) * imgW) / TELEMETRY_COLS;
            if (xe <= xs) {
                xe = Math.min(imgW, xs + 1);
            }
            xStarts[bx] = xs;
            xEnds[bx] = xe;
            stepXs[bx] = Math.max(1, Math.min(8, (xe - xs) / 8));
        }

        long[] sumY = new long[TELEMETRY_COLS];
        long[] sumU = new long[TELEMETRY_COLS];
        long[] sumV = new long[TELEMETRY_COLS];
        int[] countY = new int[TELEMETRY_COLS];
        int[] countUV = new int[TELEMETRY_COLS];

        for (int by = 0; by < TELEMETRY_ROWS; by++) {
            int yStart = (by * imgH) / TELEMETRY_ROWS;
            int yEnd = ((by + 1) * imgH) / TELEMETRY_ROWS;
            if (yEnd <= yStart) {
                yEnd = Math.min(imgH, yStart + 1);
            }
            int stepY = Math.max(1, Math.min(8, (yEnd - yStart) / 8));

            Arrays.fill(sumY, 0L);
            Arrays.fill(sumU, 0L);
            Arrays.fill(sumV, 0L);
            Arrays.fill(countY, 0);
            Arrays.fill(countUV, 0);

            int lastUvRow = -1;
            int uAvail = 0;
            int vAvail = 0;

            for (int y = yStart; y < yEnd; y += stepY) {
                int absY = cropTop + y;
                int yAvail = readPlaneRow(yBuf, yLimit, absY * yRowStride, cropLeft, imgW, yPxStride, yRow);
                int uvRow = absY >> 1;
                if (uvRow != lastUvRow) {
                    uAvail = readPlaneRow(uBuf, uLimit, uvRow * uRowStride, uvStartCol, uvCount, uPxStride, uRow);
                    vAvail = readPlaneRow(vBuf, vLimit, uvRow * vRowStride, uvStartCol, uvCount, vPxStride, vRow);
                    lastUvRow = uvRow;
                }

                for (int bx = 0; bx < TELEMETRY_COLS; bx++) {
                    int xs = xStarts[bx];
                    int xe = xEnds[bx];
                    int st = stepXs[bx];
                    long sy = sumY[bx];
                    long su = sumU[bx];
                    long sv = sumV[bx];
                    int cy = countY[bx];
                    int cuv = countUV[bx];

                    for (int x = xs; x < xe; x += st) {
                        int yOff = x * yPxStride;
                        if (yOff >= 0 && yOff < yAvail) {
                            sy += (yRow[yOff] & 0xFF);
                            cy++;
                        }
                        int uvRel = ((cropLeft + x) >> 1) - uvStartCol;
                        int uOff = uvRel * uPxStride;
                        int vOff = uvRel * vPxStride;
                        if (uOff >= 0 && uOff < uAvail && vOff >= 0 && vOff < vAvail) {
                            su += (uRow[uOff] & 0xFF);
                            sv += (vRow[vOff] & 0xFF);
                            cuv++;
                        }
                    }

                    sumY[bx] = sy;
                    sumU[bx] = su;
                    sumV[bx] = sv;
                    countY[bx] = cy;
                    countUV[bx] = cuv;
                }
            }

            int rowBase = by * TELEMETRY_COLS;
            for (int bx = 0; bx < TELEMETRY_COLS; bx++) {
                int blockIdx = rowBase + bx;
                outY[blockIdx] = countY[bx] > 0 ? ((float) sumY[bx] / (float) countY[bx]) : 0f;
                outU[blockIdx] = countUV[bx] > 0 ? ((float) sumU[bx] / (float) countUV[bx]) : 0f;
                outV[blockIdx] = countUV[bx] > 0 ? ((float) sumV[bx] / (float) countUV[bx]) : 0f;
            }
        }
    }

    private static int[] computeTelemetryTuple(
            long tMs,
            int imgW,
            int imgH,
            float[] prevY,
            float[] prevU,
            float[] prevV,
            float[] currY,
            float[] currU,
            float[] currV) {
        float peakSigned = 0f;
        float peakAbs = 0f;
        int blk1 = 0;
        int blk2 = 0;
        int blk4 = 0;
        int blk10 = 0;
        int minX = Integer.MAX_VALUE;
        int minY = Integer.MAX_VALUE;
        int maxX = -1;
        int maxY = -1;

        for (int by = 0; by < TELEMETRY_ROWS; by++) {
            int y0 = (by * imgH) / TELEMETRY_ROWS;
            int y1 = ((by + 1) * imgH) / TELEMETRY_ROWS;
            for (int bx = 0; bx < TELEMETRY_COLS; bx++) {
                int idx = by * TELEMETRY_COLS + bx;
                float dY = currY[idx] - prevY[idx];
                float dU = currU[idx] - prevU[idx];
                float dV = currV[idx] - prevV[idx];

                float dominant = dY;
                float absMax = Math.abs(dY);
                float absU = Math.abs(dU);
                float absV = Math.abs(dV);
                if (absU > absMax) {
                    absMax = absU;
                    dominant = dU;
                }
                if (absV > absMax) {
                    absMax = absV;
                    dominant = dV;
                }

                if (absMax > peakAbs) {
                    peakAbs = absMax;
                    peakSigned = dominant;
                }
                if (absMax >= 1.0f) {
                    blk1++;
                }
                if (absMax >= 2.0f) {
                    blk2++;
                }
                if (absMax >= 4.0f) {
                    blk4++;
                }
                if (absMax >= 10.0f) {
                    blk10++;
                }
                if (absMax >= TELEMETRY_BOUNDS_MIN_DELTA) {
                    int x0 = (bx * imgW) / TELEMETRY_COLS;
                    int x1 = ((bx + 1) * imgW) / TELEMETRY_COLS;
                    if (x0 < minX) minX = x0;
                    if (y0 < minY) minY = y0;
                    if (x1 > maxX) maxX = x1;
                    if (y1 > maxY) maxY = y1;
                }
            }
        }

        int bx = 0;
        int by = 0;
        int bw = 0;
        int bh = 0;
        if (maxX > minX && maxY > minY) {
            bx = minX;
            by = minY;
            bw = maxX - minX;
            bh = maxY - minY;
        }
        int pkDelta = clamp(Math.round(peakSigned), -255, 255);
        return new int[] { (int) tMs, pkDelta, blk1, blk2, blk4, blk10, bx, by, bw, bh };
    }

    private static Bitmap convertCropToTile(
            Image.Plane[] planes,
            Rect cropRect,
            int cx,
            int cy,
            int cw,
            int ch,
            int tileWidth,
            int tileHeight,
            int colorStandard,
            int colorRange,
            int[] argb,
            YuvRowScratch scratch) {
        int cropLeft = cropRect.left;
        int cropTop = cropRect.top;
        ByteBuffer yBuf = planes[0].getBuffer();
        ByteBuffer uBuf = planes[1].getBuffer();
        ByteBuffer vBuf = planes[2].getBuffer();
        int yRowStride = planes[0].getRowStride();
        int yPxStride = planes[0].getPixelStride();
        int uRowStride = planes[1].getRowStride();
        int uPxStride = planes[1].getPixelStride();
        int vRowStride = planes[2].getRowStride();
        int vPxStride = planes[2].getPixelStride();
        int yLimit = yBuf.limit();
        int uLimit = uBuf.limit();
        int vLimit = vBuf.limit();

        boolean isBt709 = (colorStandard == MediaFormat.COLOR_STANDARD_BT709);
        boolean isFullRange = (colorRange == MediaFormat.COLOR_RANGE_FULL);

        int cCoeff = isFullRange ? 256 : 298;
        int rV = isFullRange ? (isBt709 ? 403 : 359) : (isBt709 ? 459 : 409);
        int gU = isFullRange ? (isBt709 ? 48 : 88) : (isBt709 ? 55 : 100);
        int gV = isFullRange ? (isBt709 ? 120 : 183) : (isBt709 ? 136 : 208);
        int bU = isFullRange ? (isBt709 ? 475 : 454) : (isBt709 ? 541 : 516);
        int yOffset = isFullRange ? 0 : 16;

        int startAbsX = cropLeft + cx;
        int uvStartCol = startAbsX >> 1;
        int uvEndCol = (startAbsX + cw - 1) >> 1;
        int uvCount = Math.max(0, uvEndCol - uvStartCol + 1);
        scratch.ensureY((cw - 1) * yPxStride + 1);
        scratch.ensureU(uvCount > 0 ? (uvCount - 1) * uPxStride + 1 : 0);
        scratch.ensureV(uvCount > 0 ? (uvCount - 1) * vPxStride + 1 : 0);
        byte[] yRow = scratch.yRow;
        byte[] uRow = scratch.uRow;
        byte[] vRow = scratch.vRow;

        int lastUvRow = -1;
        int uAvail = 0;
        int vAvail = 0;
        int outIdx = 0;
        for (int row = 0; row < ch; row++) {
            int absY = cropTop + cy + row;
            int yAvail = readPlaneRow(yBuf, yLimit, absY * yRowStride, startAbsX, cw, yPxStride, yRow);
            int uvRow = absY >> 1;
            if (uvRow != lastUvRow) {
                uAvail = readPlaneRow(uBuf, uLimit, uvRow * uRowStride, uvStartCol, uvCount, uPxStride, uRow);
                vAvail = readPlaneRow(vBuf, vLimit, uvRow * vRowStride, uvStartCol, uvCount, vPxStride, vRow);
                lastUvRow = uvRow;
            }

            for (int col = 0; col < cw; col++) {
                int yOff = col * yPxStride;
                int yVal = (yOff >= 0 && yOff < yAvail) ? (yRow[yOff] & 0xFF) : 0;
                int uvRel = ((startAbsX + col) >> 1) - uvStartCol;
                int uOff = uvRel * uPxStride;
                int vOff = uvRel * vPxStride;
                int uVal = (uOff >= 0 && uOff < uAvail) ? (uRow[uOff] & 0xFF) : 128;
                int vVal = (vOff >= 0 && vOff < vAvail) ? (vRow[vOff] & 0xFF) : 128;

                int c = Math.max(0, yVal - yOffset);
                int d = uVal - 128;
                int e = vVal - 128;
                int yTerm = cCoeff * c + 128;

                int r = (yTerm + rV * e) >> 8;
                int g = (yTerm - gU * d - gV * e) >> 8;
                int b = (yTerm + bU * d) >> 8;

                if (r < 0) r = 0; else if (r > 255) r = 255;
                if (g < 0) g = 0; else if (g > 255) g = 255;
                if (b < 0) b = 0; else if (b > 255) b = 255;

                argb[outIdx++] = 0xFF000000 | (r << 16) | (g << 8) | b;
            }
        }

        Bitmap cropped = Bitmap.createBitmap(argb, cw, ch, Bitmap.Config.ARGB_8888);
        if (cw == tileWidth && ch == tileHeight) {
            return cropped;
        }
        Bitmap scaled = Bitmap.createScaledBitmap(cropped, tileWidth, tileHeight, true);
        if (scaled != cropped) {
            cropped.recycle();
        }
        return scaled;
    }

    private static String computeCropYuvHash(
            Image.Plane[] planes,
            Rect cropRect,
            int cx,
            int cy,
            int cw,
            int ch,
            YuvRowScratch scratch) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            int cropLeft = cropRect.left;
            int cropTop = cropRect.top;
            ByteBuffer yBuf = planes[0].getBuffer();
            ByteBuffer uBuf = planes[1].getBuffer();
            ByteBuffer vBuf = planes[2].getBuffer();
            int yRowStride = planes[0].getRowStride();
            int yPxStride = planes[0].getPixelStride();
            int uRowStride = planes[1].getRowStride();
            int uPxStride = planes[1].getPixelStride();
            int vRowStride = planes[2].getRowStride();
            int vPxStride = planes[2].getPixelStride();
            int yLimit = yBuf.limit();
            int uLimit = uBuf.limit();
            int vLimit = vBuf.limit();

            int startAbsX = cropLeft + cx;
            int uvW = Math.max(1, (cw + 1) >> 1);
            int uvStartCol = startAbsX >> 1;
            int uvEndCol = (startAbsX + ((uvW - 1) << 1)) >> 1;
            int uvCount = Math.max(0, uvEndCol - uvStartCol + 1);
            scratch.ensureY((cw - 1) * yPxStride + 1);
            scratch.ensureU(uvCount > 0 ? (uvCount - 1) * uPxStride + 1 : 0);
            scratch.ensureV(uvCount > 0 ? (uvCount - 1) * vPxStride + 1 : 0);
            scratch.ensureHashRows(cw, uvW * 2);
            byte[] yRow = scratch.yRow;
            byte[] uRow = scratch.uRow;
            byte[] vRow = scratch.vRow;
            byte[] rowBytes = scratch.hashYRow;
            byte[] uvRowBytes = scratch.hashUvRow;

            for (int row = 0; row < ch; row++) {
                int absY = cropTop + cy + row;
                int yAvail = readPlaneRow(yBuf, yLimit, absY * yRowStride, startAbsX, cw, yPxStride, yRow);
                if (yPxStride == 1 && yAvail >= cw) {
                    System.arraycopy(yRow, 0, rowBytes, 0, cw);
                } else {
                    for (int col = 0; col < cw; col++) {
                        int yOff = col * yPxStride;
                        rowBytes[col] = (yOff >= 0 && yOff < yAvail) ? yRow[yOff] : 0;
                    }
                }
                md.update(rowBytes, 0, cw);

                if ((row & 1) == 0) {
                    int uvRow = absY >> 1;
                    int uAvail = readPlaneRow(uBuf, uLimit, uvRow * uRowStride, uvStartCol, uvCount, uPxStride, uRow);
                    int vAvail = readPlaneRow(vBuf, vLimit, uvRow * vRowStride, uvStartCol, uvCount, vPxStride, vRow);
                    int pos = 0;
                    for (int col = 0; col < uvW; col++) {
                        int uvRel = ((startAbsX + (col << 1)) >> 1) - uvStartCol;
                        int uOff = uvRel * uPxStride;
                        int vOff = uvRel * vPxStride;
                        uvRowBytes[pos++] = (uOff >= 0 && uOff < uAvail) ? uRow[uOff] : 0;
                        uvRowBytes[pos++] = (vOff >= 0 && vOff < vAvail) ? vRow[vOff] : 0;
                    }
                    md.update(uvRowBytes, 0, pos);
                }
            }
            return toHex(md.digest());
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String computeBitmapHash(Bitmap bitmap) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            int w = bitmap.getWidth();
            int h = bitmap.getHeight();
            int[] row = new int[w];
            byte[] bytes = new byte[w * 4];
            for (int y = 0; y < h; y++) {
                bitmap.getPixels(row, 0, w, 0, y, w, 1);
                int p = 0;
                for (int x = 0; x < w; x++) {
                    int c = row[x];
                    bytes[p++] = (byte) ((c >>> 24) & 0xFF);
                    bytes[p++] = (byte) ((c >>> 16) & 0xFF);
                    bytes[p++] = (byte) ((c >>> 8) & 0xFF);
                    bytes[p++] = (byte) (c & 0xFF);
                }
                md.update(bytes, 0, p);
            }
            return toHex(md.digest());
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String toHex(byte[] digest) {
        char[] hex = new char[] { '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f' };
        char[] out = new char[digest.length * 2];
        for (int i = 0; i < digest.length; i++) {
            int b = digest[i] & 0xFF;
            out[i * 2] = hex[b >>> 4];
            out[i * 2 + 1] = hex[b & 0x0F];
        }
        return new String(out);
    }

    private static DecodedResult decodeWithRetriever(ParsedArgs parsed) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        FileMediaDataSource dataSource = null;
        Bitmap[] tiles = null;
        boolean succeeded = false;
        try {
            try {
                dataSource = new FileMediaDataSource(parsed.mp4Path);
                retriever.setDataSource(dataSource);
            } catch (Throwable err) {
                emitError("OPEN_FAILED", safeClassName(err));
                return null;
            }

            String durationRaw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (durationRaw == null || durationRaw.length() == 0) {
                emitError("MISSING_DURATION", "Video duration metadata unavailable");
                return null;
            }
            long durationMs;
            try {
                durationMs = Long.parseLong(durationRaw);
            } catch (NumberFormatException badDuration) {
                emitError("INVALID_DURATION", "Video duration metadata unparseable");
                return null;
            }
            if (durationMs < 0L) {
                emitError("INVALID_DURATION", "Video duration is negative");
                return null;
            }

            Double fps = parseCaptureFrameRate(retriever);
            int videoW = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
            int videoH = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);

            long[] windowBounds = new long[2];
            long[] requestedTimestamps = resolveWindowAndTimestamps(parsed, durationMs, windowBounds);
            int finalFrameCount = requestedTimestamps.length;

            CropSpec clampedCrop = parsed.cropSpec;
            if (parsed.cropSpec != null && videoW > 0 && videoH > 0) {
                int[] rect = clampCropRect(parsed.cropSpec, videoW, videoH);
                clampedCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
            }

            int refSrcW = clampedCrop != null ? clampedCrop.w : (videoW > 0 ? videoW : DEFAULT_TILE_MAX_DIM);
            int refSrcH = clampedCrop != null ? clampedCrop.h : (videoH > 0 ? videoH : DEFAULT_TILE_MAX_DIM);
            int effectivePerSheet = computeEffectivePerSheet(parsed.maxPerSheet, finalFrameCount, refSrcW, refSrcH, parsed.tileMaxDim);
            int firstSheetCount = Math.min(effectivePerSheet, finalFrameCount);
            GridLayout solved = solveBestGrid(firstSheetCount, refSrcW, refSrcH, parsed.tileMaxDim);
            if (solved == null) {
                solved = solveGridLayout(firstSheetCount, refSrcW, refSrcH, parsed.tileMaxDim, MIN_TILE_MAX_DIM);
            }
            int tileWidth = solved != null ? solved.tileW : computeTileSize(refSrcW, refSrcH, parsed.tileMaxDim)[0];
            int tileHeight = solved != null ? solved.tileH : computeTileSize(refSrcW, refSrcH, parsed.tileMaxDim)[1];

            tiles = new Bitmap[finalFrameCount];
            Long[] actualPtsMs = new Long[finalFrameCount];
            boolean[] usedSyncFallback = new boolean[finalFrameCount];
            String[] unscaledHashes = new String[finalFrameCount];
            int syncFallbackCount = 0;

            for (int i = 0; i < finalFrameCount; i++) {
                long requestedUs = requestedTimestamps[i] * 1000L;
                Bitmap raw = retriever.getFrameAtTime(requestedUs, MediaMetadataRetriever.OPTION_CLOSEST);
                if (raw == null) {
                    raw = retriever.getFrameAtTime(requestedUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                    if (raw != null) {
                        usedSyncFallback[i] = true;
                        syncFallbackCount++;
                    }
                }
                if (raw == null) {
                    emitError("FRAME_DECODE_FAILED", "No frame decoded at index " + i);
                    return null;
                }

                Bitmap cropped = null;
                try {
                    if (parsed.cropSpec != null) {
                        int rw = raw.getWidth();
                        int rh = raw.getHeight();
                        int[] rect = clampCropRect(parsed.cropSpec, rw, rh);
                        if (i == 0) {
                            clampedCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
                        }
                        if (rect[0] == 0 && rect[1] == 0 && rect[2] == rw && rect[3] == rh) {
                            cropped = raw;
                        } else {
                            cropped = Bitmap.createBitmap(raw, rect[0], rect[1], rect[2], rect[3]);
                        }
                    } else {
                        cropped = raw;
                    }

                    int srcW = cropped.getWidth();
                    int srcH = cropped.getHeight();
                    if (i == 0 && (srcW != refSrcW || srcH != refSrcH)) {
                        refSrcW = srcW;
                        refSrcH = srcH;
                        GridLayout recalc = solveBestGrid(firstSheetCount, srcW, srcH, parsed.tileMaxDim);
                        if (recalc != null) {
                            tileWidth = recalc.tileW;
                            tileHeight = recalc.tileH;
                        }
                    }

                    unscaledHashes[i] = computeBitmapHash(cropped);
                    Bitmap tile = (srcW == tileWidth && srcH == tileHeight)
                            ? cropped
                            : Bitmap.createScaledBitmap(cropped, tileWidth, tileHeight, true);
                    tiles[i] = tile;
                    actualPtsMs[i] = null;
                } finally {
                    if (cropped != null && cropped != tiles[i] && cropped != raw) {
                        cropped.recycle();
                    }
                    if (raw != tiles[i]) {
                        raw.recycle();
                    }
                }
            }

            succeeded = true;
            return new DecodedResult(
                    "retriever_fallback",
                    durationMs,
                    fps,
                    finalFrameCount,
                    windowBounds[0],
                    windowBounds[1],
                    clampedCrop,
                    tiles,
                    requestedTimestamps,
                    actualPtsMs,
                    usedSyncFallback,
                    syncFallbackCount,
                    unscaledHashes,
                    tileWidth,
                    tileHeight,
                    refSrcW,
                    refSrcH,
                    null,
                    null);
        } finally {
            if (!succeeded && tiles != null) {
                recycleUniqueBitmaps(tiles);
            }
            try {
                retriever.release();
            } catch (Throwable ignored) {
                // Ignore release failure during teardown.
            }
            if (dataSource != null) {
                try {
                    dataSource.close();
                } catch (IOException ignored) {
                    // Ignore close failure during teardown.
                }
            }
        }
    }

    private static int writeContactSheetsAndJson(ParsedArgs parsed, DecodedResult decoded) {
        int finalFrameCount = decoded.frameCount;
        int effectivePerSheet = computeEffectivePerSheet(
                parsed.maxPerSheet,
                finalFrameCount,
                decoded.refSrcW,
                decoded.refSrcH,
                parsed.tileMaxDim);
        long finalSpanMs = finalFrameCount > 1
                ? Math.max(0L, decoded.requestedMs[finalFrameCount - 1] - decoded.requestedMs[0])
                : 0L;
        int effectiveIntervalMs = finalFrameCount > 1
                ? (int) Math.round((double) finalSpanMs / (double) (finalFrameCount - 1))
                : 0;

        int sheetCount = (finalFrameCount + effectivePerSheet - 1) / effectivePerSheet;
        int firstGridCols = 0;
        int firstGridRows = 0;
        int firstSheetWidth = 0;
        int firstSheetHeight = 0;
        int tileWidth = decoded.tileWidth;
        int tileHeight = decoded.tileHeight;
        int duplicateFrameCount = 0;

        StringBuilder framesJson = new StringBuilder();
        framesJson.append('[');
        StringBuilder sheetsJson = new StringBuilder();
        sheetsJson.append('[');
        Typeface badgeTypeface = loadBadgeTypeface();

        for (int s = 0; s < sheetCount; s++) {
            int sheetFrameStart = s * effectivePerSheet;
            int sheetFrameCount = Math.min(effectivePerSheet, finalFrameCount - sheetFrameStart);
            GridLayout solved = solveBestGrid(sheetFrameCount, decoded.refSrcW, decoded.refSrcH, parsed.tileMaxDim);
            if (solved == null) {
                solved = solveGridLayout(sheetFrameCount, decoded.refSrcW, decoded.refSrcH, parsed.tileMaxDim, MIN_TILE_MAX_DIM);
            }
            int gridCols = solved != null ? solved.cols : 1;
            int gridRows = solved != null ? solved.rows : sheetFrameCount;
            int sheetWidth = gridCols * tileWidth + Math.max(0, gridCols - 1) * GRID_GAP_PX;
            int sheetHeight = gridRows * tileHeight + Math.max(0, gridRows - 1) * GRID_GAP_PX;
            String sheetPath = resolveSheetPath(parsed.outputPngPath, s, sheetCount);

            Bitmap sheet = null;
            try {
                sheet = Bitmap.createBitmap(sheetWidth, sheetHeight, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(sheet);
                canvas.drawColor(GRID_BG_COLOR);

                for (int localIdx = 0; localIdx < sheetFrameCount; localIdx++) {
                    int globalIdx = sheetFrameStart + localIdx;
                    Bitmap tile = decoded.tiles[globalIdx];
                    long reqMs = decoded.requestedMs[globalIdx];
                    Long actualMsObj = decoded.actualPtsMs[globalIdx];
                    long badgeMs = actualMsObj != null ? actualMsObj.longValue() : reqMs;

                    boolean isBlank = isTileBlankOrUniform(tile);
                    Integer exactDupOf = findExactDuplicateIndex(decoded, globalIdx);
                    boolean isDuplicatePrev = false;
                    if (globalIdx > 0) {
                        if (exactDupOf != null && exactDupOf.intValue() == globalIdx - 1) {
                            isDuplicatePrev = true;
                        } else if (decoded.unscaledHashes[globalIdx] != null
                                && decoded.unscaledHashes[globalIdx].equals(decoded.unscaledHashes[globalIdx - 1])) {
                            isDuplicatePrev = true;
                        } else if (tile == decoded.tiles[globalIdx - 1] || tile.sameAs(decoded.tiles[globalIdx - 1])) {
                            isDuplicatePrev = true;
                        }
                    }
                    if (isDuplicatePrev) {
                        duplicateFrameCount++;
                    }

                    int row = localIdx / gridCols;
                    int col = localIdx % gridCols;
                    int dstLeft = col * (tileWidth + GRID_GAP_PX);
                    int dstTop = row * (tileHeight + GRID_GAP_PX);
                    Rect srcRect = new Rect(0, 0, tile.getWidth(), tile.getHeight());
                    Rect dstRect = new Rect(dstLeft, dstTop, dstLeft + tileWidth, dstTop + tileHeight);
                    canvas.drawBitmap(tile, srcRect, dstRect, null);
                    if (badgeTypeface != null) {
                        drawTimestampBadge(canvas, dstLeft, dstTop, tileWidth, tileHeight, badgeMs, badgeTypeface);
                    }

                    if (globalIdx > 0) {
                        framesJson.append(',');
                    }
                    framesJson.append("{\"index\":").append(globalIdx)
                            .append(",\"sheetIndex\":").append(s)
                            .append(",\"row\":").append(row)
                            .append(",\"col\":").append(col)
                            .append(",\"requestedMs\":").append(reqMs)
                            .append(",\"actualPtsMs\":").append(actualMsObj != null ? Long.toString(actualMsObj.longValue()) : "null")
                            .append(",\"isBlank\":").append(isBlank)
                            .append(",\"usedSyncFallback\":").append(decoded.usedSyncFallback[globalIdx])
                            .append(",\"isDuplicateOfPrevious\":").append(isDuplicatePrev)
                            .append(",\"exactDuplicateOf\":").append(exactDupOf != null ? Integer.toString(exactDupOf.intValue()) : "null")
                            .append('}');
                }

                FileOutputStream fos = null;
                try {
                    fos = new FileOutputStream(sheetPath);
                    if (!sheet.compress(Bitmap.CompressFormat.PNG, 100, fos)) {
                        emitError("PNG_ENCODE_FAILED", "Bitmap.compress returned false");
                        return 5;
                    }
                    fos.flush();
                } catch (IOException ioErr) {
                    emitError("OUTPUT_WRITE_FAILED", safeClassName(ioErr));
                    return 5;
                } finally {
                    if (fos != null) {
                        try {
                            fos.close();
                        } catch (IOException ignored) {
                            // Ignore close failure after write attempt.
                        }
                    }
                }

                if (s == 0) {
                    firstGridCols = gridCols;
                    firstGridRows = gridRows;
                    firstSheetWidth = sheetWidth;
                    firstSheetHeight = sheetHeight;
                }
                if (s > 0) {
                    sheetsJson.append(',');
                }
                sheetsJson.append("{\"index\":").append(s)
                        .append(",\"path\":\"").append(sanitizeJson(sheetPath)).append("\"")
                        .append(",\"gridCols\":").append(gridCols)
                        .append(",\"gridRows\":").append(gridRows)
                        .append(",\"sheetWidth\":").append(sheetWidth)
                        .append(",\"sheetHeight\":").append(sheetHeight)
                        .append(",\"frameStart\":").append(sheetFrameStart)
                        .append(",\"frameCount\":").append(sheetFrameCount)
                        .append('}');
            } finally {
                if (sheet != null) {
                    sheet.recycle();
                }
            }
        }
        framesJson.append(']');
        sheetsJson.append(']');

        StringBuilder out = new StringBuilder();
        out.append("{\"status\":\"ok\"")
                .append(",\"decodeEngine\":\"").append(decoded.decodeEngine).append("\"")
                .append(",\"videoDurationMs\":").append(decoded.durationMs)
                .append(",\"fps\":").append(decoded.fps != null ? Double.toString(decoded.fps.doubleValue()) : "null")
                .append(",\"frameCount\":").append(finalFrameCount)
                .append(",\"sheetCount\":").append(sheetCount)
                .append(",\"gridCols\":").append(firstGridCols)
                .append(",\"gridRows\":").append(firstGridRows)
                .append(",\"sheetWidth\":").append(firstSheetWidth)
                .append(",\"sheetHeight\":").append(firstSheetHeight)
                .append(",\"tileWidth\":").append(tileWidth)
                .append(",\"tileHeight\":").append(tileHeight)
                .append(",\"effectiveIntervalMs\":").append(effectiveIntervalMs)
                .append(",\"activeWindowStartMs\":").append(decoded.windowStartMs)
                .append(",\"activeWindowEndMs\":").append(decoded.windowEndMs);
        if (decoded.effectiveCrop != null) {
            out.append(",\"effectiveCrop\":{\"x\":").append(decoded.effectiveCrop.x)
                    .append(",\"y\":").append(decoded.effectiveCrop.y)
                    .append(",\"width\":").append(decoded.effectiveCrop.w)
                    .append(",\"height\":").append(decoded.effectiveCrop.h)
                    .append('}');
        }
        out.append(",\"syncFallbackCount\":").append(decoded.syncFallbackCount)
                .append(",\"duplicateFrameCount\":").append(duplicateFrameCount);
        if (decoded.telemetryTuples != null) {
            out.append(",\"telemetrySchema\":[\"tMs\",\"pkDelta\",\"blk1\",\"blk2\",\"blk4\",\"blk10\",\"x\",\"y\",\"w\",\"h\"]")
                    .append(",\"telemetryGrid\":{\"cols\":").append(TELEMETRY_COLS)
                    .append(",\"rows\":").append(TELEMETRY_ROWS)
                    .append(",\"coordSpace\":\"recording\",\"boundsMinBlockDelta\":2,\"planes\":\"YUV\"}");
            if (decoded.telemetryUnionBounds != null) {
                out.append(",\"telemetryUnionBounds\":{\"x\":").append(decoded.telemetryUnionBounds.x)
                        .append(",\"y\":").append(decoded.telemetryUnionBounds.y)
                        .append(",\"width\":").append(decoded.telemetryUnionBounds.w)
                        .append(",\"height\":").append(decoded.telemetryUnionBounds.h)
                        .append('}');
            } else {
                out.append(",\"telemetryUnionBounds\":null");
            }
            out.append(",\"telemetry\":[");
            for (int i = 0; i < decoded.telemetryTuples.size(); i++) {
                if (i > 0) {
                    out.append(',');
                }
                int[] t = decoded.telemetryTuples.get(i);
                out.append('[');
                for (int c = 0; c < t.length; c++) {
                    if (c > 0) {
                        out.append(',');
                    }
                    out.append(t[c]);
                }
                out.append(']');
            }
            out.append(']');
        }
        out.append(",\"sheets\":").append(sheetsJson.toString())
                .append(",\"frames\":").append(framesJson.toString())
                .append('}');
        System.out.println(out.toString());
        System.out.flush();
        return 0;
    }

    private static Integer findExactDuplicateIndex(DecodedResult decoded, int idx) {
        Long pts = decoded.actualPtsMs[idx];
        String hash = decoded.unscaledHashes[idx];
        for (int j = 0; j < idx; j++) {
            if (pts != null && decoded.actualPtsMs[j] != null && pts.longValue() == decoded.actualPtsMs[j].longValue()) {
                return Integer.valueOf(j);
            }
            if (hash != null && hash.equals(decoded.unscaledHashes[j])) {
                return Integer.valueOf(j);
            }
        }
        return null;
    }

    private static void recycleUniqueBitmaps(Bitmap[] bitmaps) {
        for (int i = 0; i < bitmaps.length; i++) {
            Bitmap b = bitmaps[i];
            if (b == null) {
                continue;
            }
            boolean duplicateRef = false;
            for (int j = 0; j < i; j++) {
                if (bitmaps[j] == b) {
                    duplicateRef = true;
                    break;
                }
            }
            if (!duplicateRef && !b.isRecycled()) {
                b.recycle();
            }
        }
    }

    private static int computeEffectivePerSheet(int maxPerSheet, int finalFrameCount, int refSrcW, int refSrcH, int tileMaxDim) {
        if (maxPerSheet > 0) {
            return maxPerSheet;
        }
        GridLayout singleFit = solveBestGrid(finalFrameCount, refSrcW, refSrcH, tileMaxDim);
        if (singleFit != null) {
            return finalFrameCount;
        }
        return findMaxSingleSheetCapacity(finalFrameCount, refSrcW, refSrcH, tileMaxDim);
    }

    private static int parseVideoDimMetadata(MediaMetadataRetriever retriever, int key) {
        String raw = retriever.extractMetadata(key);
        if (raw == null || raw.length() == 0) {
            return 0;
        }
        try {
            int val = Integer.parseInt(raw.trim());
            return val > 0 ? val : 0;
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private static Double parseCaptureFrameRate(MediaMetadataRetriever retriever) {
        String raw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CAPTURE_FRAMERATE);
        if (raw == null || raw.length() == 0) {
            return null;
        }
        try {
            double val = Double.parseDouble(raw.trim());
            return (Double.isFinite(val) && val > 0.0) ? Double.valueOf(val) : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static int[] clampCropRect(CropSpec cropSpec, int frameW, int frameH) {
        int cx = clamp(cropSpec.x, 0, Math.max(0, frameW - 1));
        int cy = clamp(cropSpec.y, 0, Math.max(0, frameH - 1));
        int cw = clamp(cropSpec.w, 1, Math.max(1, frameW - cx));
        int ch = clamp(cropSpec.h, 1, Math.max(1, frameH - cy));
        return new int[] { cx, cy, cw, ch };
    }

    private static int[] computeTileSize(int srcW, int srcH, int tileMaxDim) {
        double maxDim = (double) Math.max(srcW, srcH);
        double scale = maxDim > (double) tileMaxDim ? ((double) tileMaxDim / maxDim) : 1.0;
        return new int[] {
            Math.max(1, (int) Math.round((double) srcW * scale)),
            Math.max(1, (int) Math.round((double) srcH * scale)),
        };
    }

    private static GridLayout solveBestGrid(int count, int srcW, int srcH, int tileMaxDim) {
        GridLayout primary = solveGridLayout(count, srcW, srcH, tileMaxDim, MIN_CRISP_TILE_LONG_EDGE);
        if (primary != null) {
            return primary;
        }
        return solveGridLayout(count, srcW, srcH, tileMaxDim, FALLBACK_CRISP_TILE_LONG_EDGE);
    }

    private static int findMaxSingleSheetCapacity(int requestedCount, int srcW, int srcH, int tileMaxDim) {
        int upper = Math.min(requestedCount, MAX_FRAME_COUNT);
        for (int k = upper; k >= 2; k--) {
            if (solveBestGrid(k, srcW, srcH, tileMaxDim) != null) {
                return k;
            }
        }
        return 1;
    }

    private static GridLayout solveGridLayout(int count, int srcW, int srcH, int tileMaxDim, int minCrispLongEdge) {
        int n = Math.max(1, count);
        int safeW = Math.max(1, srcW);
        int safeH = Math.max(1, srcH);
        double maxSrc = (double) Math.max(safeW, safeH);
        double baseMaxScale = Math.min(1.0, (double) tileMaxDim / maxSrc);

        GridLayout best = null;
        double bestScore = -1.0;

        for (int cols = 1; cols <= n; cols++) {
            int rows = (n + cols - 1) / cols;
            int gapW = Math.max(0, cols - 1) * GRID_GAP_PX;
            int gapH = Math.max(0, rows - 1) * GRID_GAP_PX;
            int availW = MAX_SHEET_DIM_PX - gapW;
            int availH = MAX_SHEET_DIM_PX - gapH;
            if (availW <= 0 || availH <= 0) {
                continue;
            }
            double scaleW = (double) availW / ((double) cols * (double) safeW);
            double scaleH = (double) availH / ((double) rows * (double) safeH);
            double areaScale = Math.sqrt((double) MAX_SHEET_PIXELS / ((double) cols * (double) safeW * (double) rows * (double) safeH));
            double scale = Math.min(baseMaxScale, Math.min(scaleW, Math.min(scaleH, areaScale)));
            if (scale <= 0.0) {
                continue;
            }
            int tileW = Math.max(1, (int) Math.floor((double) safeW * scale));
            int tileH = Math.max(1, (int) Math.floor((double) safeH * scale));
            int sheetW = cols * tileW + gapW;
            int sheetH = rows * tileH + gapH;
            int shrinkGuard = 0;
            while ((sheetW > MAX_SHEET_DIM_PX || sheetH > MAX_SHEET_DIM_PX
                    || ((long) sheetW * (long) sheetH) > MAX_SHEET_PIXELS) && tileW > 1 && tileH > 1 && shrinkGuard < 200) {
                double ratio = Math.min(0.98, Math.min(
                        (double) availW / (double) Math.max(1, sheetW - gapW),
                        (double) availH / (double) Math.max(1, sheetH - gapH)));
                int nextW = Math.max(1, Math.min(tileW - 1, (int) Math.floor((double) tileW * ratio)));
                int nextH = Math.max(1, (int) Math.round((double) safeH * ((double) nextW / (double) safeW)));
                tileW = nextW;
                tileH = nextH;
                sheetW = cols * tileW + gapW;
                sheetH = rows * tileH + gapH;
                shrinkGuard++;
            }
            if (sheetW > MAX_SHEET_DIM_PX || sheetH > MAX_SHEET_DIM_PX
                    || ((long) sheetW * (long) sheetH) > MAX_SHEET_PIXELS) {
                continue;
            }
            if (Math.max(tileW, tileH) < minCrispLongEdge) {
                continue;
            }

            long tileArea = (long) tileW * (long) tileH;
            double wasteRatio = (double) (cols * rows - n) / (double) (cols * rows);
            double sheetAspect = (double) sheetW / (double) Math.max(1, sheetH);
            double aspectPenalty = 0.0;
            if (sheetAspect < TARGET_SHEET_ASPECT_MIN) {
                aspectPenalty = Math.log(TARGET_SHEET_ASPECT_MIN / Math.max(0.05, sheetAspect));
            } else if (sheetAspect > TARGET_SHEET_ASPECT_MAX) {
                aspectPenalty = Math.log(sheetAspect / TARGET_SHEET_ASPECT_MAX);
            }
            double score = (double) tileArea * (1.0 - 0.12 * wasteRatio) / (1.0 + 0.18 * aspectPenalty);
            if (best == null || score > bestScore) {
                bestScore = score;
                best = new GridLayout(cols, rows, tileW, tileH, sheetW, sheetH);
            }
        }
        return best;
    }

    private static Typeface loadBadgeTypeface() {
        for (int i = 0; i < BADGE_FONT_PATHS.length; i++) {
            File fontFile = new File(BADGE_FONT_PATHS[i]);
            if (fontFile.exists() && fontFile.canRead()) {
                try {
                    Typeface tf = Typeface.createFromFile(fontFile);
                    if (tf != null) {
                        return tf;
                    }
                } catch (Throwable ignored) {
                    // Try next candidate system font file.
                }
            }
        }
        return null;
    }

    private static void drawTimestampBadge(
            Canvas canvas,
            int tileLeft,
            int tileTop,
            int tileWidth,
            int tileHeight,
            long timestampMs,
            Typeface typeface) {
        int minTileDim = Math.max(1, Math.min(tileWidth, tileHeight));
        float textSize = Math.max(12f, Math.min(28f, (float) minTileDim * 0.045f));
        float padH = Math.max(5f, textSize * 0.42f);
        float padV = Math.max(3f, textSize * 0.25f);
        float margin = Math.max(4f, textSize * 0.35f);
        float radius = Math.max(4f, textSize * 0.30f);

        String label = timestampMs + "ms";
        Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        textPaint.setColor(Color.WHITE);
        textPaint.setTextSize(textSize);
        textPaint.setTypeface(typeface);
        textPaint.setFakeBoldText(true);

        float textWidth = textPaint.measureText(label);
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float textHeight = fm.descent - fm.ascent;

        float pillLeft = (float) tileLeft + margin;
        float pillTop = (float) tileTop + margin;
        float pillRight = Math.min((float) (tileLeft + tileWidth) - margin, pillLeft + textWidth + padH * 2f);
        float pillBottom = Math.min((float) (tileTop + tileHeight) - margin, pillTop + textHeight + padV * 2f);

        Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        bgPaint.setColor(BADGE_BG_COLOR);
        RectF pillRect = new RectF(pillLeft, pillTop, pillRight, pillBottom);
        canvas.drawRoundRect(pillRect, radius, radius, bgPaint);

        float baseline = pillTop + padV - fm.ascent;
        canvas.drawText(label, pillLeft + padH, baseline, textPaint);
    }

    private static String resolveSheetPath(String outputPngPath, int sheetIndex, int sheetCount) {
        if (sheetCount <= 1) {
            return outputPngPath;
        }
        String prefix = outputPngPath;
        if (outputPngPath.length() > 4 && outputPngPath.toLowerCase(Locale.ROOT).endsWith(".png")) {
            prefix = outputPngPath.substring(0, outputPngPath.length() - 4);
        }
        return prefix + "_" + sheetIndex + ".png";
    }

    private static CropSpec parseCrop(String raw) {
        String[] parts = raw.split(",", -1);
        if (parts.length != 4) {
            throw new IllegalArgumentException("Crop must have 4 comma-separated integers");
        }
        int x = Integer.parseInt(parts[0].trim());
        int y = Integer.parseInt(parts[1].trim());
        int w = Integer.parseInt(parts[2].trim());
        int h = Integer.parseInt(parts[3].trim());
        if (w <= 0 || h <= 0) {
            throw new IllegalArgumentException("Crop width and height must be positive");
        }
        return new CropSpec(x, y, w, h);
    }

    private static boolean isTileBlankOrUniform(Bitmap bitmap) {
        int w = bitmap.getWidth();
        int h = bitmap.getHeight();
        if (w <= 0 || h <= 0) {
            return true;
        }

        int stepX = Math.max(1, w / BLANK_SAMPLE_GRID);
        int stepY = Math.max(1, h / BLANK_SAMPLE_GRID);

        boolean allBlack = true;
        boolean allUniform = true;
        boolean hasRef = false;
        int refR = 0;
        int refG = 0;
        int refB = 0;
        int refA = 0;

        for (int y = 0; y < h; y += stepY) {
            for (int x = 0; x < w; x += stepX) {
                int pixel = bitmap.getPixel(x, y);
                int r = Color.red(pixel);
                int g = Color.green(pixel);
                int b = Color.blue(pixel);
                int a = Color.alpha(pixel);

                if (a > 0 && (r > BLANK_BLACK_THRESHOLD || g > BLANK_BLACK_THRESHOLD || b > BLANK_BLACK_THRESHOLD)) {
                    allBlack = false;
                }

                if (!hasRef) {
                    refR = r;
                    refG = g;
                    refB = b;
                    refA = a;
                    hasRef = true;
                } else if (Math.abs(r - refR) > UNIFORM_CHANNEL_TOLERANCE
                        || Math.abs(g - refG) > UNIFORM_CHANNEL_TOLERANCE
                        || Math.abs(b - refB) > UNIFORM_CHANNEL_TOLERANCE
                        || Math.abs(a - refA) > UNIFORM_CHANNEL_TOLERANCE) {
                    allUniform = false;
                }

                if (!allBlack && !allUniform) {
                    return false;
                }
            }
        }
        return allBlack || allUniform;
    }

    private static int clamp(int value, int min, int max) {
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }

    private static long clampLong(long value, long min, long max) {
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }

    private static String safeClassName(Throwable err) {
        String rawName = err.getClass().getSimpleName();
        StringBuilder safe = new StringBuilder();
        for (int i = 0; i < rawName.length(); i++) {
            char c = rawName.charAt(i);
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '$') {
                safe.append(c);
            }
        }
        return safe.length() > 0 ? safe.toString() : "Throwable";
    }

    private static void emitError(String code, String detail) {
        String safeCode = sanitizeJson(code);
        String safeDetail = sanitizeJson(detail);
        System.err.println("{\"status\":\"error\",\"code\":\"" + safeCode + "\",\"message\":\"" + safeDetail + "\"}");
        System.err.flush();
    }

    private static String sanitizeJson(String input) {
        if (input == null) {
            return "";
        }
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < input.length(); i++) {
            char c = input.charAt(i);
            if (c == '\\' || c == '"') {
                out.append('\\').append(c);
            } else if (c >= 0x20 && c <= 0x7e) {
                out.append(c);
            }
        }
        return out.toString();
    }
}
