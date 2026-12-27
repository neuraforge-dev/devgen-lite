// SPDX-License-Identifier: MIT
// Clean-room implementation of devgen.DevGenSlice for DevGen Lite.
// Extracts evenly spaced frames from a local MP4 via MediaMetadataRetriever,
// composites them onto a single contact-sheet PNG, and prints a single JSON
// metadata object to stdout.

package devgen;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.media.MediaDataSource;
import android.media.MediaMetadataRetriever;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;

/**
 * Stateless Android MP4 contact-sheet extractor executed via app_process under shell UID (2000).
 *
 * Usage:
 *   DevGenSlice <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [cropX,cropY,cropW,cropH]
 *
 * Constraints:
 * - frameCount: integer clamped to [2, 12] (default 6 if empty).
 * - tileMaxDim: integer clamped to [120, 720] (default 360).
 * - crop: optional x,y,w,h in video pixel coordinates, clamped safely to frame bounds.
 *
 * Privacy and safety invariants:
 * - Zero network, subprocess, VMRuntime, or hidden-API operations.
 * - Writes only to the explicitly supplied outputPngPath.
 * - Never emits raw exception messages or Java stack traces.
 */
public final class DevGenSlice {
    private static final int MIN_FRAME_COUNT = 2;
    private static final int MAX_FRAME_COUNT = 12;
    private static final int DEFAULT_FRAME_COUNT = 6;

    private static final int MIN_TILE_MAX_DIM = 120;
    private static final int MAX_TILE_MAX_DIM = 720;
    private static final int DEFAULT_TILE_MAX_DIM = 360;

    private static final int BLANK_BLACK_THRESHOLD = 5;
    private static final int UNIFORM_CHANNEL_TOLERANCE = 2;
    private static final int BLANK_SAMPLE_GRID = 16;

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
        if (args == null || args.length < 3 || args.length > 5) {
            emitError("INVALID_ARGS", "Expected 3 to 5 arguments: <mp4Path> <outputPngPath> <frameCount> [tileMaxDim] [cropX,cropY,cropW,cropH]");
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

        try {
            if (args[2] == null || args[2].length() == 0) {
                frameCount = DEFAULT_FRAME_COUNT;
            } else {
                frameCount = clamp(Integer.parseInt(args[2]), MIN_FRAME_COUNT, MAX_FRAME_COUNT);
            }
            if (args.length >= 4 && args[3] != null && args[3].length() > 0) {
                tileMaxDim = clamp(Integer.parseInt(args[3]), MIN_TILE_MAX_DIM, MAX_TILE_MAX_DIM);
            }
            if (args.length == 5 && args[4] != null && args[4].length() > 0) {
                cropSpec = parseCrop(args[4]);
            }
        } catch (IllegalArgumentException badArg) {
            emitError("INVALID_ARGS", "Failed to parse numeric argument");
            return 2;
        }

        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        FileMediaDataSource dataSource = null;
        Bitmap sheet = null;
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

            int gridCols = (int) Math.ceil(Math.sqrt(frameCount));
            int gridRows = (int) Math.ceil((double) frameCount / (double) gridCols);

            Canvas canvas = null;
            int tileWidth = 0;
            int tileHeight = 0;
            int sheetWidth = 0;
            int sheetHeight = 0;
            int syncFallbackCount = 0;
            int duplicateFrameCount = 0;

            StringBuilder framesJson = new StringBuilder();
            framesJson.append('[');

            for (int i = 0; i < frameCount; i++) {
                long requestedMs = Math.round(((double) durationMs * (double) i) / (double) (frameCount - 1));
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
                    emitError("FRAME_DECODE_FAILED", "No frame decoded at index " + i);
                    return 4;
                }

                Bitmap cropped = null;
                Bitmap tile = null;
                try {
                    if (cropSpec != null) {
                        int rw = raw.getWidth();
                        int rh = raw.getHeight();
                        int cx = clamp(cropSpec.x, 0, Math.max(0, rw - 1));
                        int cy = clamp(cropSpec.y, 0, Math.max(0, rh - 1));
                        int cw = clamp(cropSpec.w, 1, Math.max(1, rw - cx));
                        int ch = clamp(cropSpec.h, 1, Math.max(1, rh - cy));
                        if (cx == 0 && cy == 0 && cw == rw && ch == rh) {
                            cropped = raw;
                        } else {
                            cropped = Bitmap.createBitmap(raw, cx, cy, cw, ch);
                        }
                    } else {
                        cropped = raw;
                    }

                    int srcW = cropped.getWidth();
                    int srcH = cropped.getHeight();
                    if (i == 0) {
                        double maxDim = (double) Math.max(srcW, srcH);
                        double scale = maxDim > (double) tileMaxDim ? ((double) tileMaxDim / maxDim) : 1.0;
                        tileWidth = Math.max(1, (int) Math.round((double) srcW * scale));
                        tileHeight = Math.max(1, (int) Math.round((double) srcH * scale));
                        sheetWidth = gridCols * tileWidth;
                        sheetHeight = gridRows * tileHeight;
                        sheet = Bitmap.createBitmap(sheetWidth, sheetHeight, Bitmap.Config.ARGB_8888);
                        canvas = new Canvas(sheet);
                        canvas.drawColor(Color.BLACK);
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
                    int row = i / gridCols;
                    int col = i % gridCols;
                    Rect srcRect = new Rect(0, 0, tileWidth, tileHeight);
                    Rect dstRect = new Rect(
                            col * tileWidth,
                            row * tileHeight,
                            (col + 1) * tileWidth,
                            (row + 1) * tileHeight);
                    canvas.drawBitmap(tile, srcRect, dstRect, null);

                    if (prevTile != null) {
                        prevTile.recycle();
                    }
                    prevTile = tile;

                    if (i > 0) {
                        framesJson.append(',');
                    }
                    framesJson.append("{\"index\":").append(i)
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
            framesJson.append(']');

            if (sheet == null) {
                emitError("SHEET_EMPTY", "No contact sheet bitmap was created");
                return 4;
            }

            FileOutputStream fos = null;
            try {
                fos = new FileOutputStream(outputPngPath);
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

            StringBuilder out = new StringBuilder();
            out.append("{\"status\":\"ok\"")
                    .append(",\"videoDurationMs\":").append(durationMs)
                    .append(",\"frameCount\":").append(frameCount)
                    .append(",\"gridCols\":").append(gridCols)
                    .append(",\"gridRows\":").append(gridRows)
                    .append(",\"sheetWidth\":").append(sheetWidth)
                    .append(",\"sheetHeight\":").append(sheetHeight)
                    .append(",\"tileWidth\":").append(tileWidth)
                    .append(",\"tileHeight\":").append(tileHeight)
                    .append(",\"syncFallbackCount\":").append(syncFallbackCount)
                    .append(",\"duplicateFrameCount\":").append(duplicateFrameCount)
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
            if (sheet != null) {
                sheet.recycle();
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
