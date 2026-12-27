// SPDX-License-Identifier: MIT
// Clean-room implementation of devgen.DevGenSlice for DevGen Lite.
// Extracts frames from a local MP4 via MediaMetadataRetriever with optional
// intervalMs density, auto-trim of static lead-in/lead-out, auto-crop of the
// moving region, and multi-sheet PNG output (max 9 tiles per sheet).

package devgen;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.media.MediaDataSource;
import android.media.MediaMetadataRetriever;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;

/**
 * Stateless Android MP4 contact-sheet extractor executed via app_process under shell UID (2000).
 *
 * Usage:
 *   DevGenSlice <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [cropX,cropY,cropW,cropH|none] [key=value...]
 *
 * Optional key=value flags:
 * - intervalMs=<16..500>: derive frame count dynamically across active window (up to 24).
 * - autoTrim=<true|false>: trim static lead-in/lead-out frames while keeping anchor frames.
 * - autoCrop=<true|false>: crop to moving-region bounding box when no explicit crop is supplied.
 * - maxPerSheet=<1..9>: maximum tiles per PNG contact sheet (default 9, 3x3).
 * - startMs=<>=0>: explicit window start timestamp in ms, clamped to [0, videoDurationMs].
 * - endMs=<>=0>: explicit window end timestamp in ms, clamped to [0, videoDurationMs].
 *
 * Constraints:
 * - frameCount: integer clamped to [2, 24] (default 6 if empty).
 * - tileMaxDim: integer clamped to [120, 1080] (default 720).
 * - crop: optional x,y,w,h in video pixel coordinates, clamped safely to frame bounds (never upscaled).
 *
 * Privacy and safety invariants:
 * - Zero network, subprocess, VMRuntime, or hidden-API operations.
 * - Writes only to the explicitly supplied outputPngPath (or <prefix>_<idx>.png for multi-sheet).
 * - Never emits raw exception messages or Java stack traces.
 */
public final class DevGenSlice {
    private static final int MIN_FRAME_COUNT = 2;
    private static final int MAX_FRAME_COUNT = 24;
    private static final int DEFAULT_FRAME_COUNT = 6;

    private static final int MIN_TILE_MAX_DIM = 120;
    private static final int MAX_TILE_MAX_DIM = 1080;
    private static final int DEFAULT_TILE_MAX_DIM = 720;

    private static final int MIN_INTERVAL_MS = 16;
    private static final int MAX_INTERVAL_MS = 500;
    private static final long SHORT_ANIM_WINDOW_MS = 400L;
    private static final int ADAPTIVE_SHORT_MAX_FRAMES = 9;

    private static final int MIN_PER_SHEET = 1;
    private static final int MAX_PER_SHEET = 9;
    private static final int DEFAULT_PER_SHEET = 9;

    private static final int BLANK_BLACK_THRESHOLD = 5;
    private static final int UNIFORM_CHANNEL_TOLERANCE = 2;
    private static final int BLANK_SAMPLE_GRID = 16;

    private static final int PROBE_MAX_DIM = 160;
    private static final int PROBE_MIN_COUNT = 10;
    private static final int PROBE_MAX_COUNT = 28;
    private static final int DIFF_CHANNEL_THRESHOLD = 18;
    private static final int MIN_CLUSTER_PIXELS = 6;
    private static final int MIN_CLUSTER_NEIGHBORS = 2;
    private static final int AUTO_CROP_MIN_PAD_PX = 64;
    private static final double AUTO_CROP_PAD_RATIO = 0.20;
    private static final double AUTO_CROP_MAX_AREA_RATIO = 0.85;
    private static final int FOCUS_PROBE_BOX_PX = 576;
    private static final long MAX_TILE_CACHE_BYTES = 24L * 1024L * 1024L;
    private static final long MAX_SINGLE_TILE_CACHE_BYTES = 2L * 1024L * 1024L;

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

    private static final class DiffResult {
        final int filteredCount;
        final int minX;
        final int minY;
        final int maxX;
        final int maxY;

        DiffResult(int filteredCount, int minX, int minY, int maxX, int maxY) {
            this.filteredCount = filteredCount;
            this.minX = minX;
            this.minY = minY;
            this.maxX = maxX;
            this.maxY = maxY;
        }
    }

    private static final class CandidatePlan {
        final long[] timestamps;
        final int[] motionEnergy;
        final Bitmap[] cachedTiles;
        final boolean[] cachedSyncFallback;
        final int droppedDuplicates;
        final boolean autoCropApplied;
        final CropSpec autoCrop;

        CandidatePlan(
                long[] timestamps,
                int[] motionEnergy,
                Bitmap[] cachedTiles,
                boolean[] cachedSyncFallback,
                int droppedDuplicates,
                boolean autoCropApplied,
                CropSpec autoCrop) {
            this.timestamps = timestamps;
            this.motionEnergy = motionEnergy;
            this.cachedTiles = cachedTiles;
            this.cachedSyncFallback = cachedSyncFallback;
            this.droppedDuplicates = droppedDuplicates;
            this.autoCropApplied = autoCropApplied;
            this.autoCrop = autoCrop;
        }
    }

    private static final class MotionAnalysis {
        final long windowStartMs;
        final long windowEndMs;
        final boolean autoTrimApplied;
        final boolean autoCropApplied;
        final CropSpec autoCrop;

