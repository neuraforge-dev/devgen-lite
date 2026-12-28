// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ayan Majumdar
// Clean-room implementation of devgen.DevGenPinch for DevGen Lite.
// This file is an independent clean-room implementation and is not a reconstruction
// of any previously distributed precompiled binary.

package devgen;

import android.os.IBinder;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Stateless Android dual-pointer pinch helper executed via app_process under shell UID (2000).
 *
 * Usage:
 *   DevGenPinch <x1Start> <y1Start> <x1End> <y1End> <x2Start> <y2Start> <x2End> <y2End> <durationMs>
 *
 * Injects synchronized multi-pointer MotionEvent sequences (Pointer 0 and Pointer 1) via
 * IInputManager.injectInputEvent without requiring hidden-API exemptions.
 *
 * Privacy and safety invariants:
 * - Zero network, filesystem, subprocess, or VMRuntime operations.
 * - Never emits raw exception messages or Java stack traces.
 */
public final class DevGenPinch {
    private static final int EXPECTED_ARGS = 9;
    private static final long MIN_DURATION_MS = 1L;
    private static final long MAX_DURATION_MS = 60_000L;
    private static final long STEP_INTERVAL_MS = 10L;
    private static final int MAX_STEPS = 600;
    private static final int INJECT_MODE_WAIT_FOR_FINISH = 2;

    private static final String TOKEN_OK = "DEVGEN_PINCH_OK";
    private static final String ERR_INVALID_ARGS = "DEVGEN_PINCH_ERR:INVALID_ARGS";
    private static final String ERR_SERVICE_UNAVAILABLE = "DEVGEN_PINCH_ERR:SERVICE_UNAVAILABLE";
    private static final String ERR_INJECT_REJECTED = "DEVGEN_PINCH_ERR:INJECT_REJECTED";
    private static final String ERR_INVOKE_PREFIX = "DEVGEN_PINCH_ERR:INVOKE_FAILED:";

    private static final class InjectionRejectedException extends Exception {
        private static final long serialVersionUID = 1L;
    }

    private DevGenPinch() {
    }

    public static void main(String[] args) {
        int code = run(args);
        System.exit(code);
    }

    private static int run(String[] args) {
        if (args == null || args.length != EXPECTED_ARGS) {
            emit(ERR_INVALID_ARGS);
            return 2;
        }

        float x1Start;
        float y1Start;
        float x1End;
        float y1End;
        float x2Start;
        float y2Start;
        float x2End;
        float y2End;
        long durationMs;

        try {
            x1Start = parseFiniteFloat(args[0]);
            y1Start = parseFiniteFloat(args[1]);
            x1End = parseFiniteFloat(args[2]);
            y1End = parseFiniteFloat(args[3]);
            x2Start = parseFiniteFloat(args[4]);
            y2Start = parseFiniteFloat(args[5]);
            x2End = parseFiniteFloat(args[6]);
            y2End = parseFiniteFloat(args[7]);
            durationMs = parseDurationMs(args[8]);
        } catch (IllegalArgumentException badArg) {
            emit(ERR_INVALID_ARGS);
            return 2;
        }

        Object inputManager;
        Method injectMethod;
        try {
            inputManager = getInputManagerService();
            if (inputManager == null) {
                emit(ERR_SERVICE_UNAVAILABLE);
                return 4;
            }
            injectMethod = inputManager.getClass().getMethod("injectInputEvent", InputEvent.class, int.class);
        } catch (Throwable err) {
            emitFailure(err);
            return 5;
        }

        try {
            dispatchPinch(inputManager, injectMethod, x1Start, y1Start, x1End, y1End, x2Start, y2Start, x2End, y2End, durationMs);
            emit(TOKEN_OK);
            return 0;
        } catch (InjectionRejectedException rejected) {
            emit(ERR_INJECT_REJECTED);
            return 6;
        } catch (Throwable err) {
            emitFailure(err);
            return 5;
        }
    }

    private static Object getInputManagerService() throws Exception {
        Class<?> serviceManager = Class.forName("android.os.ServiceManager");
        Method getService = serviceManager.getMethod("getService", String.class);
        Object binderObj = getService.invoke(null, "input");
        if (!(binderObj instanceof IBinder)) {
            return null;
        }
        Class<?> stub = Class.forName("android.hardware.input.IInputManager$Stub");
        Method asInterface = stub.getMethod("asInterface", IBinder.class);
        return asInterface.invoke(null, binderObj);
    }

