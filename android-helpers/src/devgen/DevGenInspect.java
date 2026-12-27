// SPDX-License-Identifier: MIT
// Clean-room implementation of devgen.DevGenInspect for DevGen Lite.
// This file is an independent clean-room implementation and is not a reconstruction
// of any previously distributed precompiled binary.

package devgen;

import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Stateless Android UI hierarchy inspector executed via app_process under shell UID (2000).
 *
 * Connects to UiAutomation directly in memory using a dedicated HandlerThread and streams the
 * active window AccessibilityNodeInfo tree as UTF-8 XML to stdout without writing temporary
 * files to disk.
 *
 * Privacy and safety invariants:
 * - Zero network, filesystem, or subprocess operations.
 * - Uses narrowly scoped VMRuntime.setHiddenApiExemptions prefixes solely to access UiAutomation /
 *   UiAutomationConnection / IUiAutomationConnection under app_process shell UID (2000).
 * - Never emits raw exception messages or Java stack traces.
 */
public final class DevGenInspect {
    private static final int MAX_DEPTH = 128;
    private static final int MAX_NODES = 10_000;
    private static final long THREAD_JOIN_TIMEOUT_MS = 1_000L;
    private static final int ROOT_POLL_MAX_ATTEMPTS = 20;
    private static final long ROOT_POLL_INTERVAL_MS = 25L;

    private static final String ERR_INVALID_ARGS = "DEVGEN_INSPECT_ERR:INVALID_ARGS";
    private static final String ERR_ROOT_WINDOW_NULL = "DEVGEN_INSPECT_ERR:ROOT_WINDOW_NULL";
    private static final String ERR_NODE_LIMIT = "DEVGEN_INSPECT_ERR:NODE_LIMIT_EXCEEDED";
    private static final String ERR_INVOKE_PREFIX = "DEVGEN_INSPECT_ERR:INVOKE_FAILED:";

    private static final class DumpBudget {
        int nodes;
        boolean limitHit;
    }

    private DevGenInspect() {
    }

    public static void main(String[] args) {
        int code = run(args);
        System.exit(code);
    }