        MotionAnalysis(long windowStartMs, long windowEndMs, boolean autoTrimApplied, boolean autoCropApplied, CropSpec autoCrop) {
            this.windowStartMs = windowStartMs;
            this.windowEndMs = windowEndMs;
            this.autoTrimApplied = autoTrimApplied;
            this.autoCropApplied = autoCropApplied;
            this.autoCrop = autoCrop;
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
        if (args == null || args.length < 3 || args.length > 12) {
            emitError("INVALID_ARGS", "Expected 3 to 12 arguments: <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [crop|none] [key=value...]");
            return 2;
        }

        String mp4Path = args[0];
        String outputPngPath = args[1];
        if (mp4Path == null || mp4Path.length() == 0 || outputPngPath == null || outputPngPath.length() == 0) {
            emitError("INVALID_ARGS", "mp4Path and outputPngPath must be non-empty");
            return 2;
        }

        int frameCount;
        int tileMaxDim = DEFAULT_TILE_MAX_DIM;
        CropSpec cropSpec = null;
        int[] focusPoint = null;
        int intervalMs = 0;
        boolean autoTrim = false;
        boolean autoCrop = false;
        int maxPerSheet = DEFAULT_PER_SHEET;
        long explicitStartMs = -1L;
        long explicitEndMs = -1L;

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
                    return 2;
                }
                String key = token.substring(0, eq);
                String val = token.substring(eq + 1);
                if ("intervalMs".equals(key)) {
                    intervalMs = clamp(Integer.parseInt(val), MIN_INTERVAL_MS, MAX_INTERVAL_MS);
                } else if ("autoTrim".equals(key)) {
                    autoTrim = parseBooleanStrict(val);
                } else if ("autoCrop".equals(key)) {
                    autoCrop = parseBooleanStrict(val);
                } else if ("maxPerSheet".equals(key)) {
                    maxPerSheet = clamp(Integer.parseInt(val), MIN_PER_SHEET, MAX_PER_SHEET);
                } else if ("startMs".equals(key)) {
                    long parsed = Long.parseLong(val);
                    if (parsed < 0L) {
                        emitError("INVALID_ARGS", "startMs must be non-negative");
                        return 2;
                    }
                    explicitStartMs = parsed;
                } else if ("endMs".equals(key)) {
                    long parsed = Long.parseLong(val);
                    if (parsed < 0L) {
                        emitError("INVALID_ARGS", "endMs must be non-negative");
                        return 2;
                    }
                    explicitEndMs = parsed;
                } else if ("focusPoint".equals(key)) {
                    focusPoint = parsePoint(val);
                } else {
                    emitError("INVALID_ARGS", "Unknown option key");
                    return 2;
                }
            }
        } catch (IllegalArgumentException badArg) {
            emitError("INVALID_ARGS", "Failed to parse argument");
            return 2;
        }

        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        FileMediaDataSource dataSource = null;
        Bitmap prevTile = null;
        Bitmap[] cachedTiles = null;
        try {
            try {
                dataSource = new FileMediaDataSource(mp4Path);
                retriever.setDataSource(dataSource);
            } catch (Throwable err) {
                emitError("OPEN_FAILED", safeClassName(err));
                return 3;
            }

            String durationRaw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            long durationMs;
            if (durationRaw == null || durationRaw.length() == 0) {
                emitError("MISSING_DURATION", "Video duration metadata unavailable");
                return 3;
            }
            try {
                durationMs = Long.parseLong(durationRaw);
            } catch (NumberFormatException badDuration) {
                emitError("INVALID_DURATION", "Video duration metadata unparseable");
                return 3;
            }
            if (durationMs < 0L) {
                emitError("INVALID_DURATION", "Video duration is negative");
                return 3;
            }

            long windowStartMs = 0L;
            long windowEndMs = durationMs;
            boolean hasExplicitWindow = false;
            if (explicitStartMs >= 0L || explicitEndMs >= 0L) {
                long ws = explicitStartMs >= 0L ? clampLong(explicitStartMs, 0L, durationMs) : 0L;
                long we = explicitEndMs >= 0L ? clampLong(explicitEndMs, 0L, durationMs) : durationMs;
                if (we > ws) {
                    windowStartMs = ws;
                    windowEndMs = we;
                    hasExplicitWindow = true;
                }
            }
            boolean effectiveAutoTrim = !hasExplicitWindow && autoTrim;
            boolean dropSettledDuplicates = autoTrim;
            boolean autoTrimApplied = false;
            boolean autoCropApplied = false;
            CropSpec effectiveCrop = cropSpec;
            int videoW = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
            int videoH = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
            CropSpec probeCrop = cropSpec;
            if (probeCrop == null && focusPoint != null && videoW > 0 && videoH > 0) {
                probeCrop = buildFocusProbeCrop(focusPoint, videoW, videoH);
            }

            if (!hasExplicitWindow && durationMs > 0L && (effectiveAutoTrim || (autoCrop && cropSpec == null))) {
                MotionAnalysis analysis = analyzeMotion(retriever, durationMs, effectiveAutoTrim, autoCrop && cropSpec == null, probeCrop, cropSpec == null && probeCrop != null);
                windowStartMs = analysis.windowStartMs;
                windowEndMs = analysis.windowEndMs;
                autoTrimApplied = analysis.autoTrimApplied;
                if (analysis.autoCropApplied && analysis.autoCrop != null) {
                    effectiveCrop = analysis.autoCrop;
                    autoCropApplied = true;
                }
            }

            long windowSpanMs = Math.max(0L, windowEndMs - windowStartMs);
            int candidateFrameCount = frameCount;
            if (intervalMs > 0 && windowSpanMs > 0L) {
                int derived = (int) Math.floor((double) windowSpanMs / (double) intervalMs) + 1;
                candidateFrameCount = clamp(derived, MIN_FRAME_COUNT, MAX_FRAME_COUNT);
            } else if (autoTrimApplied && windowSpanMs > 0L && windowSpanMs <= SHORT_ANIM_WINDOW_MS
                    && frameCount <= DEFAULT_FRAME_COUNT) {
                // Automatically tighten short active animations down to 16ms (up to a single 3x3 sheet).
                int derived = (int) Math.floor((double) windowSpanMs / (double) MIN_INTERVAL_MS) + 1;
                candidateFrameCount = clamp(derived, MIN_FRAME_COUNT, ADAPTIVE_SHORT_MAX_FRAMES);
            }

            long[] candidateTimestamps = new long[candidateFrameCount];
            for (int i = 0; i < candidateFrameCount; i++) {
                if (windowSpanMs == 0L || candidateFrameCount <= 1) {
                    candidateTimestamps[i] = windowStartMs;
                } else {
                    candidateTimestamps[i] = windowStartMs
                            + Math.round(((double) windowSpanMs * (double) i) / (double) (candidateFrameCount - 1));
                }
            }

            int droppedDuplicateCount = 0;
            long[] requestedTimestamps = candidateTimestamps;
            int[] motionEnergy = null;
            boolean[] cachedSyncFallback = null;
            if (durationMs > 0L && (dropSettledDuplicates || (autoCrop && cropSpec == null))) {
                CandidatePlan plan = refineCandidatesAndCrop(
                        retriever,
                        candidateTimestamps,
                        dropSettledDuplicates,
                        autoCrop && cropSpec == null,
                        probeCrop,
                        cropSpec == null && probeCrop != null,
                        cropSpec,
                        tileMaxDim);
                if (dropSettledDuplicates && plan.timestamps.length >= 1) {
                    requestedTimestamps = plan.timestamps;
                    motionEnergy = plan.motionEnergy;
                    cachedTiles = plan.cachedTiles;
                    cachedSyncFallback = plan.cachedSyncFallback;
                    droppedDuplicateCount = plan.droppedDuplicates;
                } else {
                    recycleBitmapArray(plan.cachedTiles);
                }
                if (autoCrop && cropSpec == null && plan.autoCropApplied && plan.autoCrop != null) {
                    effectiveCrop = plan.autoCrop;
                    autoCropApplied = true;
                }
            }

            boolean allowMultiSheet = frameCount > maxPerSheet;
            if (!allowMultiSheet && requestedTimestamps.length > maxPerSheet) {
                int[] selectedIndices = selectMotionEnergyIndices(requestedTimestamps.length, motionEnergy, maxPerSheet);
                long[] downTimestamps = new long[selectedIndices.length];
                Bitmap[] downTiles = cachedTiles != null ? new Bitmap[selectedIndices.length] : null;
                boolean[] downSync = cachedSyncFallback != null ? new boolean[selectedIndices.length] : null;
                for (int i = 0; i < selectedIndices.length; i++) {
                    int idx = selectedIndices[i];
                    downTimestamps[i] = requestedTimestamps[idx];
                    if (downTiles != null) {
                        downTiles[i] = cachedTiles[idx];
                        cachedTiles[idx] = null;
                    }
                    if (downSync != null) {
                        downSync[i] = cachedSyncFallback[idx];
                    }
                }
                recycleBitmapArray(cachedTiles);
                requestedTimestamps = downTimestamps;
                cachedTiles = downTiles;
                cachedSyncFallback = downSync;
            }

            int finalFrameCount = requestedTimestamps.length;
            if (finalFrameCount > 0) {
                windowStartMs = requestedTimestamps[0];
                windowEndMs = requestedTimestamps[finalFrameCount - 1];
            }
            long finalSpanMs = finalFrameCount > 1
                    ? Math.max(0L, requestedTimestamps[finalFrameCount - 1] - requestedTimestamps[0])
                    : 0L;
            int effectiveIntervalMs = finalFrameCount > 1
                    ? (int) Math.round((double) finalSpanMs / (double) (finalFrameCount - 1))
                    : 0;

            int sheetCount = (finalFrameCount + maxPerSheet - 1) / maxPerSheet;
            int firstGridCols = 0;
            int firstGridRows = 0;
            int firstSheetWidth = 0;
            int firstSheetHeight = 0;
            int tileWidth = 0;
            int tileHeight = 0;
            int syncFallbackCount = 0;
            int duplicateFrameCount = 0;

            StringBuilder framesJson = new StringBuilder();
            framesJson.append('[');
            StringBuilder sheetsJson = new StringBuilder();
            sheetsJson.append('[');
            Typeface badgeTypeface = loadBadgeTypeface();

            for (int s = 0; s < sheetCount; s++) {
                int sheetFrameStart = s * maxPerSheet;
                int sheetFrameCount = Math.min(maxPerSheet, finalFrameCount - sheetFrameStart);
                int[] layout = resolveGridLayout(sheetFrameCount);
                int gridCols = layout[0];
                int gridRows = layout[1];
                String sheetPath = resolveSheetPath(outputPngPath, s, sheetCount);

                Bitmap sheet = null;
                Canvas canvas = null;
                int sheetWidth = 0;
                int sheetHeight = 0;
                try {
                    for (int localIdx = 0; localIdx < sheetFrameCount; localIdx++) {
                        int globalIdx = sheetFrameStart + localIdx;
                        long requestedMs = requestedTimestamps[globalIdx];
                        long requestedUs = requestedMs * 1000L;

                        boolean usedSyncFallback = false;
                        Bitmap raw = null;
                        Bitmap cropped = null;
                        Bitmap tile = null;
                        Bitmap preDecodedTile = null;
                        if (cachedTiles != null && globalIdx < cachedTiles.length && cachedTiles[globalIdx] != null) {
                            preDecodedTile = cachedTiles[globalIdx];
                            cachedTiles[globalIdx] = null;
                            if (cachedSyncFallback != null && globalIdx < cachedSyncFallback.length && cachedSyncFallback[globalIdx]) {
                                usedSyncFallback = true;
                                syncFallbackCount++;
                            }
                        } else {
                            raw = retriever.getFrameAtTime(requestedUs, MediaMetadataRetriever.OPTION_CLOSEST);
                            if (raw == null) {
                                raw = retriever.getFrameAtTime(requestedUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                                if (raw != null) {
                                    usedSyncFallback = true;
                                    syncFallbackCount++;
                                }
                            }
                            if (raw == null) {
                                emitError("FRAME_DECODE_FAILED", "No frame decoded at index " + globalIdx);
                                return 4;
                            }
                        }

                        try {
                            if (preDecodedTile != null) {
                                raw = preDecodedTile;
                                cropped = preDecodedTile;
                            } else if (effectiveCrop != null) {
                                int[] rect = clampCropRect(effectiveCrop, raw.getWidth(), raw.getHeight());
                                int rw = raw.getWidth();
                                int rh = raw.getHeight();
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
                            if (globalIdx == 0) {
                                int[] tileSize = computeTileSize(srcW, srcH, tileMaxDim);
                                tileWidth = tileSize[0];
                                tileHeight = tileSize[1];
                            }
                            if (localIdx == 0) {
                                sheetWidth = gridCols * tileWidth + Math.max(0, gridCols - 1) * GRID_GAP_PX;
                                sheetHeight = gridRows * tileHeight + Math.max(0, gridRows - 1) * GRID_GAP_PX;
                                sheet = Bitmap.createBitmap(sheetWidth, sheetHeight, Bitmap.Config.ARGB_8888);
                                canvas = new Canvas(sheet);
                                canvas.drawColor(GRID_BG_COLOR);
                            }

                            if (srcW == tileWidth && srcH == tileHeight) {
                                tile = cropped;
                            } else {
                                tile = Bitmap.createScaledBitmap(cropped, tileWidth, tileHeight, true);
                            }

                            boolean isBlank = isTileBlankOrUniform(tile);
                            boolean isDuplicate = (prevTile != null && tile.sameAs(prevTile));
                            if (isDuplicate) {
                                duplicateFrameCount++;
                            }
                            int row = localIdx / gridCols;
                            int col = localIdx % gridCols;
                            int dstLeft = col * (tileWidth + GRID_GAP_PX);
                            int dstTop = row * (tileHeight + GRID_GAP_PX);
                            Rect srcRect = new Rect(0, 0, tileWidth, tileHeight);
                            Rect dstRect = new Rect(dstLeft, dstTop, dstLeft + tileWidth, dstTop + tileHeight);
                            canvas.drawBitmap(tile, srcRect, dstRect, null);
                            long relativeMs = Math.max(0L, requestedMs - requestedTimestamps[0]);
                            if (badgeTypeface != null) {
                                drawTimestampBadge(canvas, dstLeft, dstTop, tileWidth, tileHeight, relativeMs, badgeTypeface);
                            }

                            if (prevTile != null) {
                                prevTile.recycle();
                            }
                            prevTile = tile;

                            if (globalIdx > 0) {
                                framesJson.append(',');
                            }
                            framesJson.append("{\"index\":").append(globalIdx)
                                    .append(",\"sheetIndex\":").append(s)
                                    .append(",\"row\":").append(row)
                                    .append(",\"col\":").append(col)
                                    .append(",\"requestedMs\":").append(requestedMs)
                                    .append(",\"isBlank\":").append(isBlank)
                                    .append(",\"usedSyncFallback\":").append(usedSyncFallback)
                                    .append(",\"isDuplicateOfPrevious\":").append(isDuplicate)
                                    .append('}');
                        } finally {
                            if (tile != null && tile != prevTile && tile != cropped && tile != raw) {
                                tile.recycle();
                            }
                            if (cropped != null && cropped != prevTile && cropped != raw) {
                                cropped.recycle();
                            }
                            if (raw != prevTile) {
                                raw.recycle();
                            }
                        }
                    }

                    if (sheet == null) {
                        emitError("SHEET_EMPTY", "No contact sheet bitmap was created");
                        return 4;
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
                    .append(",\"videoDurationMs\":").append(durationMs)
                    .append(",\"frameCount\":").append(finalFrameCount)
                    .append(",\"sheetCount\":").append(sheetCount)
                    .append(",\"gridCols\":").append(firstGridCols)
                    .append(",\"gridRows\":").append(firstGridRows)
                    .append(",\"sheetWidth\":").append(firstSheetWidth)
                    .append(",\"sheetHeight\":").append(firstSheetHeight)
                    .append(",\"tileWidth\":").append(tileWidth)
                    .append(",\"tileHeight\":").append(tileHeight)
                    .append(",\"effectiveIntervalMs\":").append(effectiveIntervalMs)
                    .append(",\"activeWindowStartMs\":").append(windowStartMs)
                    .append(",\"activeWindowEndMs\":").append(windowEndMs)
                    .append(",\"autoTrimApplied\":").append(autoTrimApplied)
                    .append(",\"autoCropApplied\":").append(autoCropApplied);
            if (effectiveCrop != null) {
                out.append(",\"effectiveCrop\":{\"x\":").append(effectiveCrop.x)
                        .append(",\"y\":").append(effectiveCrop.y)
                        .append(",\"width\":").append(effectiveCrop.w)
                        .append(",\"height\":").append(effectiveCrop.h)
                        .append('}');
            }
            out.append(",\"syncFallbackCount\":").append(syncFallbackCount)
                    .append(",\"duplicateFrameCount\":").append(duplicateFrameCount)
                    .append(",\"droppedDuplicateCount\":").append(droppedDuplicateCount)
                    .append(",\"sheets\":").append(sheetsJson.toString())
                    .append(",\"frames\":").append(framesJson.toString())
                    .append('}');
            System.out.println(out.toString());
            System.out.flush();
            return 0;
        } catch (Throwable err) {
            emitError("SLICE_FAILED", safeClassName(err));
            return 6;
        } finally {
            recycleBitmapArray(cachedTiles);
            if (prevTile != null) {
                prevTile.recycle();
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

    private static void recycleBitmapArray(Bitmap[] bitmaps) {
        if (bitmaps == null) {
            return;
        }
        for (int i = 0; i < bitmaps.length; i++) {
            if (bitmaps[i] != null) {
                bitmaps[i].recycle();
                bitmaps[i] = null;
            }
        }
    }

    private static CropSpec buildFocusProbeCrop(int[] focusPoint, int frameW, int frameH) {
        int half = FOCUS_PROBE_BOX_PX / 2;
        int w = Math.min(FOCUS_PROBE_BOX_PX, frameW);
        int h = Math.min(FOCUS_PROBE_BOX_PX, frameH);
        int x = clamp(focusPoint[0] - half, 0, Math.max(0, frameW - w));
        int y = clamp(focusPoint[1] - half, 0, Math.max(0, frameH - h));
        return new CropSpec(x, y, w, h);
    }

    private static int[] parsePoint(String raw) {
        String[] parts = raw.split(",", -1);
        if (parts.length != 2) {
            throw new IllegalArgumentException("focusPoint must have 2 comma-separated integers");
        }
        int x = Integer.parseInt(parts[0].trim());
        int y = Integer.parseInt(parts[1].trim());
        if (x < 0 || y < 0) {
            throw new IllegalArgumentException("focusPoint coordinates must be non-negative");
        }
        return new int[] { x, y };
    }

    /**
     * Selects targetCount strictly increasing indices preserving 0 (resting anchor) and
     * length - 1 (settled anchor). Splits interior candidates into temporal bins and
     * picks the highest motion-energy frame (diff.filteredCount) in each bin so fast
     * icon snaps or flash peaks are preserved without clustering all tiles together.
     */
    private static int[] selectMotionEnergyIndices(int totalCount, int[] motionEnergy, int targetCount) {
        if (totalCount <= targetCount || targetCount < 2) {
            int[] all = new int[totalCount];
            for (int i = 0; i < totalCount; i++) {
                all[i] = i;
            }
            return all;
        }
        int[] selected = new int[targetCount];
        selected[0] = 0;
        selected[targetCount - 1] = totalCount - 1;
        int interiorTarget = targetCount - 2;
        int interiorCount = totalCount - 2;
        for (int b = 0; b < interiorTarget; b++) {
            int binStart = 1 + (b * interiorCount) / interiorTarget;
            int binEnd = 1 + ((b + 1) * interiorCount) / interiorTarget - 1;
            if (binEnd < binStart) {
                binEnd = binStart;
            }
            int midIdx = binStart + (binEnd - binStart) / 2;
            int bestIdx = midIdx;
            int bestEnergy = (motionEnergy != null && midIdx < motionEnergy.length) ? motionEnergy[midIdx] : -1;
            if (motionEnergy != null) {
                for (int idx = binStart; idx <= binEnd; idx++) {
                    int energy = idx < motionEnergy.length ? motionEnergy[idx] : 0;
                    if (energy > bestEnergy) {
                        bestEnergy = energy;
                        bestIdx = idx;
                    }
                }
            }
            selected[b + 1] = bestIdx;
        }
        return selected;
    }

    private static Bitmap fetchProbeFrame(MediaMetadataRetriever retriever, long timeUs, CropSpec cropSpec) {
        if (cropSpec == null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                Bitmap scaled = retriever.getScaledFrameAtTime(
                        timeUs, MediaMetadataRetriever.OPTION_CLOSEST, PROBE_MAX_DIM, PROBE_MAX_DIM);
                if (scaled != null) {
                    return scaled;
                }
                return retriever.getScaledFrameAtTime(
                        timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, PROBE_MAX_DIM, PROBE_MAX_DIM);
            }
            Bitmap raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST);
            if (raw == null) {
                raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            }
            return raw;
        }

        Bitmap raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST);
        if (raw == null) {
            raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
        }
        if (raw == null) {
            return null;
        }
        Bitmap cropped = null;
        try {
            int rw = raw.getWidth();
            int rh = raw.getHeight();
            int[] rect = clampCropRect(cropSpec, rw, rh);
            if (rect[0] == 0 && rect[1] == 0 && rect[2] == rw && rect[3] == rh) {
                cropped = raw;
            } else {
                cropped = Bitmap.createBitmap(raw, rect[0], rect[1], rect[2], rect[3]);
            }
            int cw = cropped.getWidth();
            int ch = cropped.getHeight();
            int maxDim = Math.max(cw, ch);
            if (maxDim <= PROBE_MAX_DIM) {
                Bitmap result = cropped;
                cropped = null;
                if (result == raw) {
                    raw = null;
                }
                return result;
            }
            double scale = (double) PROBE_MAX_DIM / (double) maxDim;
            int tw = Math.max(1, (int) Math.round((double) cw * scale));
            int th = Math.max(1, (int) Math.round((double) ch * scale));
            return Bitmap.createScaledBitmap(cropped, tw, th, false);
        } finally {
            if (cropped != null && cropped != raw) {
                cropped.recycle();
            }
            if (raw != null) {
                raw.recycle();
            }
        }
    }

    private static DiffResult computeClusterDiff(
            int[] prevPixels,
            int[] currPixels,
            int width,
            int height,
            boolean[] rawDiff) {
        int total = width * height;
        for (int i = 0; i < total; i++) {
            int p0 = prevPixels[i];
            int p1 = currPixels[i];
            int dr = Math.abs(Color.red(p1) - Color.red(p0));
            int dg = Math.abs(Color.green(p1) - Color.green(p0));
            int db = Math.abs(Color.blue(p1) - Color.blue(p0));
            rawDiff[i] = Math.max(dr, Math.max(dg, db)) >= DIFF_CHANNEL_THRESHOLD;
        }

        int filtered = 0;
        int minX = width;
        int minY = height;
        int maxX = -1;
        int maxY = -1;
        for (int y = 0; y < height; y++) {
            int y0 = Math.max(0, y - 1);
            int y1 = Math.min(height - 1, y + 1);
            int rowOffset = y * width;
            for (int x = 0; x < width; x++) {
                if (!rawDiff[rowOffset + x]) {
                    continue;
                }
                int x0 = Math.max(0, x - 1);
                int x1 = Math.min(width - 1, x + 1);
                int neighbors = 0;
                for (int ny = y0; ny <= y1; ny++) {
                    int nRow = ny * width;
                    for (int nx = x0; nx <= x1; nx++) {
                        if (nx == x && ny == y) {
                            continue;
                        }
                        if (rawDiff[nRow + nx]) {
                            neighbors++;
                        }
                    }
                }
                if (neighbors >= MIN_CLUSTER_NEIGHBORS) {
                    filtered++;
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
            }
        }
        return new DiffResult(filtered, minX, minY, maxX, maxY);
    }

    private static CropSpec buildPaddedCrop(
            int rawW,
            int rawH,
            int offsetX,
            int offsetY,
            int srcCropW,
            int srcCropH,
            int thumbW,
            int thumbH,
            int unionMinX,
            int unionMinY,
            int unionMaxX,
            int unionMaxY) {
        if (rawW <= 0 || rawH <= 0 || srcCropW <= 0 || srcCropH <= 0 || thumbW <= 0 || thumbH <= 0 || unionMaxX < unionMinX || unionMaxY < unionMinY) {
            return null;
        }
        double sx = (double) srcCropW / (double) thumbW;
        double sy = (double) srcCropH / (double) thumbH;
        int boxLeft = offsetX + (int) Math.floor(unionMinX * sx);
        int boxTop = offsetY + (int) Math.floor(unionMinY * sy);
        int boxRight = offsetX + (int) Math.ceil((unionMaxX + 1) * sx);
        int boxBottom = offsetY + (int) Math.ceil((unionMaxY + 1) * sy);
        int boxW = Math.max(1, boxRight - boxLeft);
        int boxH = Math.max(1, boxBottom - boxTop);
        int padX = Math.max(AUTO_CROP_MIN_PAD_PX, (int) Math.ceil((double) boxW * AUTO_CROP_PAD_RATIO));
        int padY = Math.max(AUTO_CROP_MIN_PAD_PX, (int) Math.ceil((double) boxH * AUTO_CROP_PAD_RATIO));
        int cx = clamp(boxLeft - padX, 0, Math.max(0, rawW - 1));
        int cy = clamp(boxTop - padY, 0, Math.max(0, rawH - 1));
        int rx = clamp(boxRight + padX, cx + 1, rawW);
        int ry = clamp(boxBottom + padY, cy + 1, rawH);
        int cw = Math.max(1, rx - cx);
        int ch = Math.max(1, ry - cy);
        double areaRatio = ((double) cw * (double) ch) / ((double) rawW * (double) rawH);
        if (areaRatio < AUTO_CROP_MAX_AREA_RATIO) {
            return new CropSpec(cx, cy, cw, ch);
        }
        return null;
    }

    private static CandidatePlan refineCandidatesAndCrop(
            MediaMetadataRetriever retriever,
            long[] candidateTimestamps,
            boolean dropSettledDuplicates,
            boolean wantAutoCrop,
            CropSpec probeCrop,
            boolean probeIsFocusWindow,
            CropSpec explicitFinalCrop,
            int tileMaxDim) {
        int count = candidateTimestamps.length;
        if (count == 0) {
            return new CandidatePlan(candidateTimestamps, new int[0], null, null, 0, false, null);
        }
        int rawW = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
        int rawH = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
        int offsetX = (probeIsFocusWindow && probeCrop != null) ? probeCrop.x : 0;
        int offsetY = (probeIsFocusWindow && probeCrop != null) ? probeCrop.y : 0;
        int srcCropW = (probeIsFocusWindow && probeCrop != null) ? probeCrop.w : rawW;
        int srcCropH = (probeIsFocusWindow && probeCrop != null) ? probeCrop.h : rawH;
        boolean canCacheTiles = (explicitFinalCrop != null && dropSettledDuplicates);
        Bitmap[] rawTileCache = canCacheTiles ? new Bitmap[count] : null;
        boolean[] rawSyncFallback = canCacheTiles ? new boolean[count] : null;
        long totalCachedBytes = 0L;

        int thumbW = 0;
        int thumbH = 0;
        int[] prevKeptPixels = null;
        int[] currPixels = null;
        boolean[] rawDiff = null;

        boolean[] keep = new boolean[count];
        int[] candidateEnergy = new int[count];
        int keptCount = 0;
        int lastKeptIdx = -1;
        int lastIdxWithActiveDiff = -1;
        int unionMinX = Integer.MAX_VALUE;
        int unionMinY = Integer.MAX_VALUE;
        int unionMaxX = -1;
        int unionMaxY = -1;

        for (int i = 0; i < count; i++) {
            long timeUs = candidateTimestamps[i] * 1000L;
            Bitmap raw = null;
            Bitmap croppedForCache = null;
            Bitmap cachedTile = null;
            Bitmap thumb = null;
            boolean usedSyncFallback = false;
            try {
                if (canCacheTiles) {
                    raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST);
                    if (raw == null) {
                        raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                        if (raw != null) {
                            usedSyncFallback = true;
                        }
                    }
                    if (raw == null) {
                        keep[i] = true;
                        keptCount++;
                        continue;
                    }
                    int rw = raw.getWidth();
                    int rh = raw.getHeight();
                    if (rawW == 0) rawW = rw;
                    if (rawH == 0) rawH = rh;
                    int[] rect = clampCropRect(explicitFinalCrop, rw, rh);
                    if (rect[0] == 0 && rect[1] == 0 && rect[2] == rw && rect[3] == rh) {
                        croppedForCache = raw;
                    } else {
                        croppedForCache = Bitmap.createBitmap(raw, rect[0], rect[1], rect[2], rect[3]);
                    }
                    int cw = croppedForCache.getWidth();
                    int ch = croppedForCache.getHeight();
                    double maxDim = (double) Math.max(cw, ch);
                    double scale = maxDim > (double) PROBE_MAX_DIM ? ((double) PROBE_MAX_DIM / maxDim) : 1.0;
                    int tw = Math.max(1, (int) Math.round((double) cw * scale));
                    int th = Math.max(1, (int) Math.round((double) ch * scale));
                    thumb = (cw == tw && ch == th) ? croppedForCache : Bitmap.createScaledBitmap(croppedForCache, tw, th, false);
                    int[] tileSize = computeTileSize(cw, ch, tileMaxDim);
                    long estBytes = (long) tileSize[0] * (long) tileSize[1] * 4L;
                    if (estBytes <= MAX_SINGLE_TILE_CACHE_BYTES && (totalCachedBytes + estBytes) <= MAX_TILE_CACHE_BYTES) {
                        cachedTile = (cw == tileSize[0] && ch == tileSize[1])
                                ? croppedForCache
                                : Bitmap.createScaledBitmap(croppedForCache, tileSize[0], tileSize[1], true);
                        totalCachedBytes += estBytes;
                    }
                } else {
                    raw = fetchProbeFrame(retriever, timeUs, probeCrop);
                    if (raw == null) {
                        keep[i] = true;
                        keptCount++;
                        continue;
                    }
                    thumb = raw;
                }

                if (thumbW == 0) {
                    if (rawW == 0) rawW = raw.getWidth();
                    if (rawH == 0) rawH = raw.getHeight();
                    if (srcCropW == 0) srcCropW = rawW;
                    if (srcCropH == 0) srcCropH = rawH;
                    double maxDim = (double) Math.max(thumb.getWidth(), thumb.getHeight());
                    double scale = maxDim > (double) PROBE_MAX_DIM ? ((double) PROBE_MAX_DIM / maxDim) : 1.0;
                    thumbW = Math.max(1, (int) Math.round((double) thumb.getWidth() * scale));
                    thumbH = Math.max(1, (int) Math.round((double) thumb.getHeight() * scale));
                    prevKeptPixels = new int[thumbW * thumbH];
                    currPixels = new int[thumbW * thumbH];
                    rawDiff = new boolean[thumbW * thumbH];
                }
                Bitmap scaledThumb = (thumb.getWidth() == thumbW && thumb.getHeight() == thumbH)
                        ? thumb
                        : Bitmap.createScaledBitmap(thumb, thumbW, thumbH, false);
                try {
                    scaledThumb.getPixels(currPixels, 0, thumbW, 0, 0, thumbW, thumbH);
                } finally {
                    if (scaledThumb != thumb) {
                        scaledThumb.recycle();
                    }
                }

                if (lastKeptIdx < 0) {
                    keep[i] = true;
                    keptCount++;
                    lastKeptIdx = i;
                    int[] swap = prevKeptPixels;
                    prevKeptPixels = currPixels;
                    currPixels = swap;
                } else {
                    DiffResult diff = computeClusterDiff(prevKeptPixels, currPixels, thumbW, thumbH, rawDiff);
                    candidateEnergy[i] = diff.filteredCount;
                    boolean isActive = diff.filteredCount >= MIN_CLUSTER_PIXELS;
                    if (isActive) {
                        keep[i] = true;
                        keptCount++;
                        lastKeptIdx = i;
                        lastIdxWithActiveDiff = i;
                        if (wantAutoCrop && diff.maxX >= diff.minX && diff.maxY >= diff.minY) {
                            if (diff.minX < unionMinX) unionMinX = diff.minX;
                            if (diff.minY < unionMinY) unionMinY = diff.minY;
                            if (diff.maxX > unionMaxX) unionMaxX = diff.maxX;
                            if (diff.maxY > unionMaxY) unionMaxY = diff.maxY;
                        }
                        int[] swap = prevKeptPixels;
                        prevKeptPixels = currPixels;
                        currPixels = swap;
                    } else if (!dropSettledDuplicates) {
                        keep[i] = true;
                        keptCount++;
                    }
                }

                if (rawTileCache != null && cachedTile != null) {
                    // Retain the candidate tile if kept, or as potential anchor for trailing collapse / min-2 guarantee.
                    if (keep[i] || i == count - 1 || i == lastIdxWithActiveDiff + 1) {
                        rawTileCache[i] = cachedTile;
                        rawSyncFallback[i] = usedSyncFallback;
                        cachedTile = null;
                    } else {
                        totalCachedBytes = Math.max(0L, totalCachedBytes - ((long) cachedTile.getWidth() * (long) cachedTile.getHeight() * 4L));
                    }
                }
            } finally {
                if (cachedTile != null && cachedTile != croppedForCache && cachedTile != raw) {
                    cachedTile.recycle();
                }
                if (thumb != null && thumb != raw && thumb != croppedForCache && (rawTileCache == null || thumb != rawTileCache[i])) {
                    thumb.recycle();
                }
                if (croppedForCache != null && croppedForCache != raw && (rawTileCache == null || croppedForCache != rawTileCache[i])) {
                    croppedForCache.recycle();
                }
                if (raw != null && (rawTileCache == null || raw != rawTileCache[i])) {
                    raw.recycle();
                }
            }
        }

        // Preserve at most one final settled anchor frame when trailing frames collapsed.
        if (dropSettledDuplicates && lastIdxWithActiveDiff >= 0 && lastIdxWithActiveDiff < count - 1) {
            int anchorIdx = lastIdxWithActiveDiff + 1;
            if (!keep[anchorIdx]) {
                keep[anchorIdx] = true;
                keptCount++;
            }
        }
        // Guarantee at least 2 timestamps when the input had >= 2 frames so the sheet remains comparable.
        if (keptCount < 2 && count >= 2) {
            if (!keep[0]) {
                keep[0] = true;
                keptCount++;
            }
            if (!keep[count - 1]) {
                keep[count - 1] = true;
                keptCount++;
            }
        }

        long[] keptTimestamps = new long[keptCount];
        int[] keptEnergy = new int[keptCount];
        Bitmap[] keptTiles = rawTileCache != null ? new Bitmap[keptCount] : null;
        boolean[] keptSync = rawSyncFallback != null ? new boolean[keptCount] : null;
        int outIdx = 0;
        for (int i = 0; i < count; i++) {
            if (keep[i]) {
                keptTimestamps[outIdx] = candidateTimestamps[i];
                keptEnergy[outIdx] = candidateEnergy[i];
                if (keptTiles != null) {
                    keptTiles[outIdx] = rawTileCache[i];
                    rawTileCache[i] = null;
                }
                if (keptSync != null) {
                    keptSync[outIdx] = rawSyncFallback[i];
                }
                outIdx++;
            }
        }
        recycleBitmapArray(rawTileCache);
        int dropped = Math.max(0, count - keptCount);

        CropSpec refinedCrop = null;
        boolean cropApplied = false;
        if (wantAutoCrop) {
            refinedCrop = buildPaddedCrop(rawW, rawH, offsetX, offsetY, srcCropW, srcCropH, thumbW, thumbH, unionMinX, unionMinY, unionMaxX, unionMaxY);
            cropApplied = (refinedCrop != null);
        }
        return new CandidatePlan(keptTimestamps, keptEnergy, keptTiles, keptSync, dropped, cropApplied, refinedCrop);
    }

    private static MotionAnalysis analyzeMotion(
            MediaMetadataRetriever retriever,
            long durationMs,
            boolean wantAutoTrim,
            boolean wantAutoCrop,
            CropSpec probeCrop,
            boolean probeIsFocusWindow) {
        int probeCount = clamp((int) Math.ceil((double) durationMs / 65.0) + 1, PROBE_MIN_COUNT, PROBE_MAX_COUNT);
        long[] probeMs = new long[probeCount];
        for (int i = 0; i < probeCount; i++) {
            probeMs[i] = Math.round(((double) durationMs * (double) i) / (double) (probeCount - 1));
        }

        int rawW = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
        int rawH = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
        int offsetX = (probeIsFocusWindow && probeCrop != null) ? probeCrop.x : 0;
        int offsetY = (probeIsFocusWindow && probeCrop != null) ? probeCrop.y : 0;
        int srcCropW = (probeIsFocusWindow && probeCrop != null) ? probeCrop.w : rawW;
        int srcCropH = (probeIsFocusWindow && probeCrop != null) ? probeCrop.h : rawH;
        int thumbW = 0;
        int thumbH = 0;
        int[] prevPixels = null;
        int[] currPixels = null;
        boolean[] rawDiff = null;

        int firstActiveIdx = -1;
        int lastActiveIdx = -1;
        int unionMinX = Integer.MAX_VALUE;
        int unionMinY = Integer.MAX_VALUE;
        int unionMaxX = -1;
        int unionMaxY = -1;

        for (int i = 0; i < probeCount; i++) {
            long us = probeMs[i] * 1000L;
            Bitmap raw = fetchProbeFrame(retriever, us, probeCrop);
            if (raw == null) {
                continue;
            }
            Bitmap thumb = null;
            try {
                if (thumbW == 0) {
                    if (rawW == 0) rawW = raw.getWidth();
                    if (rawH == 0) rawH = raw.getHeight();
                    if (srcCropW == 0) srcCropW = rawW;
                    if (srcCropH == 0) srcCropH = rawH;
                    double maxDim = (double) Math.max(raw.getWidth(), raw.getHeight());
                    double scale = maxDim > (double) PROBE_MAX_DIM ? ((double) PROBE_MAX_DIM / maxDim) : 1.0;
                    thumbW = Math.max(1, (int) Math.round((double) raw.getWidth() * scale));
                    thumbH = Math.max(1, (int) Math.round((double) raw.getHeight() * scale));
                    prevPixels = new int[thumbW * thumbH];
                    currPixels = new int[thumbW * thumbH];
                    rawDiff = new boolean[thumbW * thumbH];
                }
                if (raw.getWidth() == thumbW && raw.getHeight() == thumbH) {
                    thumb = raw;
                } else {
                    thumb = Bitmap.createScaledBitmap(raw, thumbW, thumbH, false);
                }
                thumb.getPixels(currPixels, 0, thumbW, 0, 0, thumbW, thumbH);

                if (i > 0) {
                    DiffResult diff = computeClusterDiff(prevPixels, currPixels, thumbW, thumbH, rawDiff);
                    if (diff.filteredCount >= MIN_CLUSTER_PIXELS) {
                        if (firstActiveIdx < 0) {
                            firstActiveIdx = i;
                        }
                        lastActiveIdx = i;
                        if (wantAutoCrop && diff.maxX >= diff.minX && diff.maxY >= diff.minY) {
                            if (diff.minX < unionMinX) unionMinX = diff.minX;
                            if (diff.minY < unionMinY) unionMinY = diff.minY;
                            if (diff.maxX > unionMaxX) unionMaxX = diff.maxX;
                            if (diff.maxY > unionMaxY) unionMaxY = diff.maxY;
                        }
                    }
                }

                int[] swap = prevPixels;
                prevPixels = currPixels;
                currPixels = swap;
            } finally {
                if (thumb != null && thumb != raw) {
                    thumb.recycle();
                }
                raw.recycle();
            }
        }

        if (firstActiveIdx < 0) {
            return new MotionAnalysis(0L, durationMs, false, false, null);
        }

        long winStart = 0L;
        long winEnd = durationMs;
        boolean trimApplied = false;
        if (wantAutoTrim) {
            int startIdx = Math.max(0, firstActiveIdx - 1);
            int endIdx = Math.min(probeCount - 1, lastActiveIdx + 1);
            winStart = probeMs[startIdx];
            winEnd = probeMs[endIdx];
            if (winEnd <= winStart) {
                winStart = 0L;
                winEnd = durationMs;
            } else {
                trimApplied = (startIdx > 0 || endIdx < probeCount - 1);
            }
        }

        CropSpec autoCropSpec = null;
        boolean cropApplied = false;
        if (wantAutoCrop) {
            autoCropSpec = buildPaddedCrop(rawW, rawH, offsetX, offsetY, srcCropW, srcCropH, thumbW, thumbH, unionMinX, unionMinY, unionMaxX, unionMaxY);
            cropApplied = (autoCropSpec != null);
        }

        return new MotionAnalysis(winStart, winEnd, trimApplied, cropApplied, autoCropSpec);
    }

    private static int[] resolveGridLayout(int count) {
        if (count <= 1) {
            return new int[] { 1, 1 };
        }
        if (count == 2) {
            return new int[] { 2, 1 };
        }
        if (count == 3) {
            return new int[] { 3, 1 };
        }
        if (count == 4) {
            return new int[] { 2, 2 };
        }
        if (count <= 6) {
            return new int[] { 3, 2 };
        }
        return new int[] { 3, 3 };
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
            long relativeMs,
            Typeface typeface) {
        int minTileDim = Math.max(1, Math.min(tileWidth, tileHeight));
        float textSize = Math.max(12f, Math.min(28f, (float) minTileDim * 0.045f));
        float padH = Math.max(5f, textSize * 0.42f);
        float padV = Math.max(3f, textSize * 0.25f);
        float margin = Math.max(4f, textSize * 0.35f);
        float radius = Math.max(4f, textSize * 0.30f);

        String label = relativeMs + "ms";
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
        if (outputPngPath.length() > 4 && outputPngPath.toLowerCase(java.util.Locale.ROOT).endsWith(".png")) {
            prefix = outputPngPath.substring(0, outputPngPath.length() - 4);
        }
        return prefix + "_" + sheetIndex + ".png";
    }

    private static boolean parseBooleanStrict(String raw) {
        if ("true".equalsIgnoreCase(raw)) {
            return true;
        }
        if ("false".equalsIgnoreCase(raw)) {
            return false;
        }
        throw new IllegalArgumentException("Boolean option must be true or false");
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