    private static void dispatchPinch(
            Object inputManager,
            Method injectMethod,
            float x1Start,
            float y1Start,
            float x1End,
            float y1End,
            float x2Start,
            float y2Start,
            float x2End,
            float y2End,
            long durationMs) throws Exception {
        MotionEvent.PointerProperties[] props1 = new MotionEvent.PointerProperties[] {
            createPointerProps(0)
        };
        MotionEvent.PointerProperties[] props2 = new MotionEvent.PointerProperties[] {
            createPointerProps(0),
            createPointerProps(1)
        };

        MotionEvent.PointerCoords[] coords1 = new MotionEvent.PointerCoords[] {
            createPointerCoords(x1Start, y1Start)
        };
        MotionEvent.PointerCoords[] coords2 = new MotionEvent.PointerCoords[] {
            createPointerCoords(x1Start, y1Start),
            createPointerCoords(x2Start, y2Start)
        };

        MotionEvent.PointerCoords[] lastAcceptedCoords1 = new MotionEvent.PointerCoords[] {
            createPointerCoords(x1Start, y1Start)
        };
        MotionEvent.PointerCoords[] lastAcceptedCoords2 = new MotionEvent.PointerCoords[] {
            createPointerCoords(x1Start, y1Start),
            createPointerCoords(x2Start, y2Start)
        };
        int activePointerCount = 0;

        long downTime = SystemClock.uptimeMillis();

        try {
            // Pointer 0 down
            injectMotion(inputManager, injectMethod, downTime, downTime, MotionEvent.ACTION_DOWN, 1, props1, coords1);
            activePointerCount = 1;
            copyCoords(coords1[0], lastAcceptedCoords1[0]);

            // Pointer 1 down
            long pointerDownAction = MotionEvent.ACTION_POINTER_DOWN | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
            injectMotion(inputManager, injectMethod, downTime, SystemClock.uptimeMillis(), (int) pointerDownAction, 2, props2, coords2);
            activePointerCount = 2;
            copyCoords(coords2[0], lastAcceptedCoords2[0]);
            copyCoords(coords2[1], lastAcceptedCoords2[1]);

            int steps = (int) Math.min(MAX_STEPS, Math.max(1L, durationMs / STEP_INTERVAL_MS));
            long gestureStart = SystemClock.uptimeMillis();
            for (int step = 1; step <= steps; step++) {
                long targetTime = gestureStart + (durationMs * (long) step) / (long) steps;
                long now = SystemClock.uptimeMillis();
                long remaining = targetTime - now;
                if (remaining > 0L) {
                    SystemClock.sleep(remaining);
                    now = SystemClock.uptimeMillis();
                }
                long elapsed = Math.max(0L, now - gestureStart);
                boolean reachedDeadline = elapsed >= durationMs;
                float t = (reachedDeadline || step == steps)
                        ? 1.0f
                        : Math.min(1.0f, (float) elapsed / (float) durationMs);
                coords2[0].x = lerp(x1Start, x1End, t);
                coords2[0].y = lerp(y1Start, y1End, t);
                coords2[1].x = lerp(x2Start, x2End, t);
                coords2[1].y = lerp(y2Start, y2End, t);
                injectMotion(inputManager, injectMethod, downTime, now, MotionEvent.ACTION_MOVE, 2, props2, coords2);
                copyCoords(coords2[0], lastAcceptedCoords2[0]);
                copyCoords(coords2[1], lastAcceptedCoords2[1]);
                if (reachedDeadline) {
                    break;
                }
            }

            // Pointer 1 up
            coords2[0].x = x1End;
            coords2[0].y = y1End;
            coords2[1].x = x2End;
            coords2[1].y = y2End;
            long pointerUpAction = MotionEvent.ACTION_POINTER_UP | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
            injectMotion(inputManager, injectMethod, downTime, SystemClock.uptimeMillis(), (int) pointerUpAction, 2, props2, coords2);
            activePointerCount = 1;
            lastAcceptedCoords1[0].x = x1End;
            lastAcceptedCoords1[0].y = y1End;

            // Pointer 0 up
            coords1[0].x = x1End;
            coords1[0].y = y1End;
            injectMotion(inputManager, injectMethod, downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, 1, props1, coords1);
            activePointerCount = 0;
        } catch (InjectionRejectedException rejected) {
            attemptCancel(
                    inputManager,
                    injectMethod,
                    downTime,
                    activePointerCount,
                    props1,
                    lastAcceptedCoords1,
                    props2,
                    lastAcceptedCoords2);
            throw rejected;
        }
    }