    private static int run(String[] args) {
        if (args != null && args.length != 0) {
            emit(ERR_INVALID_ARGS);
            return 2;
        }

        HandlerThread handlerThread = null;
        Object uiAutomation = null;
        Method disconnectMethod = null;
        try {
            exemptHiddenApis();

            handlerThread = new HandlerThread("DevGenInspect");
            handlerThread.start();
            Looper looper = handlerThread.getLooper();
            if (looper == null) {
                emit(ERR_INVOKE_PREFIX + "IllegalStateException");
                return 5;
            }

            Class<?> connectionIface = Class.forName("android.app.IUiAutomationConnection");
            Class<?> connectionImpl = Class.forName("android.app.UiAutomationConnection");
            Constructor<?> connectionCtor = connectionImpl.getDeclaredConstructor();
            connectionCtor.setAccessible(true);
            Object connection = connectionCtor.newInstance();

            Class<?> uiAutomationClass = Class.forName("android.app.UiAutomation");
            Constructor<?> uiAutomationCtor = uiAutomationClass.getDeclaredConstructor(Looper.class, connectionIface);
            uiAutomationCtor.setAccessible(true);
            uiAutomation = uiAutomationCtor.newInstance(looper, connection);

            Method connectMethod = uiAutomationClass.getDeclaredMethod("connect");
            connectMethod.setAccessible(true);
            disconnectMethod = uiAutomationClass.getDeclaredMethod("disconnect");
            disconnectMethod.setAccessible(true);
            Method getRootMethod = uiAutomationClass.getDeclaredMethod("getRootInActiveWindow");
            getRootMethod.setAccessible(true);

            connectMethod.invoke(uiAutomation);

            Object rootObj = null;
            for (int attempt = 0; attempt < ROOT_POLL_MAX_ATTEMPTS; attempt++) {
                Object candidate = getRootMethod.invoke(uiAutomation);
                if (candidate instanceof AccessibilityNodeInfo) {
                    rootObj = candidate;
                    break;
                }
                if (attempt + 1 < ROOT_POLL_MAX_ATTEMPTS) {
                    try {
                        Thread.sleep(ROOT_POLL_INTERVAL_MS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        emitFailure(interrupted);
                        return 5;
                    }
                }
            }
            if (!(rootObj instanceof AccessibilityNodeInfo)) {
                emit(ERR_ROOT_WINDOW_NULL);
                return 3;
            }

            AccessibilityNodeInfo root = (AccessibilityNodeInfo) rootObj;
            Integer rotation = readDisplayRotation();
            StringBuilder xml = new StringBuilder(16_384);
            xml.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n");
            if (rotation != null) {
                xml.append("<hierarchy rotation=\"").append(rotation.intValue()).append("\">\n");
            } else {
                xml.append("<hierarchy>\n");
            }

            DumpBudget budget = new DumpBudget();
            Rect bounds = new Rect();
            dumpNode(root, 0, 0, xml, bounds, budget);

            xml.append("</hierarchy>");
            if (budget.limitHit) {
                emit(ERR_NODE_LIMIT);
                return 4;
            }

            System.out.println(xml.toString());
            System.out.flush();
            return 0;
        } catch (Throwable err) {
            emitFailure(err);
            return 5;
        } finally {
            if (uiAutomation != null && disconnectMethod != null) {
                try {
                    disconnectMethod.invoke(uiAutomation);
                } catch (Throwable ignored) {
                    // Best-effort cleanup only.
                }
            }
            if (handlerThread != null) {
                try {
                    handlerThread.quitSafely();
                    handlerThread.join(THREAD_JOIN_TIMEOUT_MS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } catch (Throwable ignored) {
                    // Best-effort cleanup only.
                }
            }
        }
    }

    private static Integer readDisplayRotation() {
        try {
            Class<?> smClass = Class.forName("android.os.ServiceManager");
            Method getService = smClass.getMethod("getService", String.class);
            Object binderObj = getService.invoke(null, "window");
            if (!(binderObj instanceof IBinder)) {
                return null;
            }
            Class<?> stubClass = Class.forName("android.view.IWindowManager$Stub");
            Method asInterface = stubClass.getMethod("asInterface", IBinder.class);
            Object wm = asInterface.invoke(null, binderObj);
            if (wm == null) {
                return null;
            }
            Method getRotation = wm.getClass().getMethod("getDefaultDisplayRotation");
            Object rotObj = getRotation.invoke(wm);
            if (rotObj instanceof Integer) {
                int r = ((Integer) rotObj).intValue();
                if (r >= 0 && r <= 3) {
                    return Integer.valueOf(r);
                }
            }
        } catch (Throwable ignored) {
            // Best-effort only: omit rotation attribute rather than emitting a hardcoded guess.
        }
        return null;
    }

    private static void exemptHiddenApis() throws Exception {
        Class<?> vmRuntimeClass = Class.forName("dalvik.system.VMRuntime");
        Method getRuntime = vmRuntimeClass.getDeclaredMethod("getRuntime");
        Object runtime = getRuntime.invoke(null);
        Method setExemptions = vmRuntimeClass.getDeclaredMethod("setHiddenApiExemptions", String[].class);
        String[] prefixes = new String[] {
            "Landroid/app/UiAutomation;",
            "Landroid/app/UiAutomation$",
            "Landroid/app/UiAutomationConnection;",
            "Landroid/app/IUiAutomationConnection;",
            "Landroid/app/IUiAutomationConnection$",
        };
        setExemptions.invoke(runtime, new Object[] { prefixes });
    }

    private static void dumpNode(
            AccessibilityNodeInfo node,
            int index,
            int depth,
            StringBuilder out,
            Rect scratchBounds,
            DumpBudget budget) {
        if (node == null || budget.limitHit) {
            return;
        }
        if (depth > MAX_DEPTH || budget.nodes >= MAX_NODES) {
            budget.limitHit = true;
            return;
        }
        budget.nodes++;

        node.getBoundsInScreen(scratchBounds);

        out.append("  <node index=\"").append(index).append('"');
        appendAttr(out, "text", safeText(node.getText()));
        appendAttr(out, "resource-id", safeString(node.getViewIdResourceName()));
        appendAttr(out, "class", safeText(node.getClassName()));
        appendAttr(out, "package", safeText(node.getPackageName()));
        appendAttr(out, "content-desc", safeText(node.getContentDescription()));
        appendBoolAttr(out, "checkable", node.isCheckable());
        appendBoolAttr(out, "checked", node.isChecked());
        appendBoolAttr(out, "clickable", node.isClickable());
        appendBoolAttr(out, "enabled", node.isEnabled());
        appendBoolAttr(out, "focusable", node.isFocusable());
        appendBoolAttr(out, "focused", node.isFocused());
        appendBoolAttr(out, "scrollable", node.isScrollable());
        appendBoolAttr(out, "long-clickable", node.isLongClickable());
        appendBoolAttr(out, "password", node.isPassword());
        appendBoolAttr(out, "selected", node.isSelected());
        appendBoolAttr(out, "visible-to-user", node.isVisibleToUser());
        out.append(" bounds=\"[")
                .append(scratchBounds.left)
                .append(',')
                .append(scratchBounds.top)
                .append("][")
                .append(scratchBounds.right)
                .append(',')
                .append(scratchBounds.bottom)
                .append("]\"");

        int childCount = node.getChildCount();
        if (childCount <= 0) {
            out.append(" />\n");
            return;
        }

        out.append(">\n");
        for (int i = 0; i < childCount; i++) {
            if (budget.limitHit) {
                break;
            }
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                dumpNode(child, i, depth + 1, out, scratchBounds, budget);
            }
        }
        out.append("  </node>\n");
    }

    private static void appendAttr(StringBuilder out, String name, String value) {
        out.append(' ').append(name).append("=\"");
        escapeXml(out, value);
        out.append('"');
    }

    private static void appendBoolAttr(StringBuilder out, String name, boolean value) {
        out.append(' ').append(name).append("=\"").append(value ? "true" : "false").append('"');
    }

    private static String safeText(CharSequence value) {
        return value != null ? value.toString() : "";
    }

    private static String safeString(String value) {
        return value != null ? value : "";
    }

    private static void escapeXml(StringBuilder out, String value) {
        int length = value.length();
        for (int i = 0; i < length; i++) {
            char c = value.charAt(i);
            switch (c) {
                case '&':
                    out.append("&amp;");
                    break;
                case '<':
                    out.append("&lt;");
                    break;
                case '>':
                    out.append("&gt;");
                    break;
                case '"':
                    out.append("&quot;");
                    break;
                case '\'':
                    out.append("&apos;");
                    break;
                default:
                    if (Character.isHighSurrogate(c)) {
                        if (i + 1 < length) {
                            char low = value.charAt(i + 1);
                            if (Character.isLowSurrogate(low)) {
                                int codePoint = Character.toCodePoint(c, low);
                                if (isValidXmlCodePoint(codePoint)) {
                                    out.append(c);
                                    out.append(low);
                                }
                                i++;
                            }
                        }
                    } else if (Character.isLowSurrogate(c)) {
                        // Omit unpaired low surrogate to keep XML well-formed.
                    } else if (isValidXmlCodePoint(c)) {
                        out.append(c);
                    }
                    break;
            }
        }
    }

    private static boolean isValidXmlCodePoint(int codePoint) {
        return codePoint == 0x9
                || codePoint == 0xA
                || codePoint == 0xD
                || (codePoint >= 0x20 && codePoint <= 0xD7FF)
                || (codePoint >= 0xE000 && codePoint <= 0xFFFD)
                || (codePoint >= 0x10000 && codePoint <= 0x10FFFF);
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
