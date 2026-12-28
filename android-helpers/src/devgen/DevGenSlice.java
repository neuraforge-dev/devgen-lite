// SPDX-License-Identifier: MIT
// Clean-room implementation of devgen.DevGenSlice for DevGen Lite.
// Deterministic MP4 contact-sheet extractor via MediaMetadataRetriever with
// explicit startMs/endMs windowing, intervalMs/frameCount uniform cadence,
// video-absolute timestamp badges, and multi-sheet PNG spill (never drops frames).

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
 * - intervalMs=<16..500>: derive uniform frame count across active window (up to 30 frames).
 * - maxPerSheet=<1..30>: optional max tiles per PNG sheet (default 0 = dynamic single-sheet with multi-sheet spill).
 * - startMs=<>=0>: explicit window start timestamp in ms, clamped to [0, videoDurationMs].
 * - endMs=<>=0>: explicit window end timestamp in ms, clamped to [0, videoDurationMs].
 *
 * Constraints:
 * - frameCount: integer clamped to [2, 30] (default 12 if empty).
 * - tileMaxDim: integer clamped to [120, 1080] (default 720).
 * - crop: optional x,y,w,h in video pixel coordinates, clamped safely to frame bounds (never upscaled).
 * - Zero silent downsampling: frames exceeding single-sheet crispness/pixel limits spill to multiple sheets.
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
        if (args == null || args.length < 3 || args.length > 9) {
            emitError("INVALID_ARGS", "Expected 3 to 9 arguments: <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [crop|none] [key=value...]");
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
        int intervalMs = 0;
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

            Double fps = parseCaptureFrameRate(retriever);
            int videoW = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
            int videoH = parseVideoDimMetadata(retriever, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);

            long windowStartMs = 0L;
            long windowEndMs = durationMs;
            if (explicitStartMs >= 0L || explicitEndMs >= 0L) {
                long ws = explicitStartMs >= 0L ? clampLong(explicitStartMs, 0L, durationMs) : 0L;
                long we = explicitEndMs >= 0L ? clampLong(explicitEndMs, 0L, durationMs) : durationMs;
                if (we > ws) {
                    windowStartMs = ws;
                    windowEndMs = we;
                }
            }

            long windowSpanMs = Math.max(0L, windowEndMs - windowStartMs);
            int finalFrameCount = frameCount;
            if (intervalMs > 0 && windowSpanMs > 0L) {
                int derived = (int) Math.floor((double) windowSpanMs / (double) intervalMs) + 1;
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

            CropSpec clampedMetadataCrop = cropSpec;
            if (cropSpec != null && videoW > 0 && videoH > 0) {
                int[] rect = clampCropRect(cropSpec, videoW, videoH);
                clampedMetadataCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
            }

            int refSrcW = (clampedMetadataCrop != null) ? clampedMetadataCrop.w : (videoW > 0 ? videoW : DEFAULT_TILE_MAX_DIM);
            int refSrcH = (clampedMetadataCrop != null) ? clampedMetadataCrop.h : (videoH > 0 ? videoH : DEFAULT_TILE_MAX_DIM);

            // Never silently drop frames: spill across multiple sheets when exceeding single-sheet limits.
            int effectivePerSheet;
            if (maxPerSheet > 0) {
                effectivePerSheet = maxPerSheet;
            } else {
                GridLayout singleFit = solveBestGrid(finalFrameCount, refSrcW, refSrcH, tileMaxDim);
                if (singleFit != null) {
                    effectivePerSheet = finalFrameCount;
                } else {
                    effectivePerSheet = findMaxSingleSheetCapacity(finalFrameCount, refSrcW, refSrcH, tileMaxDim);
                }
            }

            long finalSpanMs = finalFrameCount > 1
                    ? Math.max(0L, requestedTimestamps[finalFrameCount - 1] - requestedTimestamps[0])
                    : 0L;
            int effectiveIntervalMs = finalFrameCount > 1
                    ? (int) Math.round((double) finalSpanMs / (double) (finalFrameCount - 1))
                    : 0;

            int sheetCount = (finalFrameCount + effectivePerSheet - 1) / effectivePerSheet;
            int firstGridCols = 0;
            int firstGridRows = 0;
            int firstSheetWidth = 0;
            int firstSheetHeight = 0;
            int tileWidth = 0;
            int tileHeight = 0;
            int syncFallbackCount = 0;
            int duplicateFrameCount = 0;
            CropSpec effectiveCrop = clampedMetadataCrop;

            StringBuilder framesJson = new StringBuilder();
            framesJson.append('[');
            StringBuilder sheetsJson = new StringBuilder();
            sheetsJson.append('[');
            Typeface badgeTypeface = loadBadgeTypeface();

            for (int s = 0; s < sheetCount; s++) {
                int sheetFrameStart = s * effectivePerSheet;
                int sheetFrameCount = Math.min(effectivePerSheet, finalFrameCount - sheetFrameStart);
                GridLayout solved = solveBestGrid(sheetFrameCount, refSrcW, refSrcH, tileMaxDim);
                if (solved == null) {
                    solved = solveGridLayout(sheetFrameCount, refSrcW, refSrcH, tileMaxDim, MIN_TILE_MAX_DIM);
                }
                int gridCols = solved != null ? solved.cols : 1;
                int gridRows = solved != null ? solved.rows : sheetFrameCount;
                int solvedTileW = solved != null ? solved.tileW : computeTileSize(refSrcW, refSrcH, tileMaxDim)[0];
                int solvedTileH = solved != null ? solved.tileH : computeTileSize(refSrcW, refSrcH, tileMaxDim)[1];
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
                        Bitmap raw = retriever.getFrameAtTime(requestedUs, MediaMetadataRetriever.OPTION_CLOSEST);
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

                        Bitmap cropped = null;
                        Bitmap tile = null;
                        try {
                            if (cropSpec != null) {
                                int rw = raw.getWidth();
                                int rh = raw.getHeight();
                                int[] rect = clampCropRect(cropSpec, rw, rh);
                                if (globalIdx == 0) {
                                    effectiveCrop = new CropSpec(rect[0], rect[1], rect[2], rect[3]);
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
                            if (localIdx == 0) {
                                int tw = solvedTileW;
                                int th = solvedTileH;
                                // If decoded dimensions differ from metadata fallback, solve accurately once.
                                if (s == 0 && (srcW != refSrcW || srcH != refSrcH)) {
                                    GridLayout recalc = solveBestGrid(sheetFrameCount, srcW, srcH, tileMaxDim);
                                    if (recalc != null) {
                                        gridCols = recalc.cols;
                                        gridRows = recalc.rows;
                                        tw = recalc.tileW;
                                        th = recalc.tileH;
                                    }
                                }
                                tileWidth = tw;
                                tileHeight = th;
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
                            // Video-absolute timestamp badge so callers can copy startMs/endMs directly.
                            if (badgeTypeface != null) {
                                drawTimestampBadge(canvas, dstLeft, dstTop, tileWidth, tileHeight, requestedMs, badgeTypeface);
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
                    .append(",\"fps\":").append(fps != null ? Double.toString(fps.doubleValue()) : "null")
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
                    .append(",\"activeWindowEndMs\":").append(windowEndMs);
            if (effectiveCrop != null) {
                out.append(",\"effectiveCrop\":{\"x\":").append(effectiveCrop.x)
                        .append(",\"y\":").append(effectiveCrop.y)
                        .append(",\"width\":").append(effectiveCrop.w)
                        .append(",\"height\":").append(effectiveCrop.h)
                        .append('}');
            }
            out.append(",\"syncFallbackCount\":").append(syncFallbackCount)
                    .append(",\"duplicateFrameCount\":").append(duplicateFrameCount)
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
        if (outputPngPath.length() > 4 && outputPngPath.toLowerCase(java.util.Locale.ROOT).endsWith(".png")) {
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