    private static void attemptCancel(
            Object inputManager,
            Method injectMethod,
            long downTime,
            int activePointerCount,
            MotionEvent.PointerProperties[] props1,
            MotionEvent.PointerCoords[] coords1,
            MotionEvent.PointerProperties[] props2,
            MotionEvent.PointerCoords[] coords2) {
        if (activePointerCount <= 0) {
            return;
        }
        try {
            if (activePointerCount == 1) {
                injectMotion(
                        inputManager,
                        injectMethod,
                        downTime,
                        SystemClock.uptimeMillis(),
                        MotionEvent.ACTION_CANCEL,
                        1,
                        props1,
                        coords1);
            } else {
                injectMotion(
                        inputManager,
                        injectMethod,
                        downTime,
                        SystemClock.uptimeMillis(),
                        MotionEvent.ACTION_CANCEL,
                        2,
                        props2,
                        coords2);
            }
        } catch (Throwable ignored) {
            // Best-effort cleanup must never mask the original InjectionRejectedException.
        }
    }

    private static void copyCoords(MotionEvent.PointerCoords source, MotionEvent.PointerCoords target) {
        target.x = source.x;
        target.y = source.y;
        target.pressure = source.pressure;
        target.size = source.size;
    }

    private static void injectMotion(
            Object inputManager,
            Method injectMethod,
            long downTime,
            long eventTime,
            int action,
            int pointerCount,
            MotionEvent.PointerProperties[] props,
            MotionEvent.PointerCoords[] coords) throws Exception {
        MotionEvent event = MotionEvent.obtain(
                downTime,
                eventTime,
                action,
                pointerCount,
                props,
                coords,
                0,
                0,
                1.0f,
                1.0f,
                0,
                0,
                InputDevice.SOURCE_TOUCHSCREEN,
                0);
        try {
            Object injected = injectMethod.invoke(inputManager, event, Integer.valueOf(INJECT_MODE_WAIT_FOR_FINISH));
            if (!Boolean.TRUE.equals(injected)) {
                throw new InjectionRejectedException();
            }
        } finally {
            event.recycle();
        }
    }

    private static MotionEvent.PointerProperties createPointerProps(int id) {
        MotionEvent.PointerProperties props = new MotionEvent.PointerProperties();
        props.id = id;
        props.toolType = MotionEvent.TOOL_TYPE_FINGER;
        return props;
    }

    private static MotionEvent.PointerCoords createPointerCoords(float x, float y) {
        MotionEvent.PointerCoords coords = new MotionEvent.PointerCoords();
        coords.x = x;
        coords.y = y;
        coords.pressure = 1.0f;
        coords.size = 1.0f;
        return coords;
    }

    private static float lerp(float start, float end, float t) {
        return start + (end - start) * t;
    }

    private static float parseFiniteFloat(String value) {
        float parsed = Float.parseFloat(value);
        if (!Float.isFinite(parsed)) {
            throw new IllegalArgumentException("Non-finite float argument");
        }
        return parsed;
    }

    private static long parseDurationMs(String value) {
        long parsed = Long.parseLong(value);
        if (parsed < MIN_DURATION_MS || parsed > MAX_DURATION_MS) {
            throw new IllegalArgumentException("Duration out of bounds");
        }
        return parsed;
    }

    private static void emitFailure(Throwable err) {
        Throwable target = err;
        if (err instanceof InvocationTargetException) {
            Throwable cause = ((InvocationTargetException) err).getTargetException();
            if (cause != null) {
                target = cause;
            }
        }
        String rawName = target.getClass().getSimpleName();
        StringBuilder safeName = new StringBuilder();
        for (int i = 0; i < rawName.length(); i++) {
            char c = rawName.charAt(i);
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '$') {
                safeName.append(c);
            }
        }
        String label = safeName.length() > 0 ? safeName.toString() : "Throwable";
        emit(ERR_INVOKE_PREFIX + label);
    }

    private static void emit(String token) {
        System.out.println(token);
        System.out.flush();
    }
}
