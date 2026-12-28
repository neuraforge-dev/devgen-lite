import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { handleTouchTool } from '../mcp/handlers/touch-handlers.js';
import { handleVisionTool } from '../mcp/handlers/vision-handlers.js';
import { UiNodeFinder, extractCompleteHierarchyXml } from '../touch/ui-node-finder.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { calculatePinchCoordinates } from '../touch/gesture-math.js';
import { AdbBridge } from '../device/adb-bridge.js';
import { InspectHelper } from '../touch/inspect-helper.js';
import { PinchHelper } from '../touch/pinch-helper.js';
import { createInspectionEvidence, formatInspectionEvidence } from '../mcp/handlers/inspection-evidence.js';
import { handleTelemetryTool } from '../mcp/handlers/telemetry-handlers.js';
import { TelemetryService } from '../device/telemetry-service.js';
import { parseGfxInfo } from '../device/gfxinfo-parser.js';
import { LaunchSpeedometer } from '../benchmark/launch-speedometer.js';
import { SubconsciousAnomalyRadar } from '../device/crash-radar.js';
import { describeContactSettle, describePostObservation, settlePayloadFields } from '../mcp/handlers/handler-context.js';
import type { ContactObservation, ServerContext } from '../mcp/handlers/handler-context.js';
import type { ScreenContext } from '../types/device.js';

const pkg = 'com.example.execution';

test('UiNodeFinder.getDiagnosticHint provides scrollable container hints for off-screen targets', async () => {
  const xmlWithScroll = `<hierarchy rotation="0">
    <node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node class="android.widget.ScrollView" scrollable="true" bounds="[0,200][1080,2200]">
        <node class="android.widget.TextView" text="Item 1" bounds="[0,200][1080,400]"/>
      </node>
    </node>
  </hierarchy>`;
  const hint = UiNodeFinder.getDiagnosticHint(xmlWithScroll);
  assert.match(hint, /Diagnostic Hint: Screen has 1 scrollable container/);
  assert.match(hint, /ScrollView/);
  assert.match(hint, /swiping finger up \(reveals content below\)/);
  assert.match(hint, /devgen_lite_dispatch_gesture { direction: 'up' }/);

  const xmlWithHorizontalScroll = `<hierarchy rotation="0">
    <node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node class="android.widget.HorizontalScrollView" scrollable="true" bounds="[0,200][1080,600]">
        <node class="android.widget.TextView" text="Card 1" bounds="[0,200][600,600]"/>
      </node>
    </node>
  </hierarchy>`;
  const horizontalHint = UiNodeFinder.getDiagnosticHint(xmlWithHorizontalScroll);
  assert.match(horizontalHint, /HorizontalScrollView/);
  assert.match(horizontalHint, /swiping finger left \(reveals content to the right\)/);
  assert.match(horizontalHint, /devgen_lite_dispatch_gesture { direction: 'left' }/);

  const xmlWithoutScroll = `<hierarchy rotation="0"><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]"/></hierarchy>`;
  assert.equal(UiNodeFinder.getDiagnosticHint(xmlWithoutScroll), '');
});

test('text input takes a change baseline without paying for a second settle watch', async () => {
  const requireSettledReads: Array<boolean | undefined> = [];
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'input-baseline' },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async (_serial: string, _pkg?: string, requireSettled?: boolean) => {
      requireSettledReads.push(requireSettled);
      return {
        xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
        foregroundActivity: 'Main', consistent: true,
      };
    },
    invalidateSettledFreshness: () => { },
    touchEngine: {
      inputText: async () => ({ success: true, durationMs: 1, details: 'Typed "hello"' }),
    },
    observeContactOutcome: async () => ({
      settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
    }),
  } as unknown as ServerContext;

  await handleTouchTool(ctx, 'devgen_lite_input_keyboard', { action: 'text', text: 'hello', autoFocus: false });

  assert.deepEqual(requireSettledReads, [false],
    'A change baseline must be a plain read; a settled baseline repeats the post-input settle watch');
});

test('handleTouchTool devgen_dispatch_gesture supports action: scroll and coordinate swipe aliases', async () => {
  let swipedCoords: { x1: number; y1: number; x2: number; y2: number } | undefined;
  let flickDir: string | undefined;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      readScreenContext: async () => ({
        xml: '<hierarchy/>',
        foregroundPackage: pkg,
        foregroundActivity: 'Main',
        consistent: true,
        settled: true,
      }),
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => { },
    readInteractionSource: async () => undefined,
    observeContactOutcome: async () => ({
      settleNote: '',
      driftAlert: '',
      postObservation: 'READ (hierarchy only; not intended outcome verification)',
    }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      flick: async (direction: string) => {
        flickDir = direction;
        return { success: true, durationMs: 50, details: `Flicked ${direction}` };
      },
      swipe: async (x1: number, y1: number, x2: number, y2: number) => {
        swipedCoords = { x1, y1, x2, y2 };
        return { success: true, durationMs: 100, details: `Swiped ${x1},${y1} -> ${x2},${y2}` };
      },
    },
  } as unknown as ServerContext;

  // 1. action: 'scroll' with directional fallback to 'down'
  const scrollRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'scroll' });
  assert.ok(scrollRes);
  assert.equal(flickDir, 'down');

  // 2. action: 'swipe' with x, y, x2, y2 coordinate mapping
  const swipeRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'swipe',
    x: 500,
    y: 1200,
    x2: 500,
    y2: 400,
  });
  assert.ok(swipeRes);
  assert.deepEqual(swipedCoords, { x1: 500, y1: 1200, x2: 500, y2: 400 });
});

test('UiNodeFinder.getCompactInspection and devgen_inspect_screen expose resourceIdSuffix', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Log In" resource-id="${pkg}:id/btn_login" bounds="[100,100][400,200]" clickable="true"/>
      <node package="${pkg}" class="android.widget.EditText" text="" resource-id="${pkg}:id/input_user" bounds="[100,300][400,400]"/>
    </node>
  </hierarchy>`;

  const inspection = UiNodeFinder.getCompactInspection(xml, pkg);
  assert.equal(inspection.clickables.length, 1);
  assert.equal(inspection.clickables[0].label, 'Log In');
  assert.equal(inspection.clickables[0].resourceIdSuffix, 'btn_login');

  assert.equal(inspection.inputs.length, 1);
  assert.equal(inspection.inputs[0].resourceIdSuffix, 'input_user');

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'LoginActivity',
        treePackage: pkg,
        consistent: true,
        settled: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const result = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text || '';
  const evidence = result.structuredContent as unknown as {
    measurements: {
      hierarchyDerived: {
        data: {
          inspection: {
            clickables: Array<{ resourceIdSuffix?: string }>;
            inputs: Array<{ resourceIdSuffix?: string }>;
          };
        };
      };
    };
  };
  const parsed = evidence.measurements.hierarchyDerived.data.inspection;
  assert.equal(parsed.clickables[0].resourceIdSuffix, 'btn_login');
  assert.equal(parsed.inputs[0].resourceIdSuffix, 'input_user');
  assert.ok(text.includes('btn_login'));
  assert.ok(text.includes('input_user'));
});

test('inspection and label resolution preserve non-ASCII labels without CP1252 artifacts', async () => {
  // Bengali "বন্ধ করুন" written as escapes so this fixture never depends on file encoding.
  const label = '\u09AC\u09A8\u09CD\u09A7 \u0995\u09B0\u09C1\u09A8';
  const xml = `<hierarchy><node package="${pkg}" class="android.widget.Button" text="${label}" clickable="true" bounds="[100,100][400,200]"/></hierarchy>`;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-bengali',
      readScreenContext: async () => ({
        xml, foregroundPackage: pkg, foregroundActivity: 'MainActivity', treePackage: pkg, consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const result = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text || '';
  assert.ok(text.includes(label), 'A non-ASCII label must survive inspection unchanged');
  assert.equal(/[\u00c0-\u00ff][\u00a0-\u00bf]/.test(text), false,
    'Inspection output must not carry CP1252-mangled label bytes');

  const target = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg }, label);
  assert.equal(target?.text, label, 'A non-ASCII target label must resolve against the same tree');
});

test('handleVisionTool devgen_capture_screen unpacks crop object', async () => {
  let capturedRegion: { x: number; y: number; width: number; height: number } | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-crop',
      getFocusedApp: async () => ({ packageName: pkg, activityName: 'Main' }),
    },
    resolveTargetPackage: () => pkg,
    captureService: {
      captureRegion: async (options: { x: number; y: number; width: number; height: number }) => {
        capturedRegion = options;
        return {
          base64: 'fake-png',
          width: options.width,
          height: options.height,
          screenWidth: 1080,
          screenHeight: 2400,
          byteLength: 100,
          latencyMs: 10,
          timestamp: Date.now(),
          isBlank: false,
          region: { x: options.x, y: options.y, width: options.width, height: options.height },
        };
      },
    },
  } as unknown as ServerContext;

  const res = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {
    crop: { x: 50, y: 100, width: 200, height: 150 },
  });
  assert.ok(res);
  assert.deepEqual(capturedRegion, { x: 50, y: 100, width: 200, height: 150, serial: 'mock-crop' });
});

test('handleVisionTool devgen_wait_for_change accepts timeoutMs alias', async () => {
  let passedWaitMs: number | undefined;
  let passedForceFresh: boolean | undefined;
  let invalidatedSerial: string | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-wait',
      dumpUiHierarchy: async (_serial: string, opts?: { forceFresh?: boolean }) => {
        passedForceFresh = opts?.forceFresh;
        return '<hierarchy/>';
      },
      waitForScreenSettled: async (_serial: string, initialXml: string, maxWaitMs: number) => {
        passedWaitMs = maxWaitMs;
        return {
          settled: true,
          transitionOccurred: false,
          settleLatencyMs: 50,
          settleEvidence: 'CONSECUTIVE_DUMPS_AGREED',
          settledXml: initialXml,
          validPostBaselineReads: 1,
          failedPollCount: 0,
        };
      },
    },
    invalidateSettledFreshness: (serial: string) => { invalidatedSerial = serial; },
  } as unknown as ServerContext;

  const res = await handleVisionTool(ctx, 'devgen_lite_wait_for_change', { timeoutMs: 2500 });
  assert.ok(res);
  assert.equal(passedWaitMs, 2500);
  assert.equal(passedForceFresh, true, 'baseline dump must bypass 750ms cache');
  assert.equal(invalidatedSerial, 'mock-wait', 'settled freshness cache must be invalidated');
  assert.equal((res.structuredContent as { settleEvidence?: string }).settleEvidence, 'CONSECUTIVE_DUMPS_AGREED',
    'The wait tool reports how the settle verdict was reached');
  const textContent = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(textContent, /Screen Static/);
  assert.match(textContent, /visual-only\/WebView changes are not detected/);
  assert.doesNotMatch(textContent, /^\{.*\}$/);
});

test('handleTelemetryTool devgen_get_app_telemetry accepts targetPackage alias', async () => {
  let queriedPkg: string | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-telemetry',
    },
    resolveTargetPackage: (pkg: unknown) => pkg as string | undefined,
    telemetryService: {
      collectTelemetry: async (pkg?: string) => {
        queriedPkg = pkg;
        return {
          packageName: pkg || 'unknown',
          deviceModel: 'TestModel',
          ramMb: 128,
          cpuPercent: 5,
          totalFrames: 100,
          jankyFrames: 2,
          jankPercent: 2,
          warnings: [],
        };
      },
    },
  } as unknown as ServerContext;

  const res = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry',
  });
  assert.ok(res);
  assert.equal(queriedPkg, 'com.example.telemetry');
});

test('launch iteration requests reach the benchmark engine unclamped', async () => {
  let requested: number | undefined;
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'mock-telemetry' },
    resolveTargetPackage: (pkg: unknown) => pkg as string | undefined,
    telemetryService: {
      collectTelemetry: async (pkg?: string) => ({
        packageName: pkg || 'unknown', deviceModel: 'TestModel', ramMb: 128, cpuPercent: 5,
        totalFrames: 100, jankyFrames: 2, jankPercent: 2, warnings: [],
      }),
    },
    launchSpeedometer: {
      benchmark: async (options: { iterations?: number }) => {
        requested = options.iterations;
        return { coldStartMs: 100, warmStartMs: 50, activity: 'MainActivity' };
      },
    },
  } as unknown as ServerContext;

  await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry', measureLaunchSpeed: true, iterations: 9,
  });
  assert.equal(requested, 9, 'The benchmark owns the accepted range, so the handler must not clamp it');
});

test('handleTelemetryTool renders not measured instead of undefined while preserving valid zero metrics', async () => {
  const ctxMissing = {
    bridge: { resolveActiveSerial: async () => 'tel-missing' },
    resolveTargetPackage: () => 'com.example.telemetry',
    telemetryService: {
      collectTelemetry: async () => ({
        packageName: 'com.example.telemetry',
        activityName: 'MainActivity',
        deviceModel: 'TestModel',
        ramMb: undefined,
        cpuPercent: undefined,
        totalFrames: undefined,
        jankyFrames: undefined,
        jankPercent: undefined,
        warnings: ['meminfo failed', 'cpuinfo reported no CPU line', 'gfxinfo reported no frame counters'],
        timestamp: Date.now(),
      }),
    },
  } as unknown as ServerContext;

  const missingRes = await handleTelemetryTool(ctxMissing, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry',
  });
  assert.ok(missingRes);
  const missingText = missingRes.content.map(c => c.text ?? '').join('\n');
  assert.doesNotMatch(missingText, /\bundefined\b/);
  assert.match(missingText, /Memory: not measured/);
  assert.match(missingText, /CPU: not measured/);
  assert.match(missingText, /Rendering: not measured/);
  assert.match(missingText, /Warnings: meminfo failed; cpuinfo reported no CPU line; gfxinfo reported no frame counters/);

  const ctxZero = {
    bridge: { resolveActiveSerial: async () => 'tel-zero' },
    resolveTargetPackage: () => 'com.example.telemetry',
    telemetryService: {
      collectTelemetry: async () => ({
        packageName: 'com.example.telemetry',
        activityName: 'MainActivity',
        deviceModel: 'TestModel',
        ramMb: 256,
        cpuPercent: 0,
        totalFrames: 120,
        jankyFrames: 0,
        jankPercent: 0,
        warnings: [],
        timestamp: Date.now(),
      }),
    },
  } as unknown as ServerContext;

  const zeroRes = await handleTelemetryTool(ctxZero, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry',
  });
  assert.ok(zeroRes);
  const zeroText = zeroRes.content.map(c => c.text ?? '').join('\n');
  assert.match(zeroText, /Memory: 256 MB RAM/);
  assert.match(zeroText, /CPU: 0% load/);
  assert.match(zeroText, /Rendering: 0% jank \(0\/120 frames, process lifetime\)/);
});

test('TelemetryService records warning when gfxinfo reports 0 total frames rendered', async () => {
  const bridge = {
    resolveActiveSerial: async () => 'tel-zero-frames',
    getFocusedApp: async () => ({ packageName: 'com.example.telemetry', activityName: 'Main', pid: 4242 }),
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.startsWith('dumpsys meminfo')) return 'TOTAL PSS: 102400';
      if (cmd === 'dumpsys cpuinfo') return '  0.0% 4242/com.example.telemetry: 0% user';
      if (cmd.startsWith('dumpsys gfxinfo')) return 'Total frames rendered: 0\nJanky frames: 0';
      return '';
    },
    getDeviceName: async () => 'TestModel',
  } as unknown as import('../device/adb-bridge.js').AdbBridge;

  const result = await new TelemetryService(bridge).collectTelemetry('com.example.telemetry');
  assert.ok(result);
  assert.equal(result.totalFrames, 0);
  assert.equal(result.jankyFrames, 0);
  assert.equal(result.jankPercent, undefined);
  assert.ok(result.warnings.some(w => /0 total frames rendered.*jank percentage is not measured/i.test(w)));

  const ctx = {
    bridge: { resolveActiveSerial: async () => 'tel-zero-frames' },
    resolveTargetPackage: () => 'com.example.telemetry',
    telemetryService: { collectTelemetry: async () => result },
  } as unknown as ServerContext;
  const toolRes = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry',
  });
  const text = toolRes?.content.map(c => c.text ?? '').join('\n') ?? '';
  assert.doesNotMatch(text, /\bundefined\b/);
  assert.match(text, /jank not measured \(janky frames: 0, total frames: 0, process lifetime\)/);
});

test('handleTouchTool devgen_lite_input_keyboard action text auto-focuses selectors and pairs with tap for coordinates', async () => {
  const tappedCoords: Array<{ x: number; y: number }> = [];
  let typedText: string | undefined;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      readScreenContext: async () => ({
        xml: `<hierarchy><node package="${pkg}" class="android.widget.EditText" text="Enter Name" resource-id="${pkg}:id/input_name" bounds="[100,200][300,260]"/></hierarchy>`,
        foregroundPackage: pkg,
        foregroundActivity: 'Main',
        treePackage: pkg,
        consistent: true,
      }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    readInteractionSource: async () => ({
      xml: `<hierarchy><node package="${pkg}" class="android.widget.EditText" text="Enter Name" resource-id="${pkg}:id/input_name" bounds="[100,200][300,260]"/></hierarchy>`,
      foregroundPackage: pkg,
      foregroundActivity: 'Main',
      treePackage: pkg,
      consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    observeContactOutcome: async () => ({ settleNote: '', driftAlert: '', outcome: 'SETTLED' }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      tap: async (x: number, y: number) => {
        tappedCoords.push({ x, y });
        return { success: true, target: { x, y }, durationMs: 50, action: 'tap', details: 'tap' };
      },
      clearFocusedInput: async () => 'cleared',
      inputText: async (text: string) => {
        typedText = text;
        return { success: true, action: 'input_text', details: 'Typed', durationMs: 100 };
      },
    },
  } as unknown as ServerContext;

  // 1. Unlabeled coordinate-only field: tap via dispatch_gesture, then type via input_keyboard (autoFocus: false)
  await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'tap',
    x: 150,
    y: 250,
    settle: false,
  });
  const res1 = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', {
    action: 'text',
    text: 'Test Coordinate Input',
    autoFocus: false,
  });
  assert.ok(res1);
  assert.equal(typedText, 'Test Coordinate Input');
  assert.equal(tappedCoords.length, 1);
  assert.deepEqual(tappedCoords[0], { x: 150, y: 250 });

  // 2. With targetLabel selector
  const res2 = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', {
    action: 'text',
    text: 'Test Selector Input',
    targetLabel: 'Enter Name',
  });
  assert.ok(res2);
  assert.equal(typedText, 'Test Selector Input');
  assert.equal(tappedCoords.length, 2);
  assert.deepEqual(tappedCoords[1], { x: 200, y: 230 });

  // 3. Without selectors (direct input to already-focused field)
  const res3 = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', {
    action: 'text',
    text: 'Test Direct Input',
  });
  assert.ok(res3);
  assert.equal(typedText, 'Test Direct Input');
  assert.equal(tappedCoords.length, 2); // No extra tap dispatched
});

test('UiNodeFinder.resolveTapTarget formats rich collision details on ambiguity', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Save" bounds="[10,10][100,50]"/>
      <node package="${pkg}" class="android.widget.Button" text="Save" resource-id="${pkg}:id/btn_save" bounds="[10,60][100,100]"/>
    </node>
  </hierarchy>`;

  assert.throws(
    () => UiNodeFinder.resolveTapTarget(xml, {}, 'Save'),
    /Ambiguous tap selector: 2 live elements match/
  );
  try {
    UiNodeFinder.resolveTapTarget(xml, {}, 'Save');
    assert.fail('Should have thrown');
  } catch (err) {
    const msg = (err as Error).message;
    assert.ok(msg.includes('at (55, 30)'));
    assert.ok(msg.includes('at (55, 80)'));
    assert.ok(msg.includes('[#btn_save]'));
  }
});

test('TouchEngine.tapElement rejects ambiguous selectors explicitly instead of falling back to heuristics', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Cancel" bounds="[10,10][100,50]"/>
      <node package="${pkg}" class="android.widget.Button" text="Cancel" bounds="[10,60][100,100]"/>
    </node>
  </hierarchy>`;
  const bridge = {
    ensureSerial: async () => 'mock-serial',
    resolveActiveSerial: async () => 'mock-serial',
    dumpUiHierarchy: async () => xml,
  } as unknown as AdbBridge;
  const engine = new TouchEngine(bridge);
  await assert.rejects(
    () => engine.tapElement({ text: 'Cancel' }, 65, 'mock-serial', xml),
    /Ambiguous tap selector: 2 live elements match/
  );
});

test('UiNodeFinder.resolveTapTarget disambiguates clickable button wrapping passive label', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.view.View" content-desc="Memo Desk" clickable="true" bounds="[100,100][300,200]">
        <node package="${pkg}" class="android.widget.TextView" text="Memo Desk" bounds="[120,120][280,180]"/>
      </node>
    </node>
  </hierarchy>`;

  const target = UiNodeFinder.resolveTapTarget(xml, {}, 'Memo Desk');
  assert.ok(target);
  assert.equal(target.className, 'android.view.View');
  assert.equal(target.clickable, true);
});

test('UiNodeFinder.resolveTapTarget matches Unicode ellipsis, smart quotes, and typographical characters', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="খুঁজুন…" bounds="[10,10][200,60]" clickable="true"/>
      <node package="${pkg}" class="android.widget.Button" text="“Submit Now”" bounds="[10,80][200,130]" clickable="true"/>
      <node package="${pkg}" class="android.widget.Button" text="Save — Later" bounds="[10,150][200,200]" clickable="true"/>
    </node>
  </hierarchy>`;

  // 1. Unicode ellipsis U+2026 matched via ASCII three dots
  const target1 = UiNodeFinder.resolveTapTarget(xml, {}, 'খুঁজুন...');
  assert.ok(target1);
  assert.equal(target1.center.x, 105);

  // 2. Unicode ellipsis matched via stripped base text
  const target2 = UiNodeFinder.resolveTapTarget(xml, {}, 'খুঁজুন');
  assert.ok(target2);
  assert.equal(target2.center.x, 105);

  // 3. Typographical curly double quotes matched via standard ASCII quotes
  const target3 = UiNodeFinder.resolveTapTarget(xml, {}, '"Submit Now"');
  assert.ok(target3);
  assert.equal(target3.center.y, 105);

  // 4. Typographical em-dash matched via standard ASCII hyphen
  const target4 = UiNodeFinder.resolveTapTarget(xml, {}, 'Save - Later');
  assert.ok(target4);
  assert.equal(target4.center.y, 175);
});

test('handleVisionTool devgen_inspect_screen supports allTexts flag', async () => {
  const texts = Array.from({ length: 30 }, (_, i) => `<node text="Item ${i}" bounds="[0,${i * 10}][100,${i * 10 + 10}]"/>`).join('');
  const xml = `<hierarchy><node package="${pkg}" class="android.view.View" bounds="[0,0][1000,1000]">${texts}</node></hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'MainActivity',
        treePackage: pkg,
        consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const resTruncated = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(resTruncated);
  const truncatedText = resTruncated.content.find(item => item.type === 'text')?.text || '';
  assert.ok(truncatedText.includes('more visible texts'));

  const resAll = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', { allTexts: true });
  assert.ok(resAll);
  const allText = resAll.content.find(item => item.type === 'text')?.text || '';
  assert.ok(!allText.includes('more visible texts'));
  assert.ok(allText.includes('Item 29'));
});

test('handleVisionTool devgen_inspect_screen supports verbose flag for clickables and texts', async () => {
  const buttons = Array.from({ length: 30 }, (_, i) => `<node text="Button ${i}" clickable="true" bounds="[0,${i * 10}][100,${i * 10 + 10}]"/>`).join('');
  const xml = `<hierarchy><node package="${pkg}" class="android.view.View" bounds="[0,0][1000,1000]">${buttons}</node></hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'MainActivity',
        treePackage: pkg,
        consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const resCapped = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(resCapped);
  const cappedText = resCapped.content.find(item => item.type === 'text')?.text || '';
  assert.ok(cappedText.includes('showing 25 of 30'));

  const resVerbose = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', { verbose: true });
  assert.ok(resVerbose);
  const verboseText = resVerbose.content.find(item => item.type === 'text')?.text || '';
  assert.ok(!verboseText.includes('showing 25 of 30'));
  assert.ok(verboseText.includes('Button 29'));
});

test('handleTouchTool devgen_lite_dispatch_gesture pipelines next-state elements into action response', async () => {
  const nextXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Next Button" clickable="true" bounds="[100,100][300,200]"/>
    </node>
  </hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tap: async () => ({ success: true, durationMs: 50, target: { x: 100, y: 100 } }),
    },
    observeContactOutcome: async () => ({
      settleNote: '\n• ⚡ State Mutation: ✅ Layout Mutated (Settled in 120ms)',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
      postContext: {
        xml: nextXml,
        treePackage: pkg,
        foregroundPackage: pkg,
        foregroundActivity: 'NextActivity',
        consistent: true,
        settled: true,
        settleEvidence: 'CONSECUTIVE_DUMPS_AGREED',
      },
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 100 });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(text, /📱 \*\*Next Screen Elements/);
  assert.match(text, /Next Button/);
  const payload = res.structuredContent as { settleEvidence?: string };
  assert.equal(payload.settleEvidence, 'CONSECUTIVE_DUMPS_AGREED',
    'The settle verdict rides in the payload as a field, not only inside the prose note');
});

test('a settled contact response is self-sufficient as the terminal read and discloses its own window', async () => {
  const formXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Create Subjects" bounds="[40,300][600,360]"/>
      <node package="${pkg}" class="android.widget.EditText" clickable="true" bounds="[40,420][1040,520]"/>
      <node package="${pkg}" class="android.widget.Button" text="+ Add Subject" clickable="false" enabled="false" bounds="[40,1320][1040,1440]"/>
      <node package="${pkg}" class="android.widget.Button" text="Create 1 Subject" clickable="true" bounds="[40,1480][1040,1600]"/>
    </node>
  </hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tap: async () => ({ success: true, durationMs: 50, target: { x: 100, y: 100 } }),
    },
    observeContactOutcome: async () => ({
      settleNote: '\n• ⚡ State Mutation: ✅ Layout Mutated (Settled in 400ms, single change after 400ms, stability not proven)',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
      postContext: {
        xml: formXml,
        treePackage: pkg,
        foregroundPackage: pkg,
        foregroundActivity: 'CreateSubjectsDialog',
        consistent: true,
        settled: true,
        settleEvidence: 'SINGLE_CHANGE_AFTER_400MS',
      },
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 100 });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  const payload = res.structuredContent as { postObservation?: string; settleNote?: string; settleEvidence?: string };

  // The contact returns its own live terminal read, which is why no follow-up inspection is owed.
  assert.equal(payload.postObservation, 'READ (hierarchy only; not intended outcome verification)',
    'A settled contact must deliver a live terminal read verdict instead of forcing a second inspection');
  assert.equal(payload.settleEvidence, 'SINGLE_CHANGE_AFTER_400MS');
  assert.match(payload.settleNote ?? '', /Layout Mutated/);

  // The delivered window states its own size, so the "outside the delivered window" carve-out stays checkable.
  assert.match(text, /📱 \*\*Next Screen Elements \(1 clickables, 1 inputs\):\*\*/);
  assert.match(text, /- \[Input\] "Text Field" @ \(540, 470\)/,
    'The form input must arrive with coordinates so text entry precedes control discovery');
  assert.match(text, /- "Create 1 Subject" @ \(540, 1540\)/,
    'The activated control must arrive in the same response that follows the text entry');

  // A disabled control stays in the visible text list while being absent from the clickable list.
  const compact = UiNodeFinder.getCompactInspection(formXml, pkg);
  assert.ok(compact.texts.includes('+ Add Subject'),
    'A disabled control must remain visible in the text list rather than disappearing from the screen report');
  assert.equal(compact.clickables.some((entry) => entry.label === '+ Add Subject'), false,
    'A disabled control must not be reported as a clickable contact target');
  assert.equal(compact.totalClickables, 1);
});

test('handleTouchTool devgen_lite_input_keyboard action text with submit sends ENTER keyevent', async () => {
  const executedShells: string[] = [];
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      executeShell: async (_serial: string, cmd: string) => {
        executedShells.push(cmd);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      inputText: async () => ({ success: true, durationMs: 10, details: 'Typed "query"' }),
    },
    observeContactOutcome: async () => ({
      settleNote: '',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', { action: 'text', text: 'query', submit: true, autoFocus: false });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(text, /Auto-Submit: Dispatched ENTER \(keyevent 66\)/);
  assert.ok(executedShells.includes('input keyevent 66'), 'Must dispatch keyevent 66 when submit: true is specified');
});

test('handleTouchTool devgen_lite_input_keyboard infers action text and does not force clearFirst when autoFocus is false', async () => {
  let typed = false;
  let cleared = false;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      executeShell: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: `<hierarchy><node package="${pkg}" text="Search" class="android.widget.EditText" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
      treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tapCoordinates: async () => ({ success: true, durationMs: 10, details: 'Tapped' }),
      clearFocusedInput: async () => { cleared = true; return { success: true, durationMs: 10, details: 'Cleared' }; },
      inputText: async () => { typed = true; return { success: true, durationMs: 10, details: 'Typed' }; },
    },
    observeContactOutcome: async () => ({
      settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', { targetLabel: 'Search', text: 'cat', autoFocus: false });
  assert.ok(res);
  assert.equal(typed, true, 'Must infer action text and call inputText when text is provided');
  assert.equal(cleared, false, 'Must not force clearFirst when autoFocus is false');

  for (const keyboardAction of ['text', 'key', 'dismiss_keyboard'] as const) {
    await assert.rejects(
      () => handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: keyboardAction }),
      /belongs to devgen_lite_input_keyboard/
    );
  }
});

test('post-action observation verdicts use the documented vocabulary', () => {
  const postContext: ScreenContext = {
    xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main',
    consistent: true, settled: true,
  };
  const base: ContactObservation = {
    postContext, settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
  };

  assert.equal(describePostObservation(base, pkg), 'READ (hierarchy only; not intended outcome verification)');
  assert.equal(describePostObservation({ ...base, postContext: undefined }), 'UNAVAILABLE');
  assert.equal(describePostObservation({ ...base, postContext: { ...postContext, settled: false } }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation({ ...base, postContext: { ...postContext, consistent: false } }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation({ ...base, postReadProblem: 'tree and window disagreed' }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation(base, 'com.other.app'), 'UNCONFIRMED');
  assert.doesNotMatch(describePostObservation(base, pkg), /MUTATED/);
});

test('settle notes name the observation that ended the watch', () => {
  const context: ScreenContext = {
    xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main',
    consistent: true, settled: true, settleLatencyMs: 571, transitionOccurred: true,
    settleEvidence: 'SINGLE_CHANGE_AFTER_400MS',
  };

  assert.match(describeContactSettle(context),
    /Layout Mutated \(Settled in 571ms, single change after 400ms, stability not proven\)/);
  assert.match(describeContactSettle({ ...context, settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' }),
    /Layout Mutated \(Settled in 571ms, two dumps agreed\)/);
  assert.match(describeContactSettle({ ...context, transitionOccurred: false, settleEvidence: 'BASELINE_MATCHED_IMMEDIATELY' }),
    /No Layout Change Detected \(Settled in 571ms, baseline matched on first observation\)/);
  assert.match(describeContactSettle({ ...context, settled: false, settleEvidence: 'BUDGET_EXHAUSTED' }),
    /Screen still settling \(571ms elapsed, budget exhausted\)/);
  assert.doesNotMatch(describeContactSettle({ ...context, settleEvidence: undefined }),
    /budget exhausted|two dumps agreed|stability not proven/,
    'A note without settle evidence keeps its original wording');
});

test('settle payload fields expose the verdict without prose parsing', () => {
  assert.deepEqual(settlePayloadFields({ settleNote: 'note', settleEvidence: 'BUDGET_EXHAUSTED' }),
    { settleNote: 'note', settleEvidence: 'BUDGET_EXHAUSTED' });
  assert.deepEqual(settlePayloadFields({ settleNote: '' }),
    { settleNote: undefined, settleEvidence: undefined },
    'A contact without settle evidence reports neither field');
});

test('formatInspectionEvidence appends [disabled], [checked], [selected] tags only for non-default clickables', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Normal" clickable="true" enabled="true" checked="false" selected="false" bounds="[10,10][200,80]"/>
      <node package="${pkg}" class="android.widget.Button" text="Submit" clickable="true" enabled="false" bounds="[10,90][200,160]"/>
      <node package="${pkg}" class="android.widget.CheckBox" text="Agree" clickable="true" enabled="true" checked="true" bounds="[10,170][200,240]"/>
      <node package="${pkg}" class="android.widget.TextView" text="Tab 1" clickable="true" enabled="true" selected="true" bounds="[10,250][200,320]"/>
    </node>
  </hierarchy>`;
  const inspection = UiNodeFinder.getCompactInspection(xml, pkg);
  const context: ScreenContext = {
    xml, treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    dumpSource: 'devgen_inspect',
  };
  const evidence = createInspectionEvidence('state-dev', context, pkg, {
    hierarchyDerived: { status: 'AVAILABLE', data: { inspection }, reason: null },
    contactHistory: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    sourceTextMatches: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    keyboard: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    icons: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
    layoutShift: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
  }, []);
  const text = formatInspectionEvidence(evidence);
  const lines = text.split('\n');
  const normalLine = lines.find((l) => l.includes('"Normal"')) ?? '';
  const disabledLine = lines.find((l) => l.includes('"Submit"')) ?? '';
  const checkedLine = lines.find((l) => l.includes('"Agree"')) ?? '';
  const selectedLine = lines.find((l) => l.includes('"Tab 1"')) ?? '';
  assert.doesNotMatch(normalLine, /\[(disabled|checked|selected)\]/);
  assert.match(disabledLine, /\[disabled\]/);
  assert.match(checkedLine, /\[checked\]/);
  assert.match(selectedLine, /\[selected\]/);
  assert.doesNotMatch(text, /Hierarchy fallback:/);
});

test('dumpUiHierarchy reports dumpSource and fallbackReason on uiautomator fallback and omits notice for devgen_inspect', async () => {
  const validXml = `<hierarchy rotation="0"><node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]"/></hierarchy>`;
  const origDump = InspectHelper.dumpHierarchy;
  try {
    // 1. Primary DevGenInspect succeeds
    InspectHelper.dumpHierarchy = async () => validXml;
    const b1 = new AdbBridge();
    let snap1: import('../types/device.js').HierarchySnapshot | undefined;
    await b1.dumpUiHierarchy('dev-primary', { forceFresh: true, onSnapshot: (s) => { snap1 = s; } });
    assert.equal(snap1?.dumpSource, 'devgen_inspect');
    assert.equal(snap1?.fallbackReason, undefined);

    // 2. Primary returns undefined -> falls back to uiautomator_compressed
    InspectHelper.dumpHierarchy = async () => undefined;
    const b2 = new AdbBridge();
    b2.executeShell = async (_serial: string, cmd: string) => {
      if (cmd.startsWith('uiautomator dump --compressed')) return validXml;
      return '';
    };
    let snap2: import('../types/device.js').HierarchySnapshot | undefined;
    await b2.dumpUiHierarchy('dev-fallback', { forceFresh: true, onSnapshot: (s) => { snap2 = s; } });
    assert.equal(snap2?.dumpSource, 'uiautomator_compressed');
    assert.match(snap2?.fallbackReason ?? '', /DevGenInspect/);

    const fallbackEvidence = createInspectionEvidence('dev-fallback', {
      xml: validXml, treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
      dumpSource: snap2?.dumpSource, fallbackReason: snap2?.fallbackReason,
    }, pkg, {
      hierarchyDerived: { status: 'UNAVAILABLE', data: null, reason: 'none' },
      contactHistory: { status: 'UNAVAILABLE', data: null, reason: 'none' },
      sourceTextMatches: { status: 'UNAVAILABLE', data: null, reason: 'none' },
      keyboard: { status: 'UNAVAILABLE', data: null, reason: 'none' },
      icons: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
      layoutShift: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
    }, []);
    assert.equal(fallbackEvidence.hierarchy.dumpSource, 'uiautomator_compressed');
    assert.match(fallbackEvidence.hierarchy.fallbackReason ?? '', /DevGenInspect/);
    assert.match(formatInspectionEvidence(fallbackEvidence), /Hierarchy fallback: uiautomator_compressed \(DevGenInspect/);
  } finally {
    InspectHelper.dumpHierarchy = origDump;
  }
});

test('scrollAreas, getDiagnosticHint, computeTreeComplexity, and computeHierarchyDelta scope to packageName', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Hello" bounds="[10,10][200,80]"/>
    </node>
    <node package="com.other.overlay" class="android.widget.ScrollView" scrollable="true" bounds="[0,100][1080,900]">
      <node package="com.other.overlay" class="android.widget.Button" text="Overlay Btn" clickable="true" bounds="[10,120][200,200]"/>
    </node>
  </hierarchy>`;
  const afterXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Hello" bounds="[10,10][200,80]"/>
    </node>
    <node package="com.other.overlay" class="android.widget.ScrollView" scrollable="true" bounds="[0,100][1080,900]">
      <node package="com.other.overlay" class="android.widget.Button" text="Overlay Btn 2" clickable="true" bounds="[10,120][200,200]"/>
    </node>
  </hierarchy>`;

  const scoped = UiNodeFinder.getCompactInspection(xml, pkg);
  assert.equal(scoped.scrollAreas.length, 0);
  assert.equal(UiNodeFinder.getCompactInspection(xml).scrollAreas.length, 1);

  assert.equal(UiNodeFinder.getDiagnosticHint(xml, undefined, pkg), '');
  assert.match(UiNodeFinder.getDiagnosticHint(xml), /scrollable container/);

  const scopedComplexity = UiNodeFinder.computeTreeComplexity(xml, pkg);
  const unscopedComplexity = UiNodeFinder.computeTreeComplexity(xml);
  assert.equal(scopedComplexity.totalNodes, 2);
  assert.ok(unscopedComplexity.totalNodes > scopedComplexity.totalNodes);

  assert.equal(UiNodeFinder.computeHierarchyDelta(xml, afterXml, pkg).hasChanged, false);
  assert.equal(UiNodeFinder.computeHierarchyDelta(xml, afterXml).hasChanged, true);
});

test('getKeyboardState marks probe failure explicitly instead of claiming verified closed', async () => {
  const b = new AdbBridge();
  b.getResolution = async () => ({ width: 1080, height: 2400 });
  b.executeShell = async () => { throw new Error('adb disconnected'); };

  const softResult = await b.getKeyboardState('kb-fail');
  assert.equal(softResult.probeSucceeded, false);
  assert.equal(softResult.keyboardVisible, undefined);
  assert.equal(softResult.occludedY, null);
  assert.match(softResult.probeError ?? '', /adb disconnected/);

  await assert.rejects(
    () => b.getKeyboardState('kb-fail', undefined, true),
    /adb disconnected/
  );
});

test('UiNodeFinder hardens attribute anchoring, single-quoted bounds, exact targetText/targetDesc, and findElement tie errors', () => {
  const xml = `<hierarchy rotation='0'>
    <node package='${pkg}' class='android.widget.FrameLayout' bounds='[0,0][1080,2400]'>
      <node package='${pkg}' class='android.widget.Button' text='Save' foo-text='FAKE' content-desc='Save Action' clickable='true' bounds='[10,10][200,80]'/>
      <node package='${pkg}' class='android.widget.Button' text='Save Draft' content-desc='Save Action Draft' clickable='true' bounds='[10,90][200,160]'/>
      <node package='${pkg}' class='android.widget.TextView' foo-text='ONLY_PREFIX' bounds='[10,170][200,220]'/>
    </node>
  </hierarchy>`;

  assert.deepEqual(UiNodeFinder.parseDisplayDimensions(xml), { width: 1080, height: 2400 });
  assert.equal(UiNodeFinder.computeTreeComplexity(xml, pkg).totalNodes, 4);

  const nodes = UiNodeFinder.parseNodes(xml, pkg);
  assert.equal(nodes[1].text, 'Save');
  assert.equal(nodes[3].text, '');

  // resolveTapTarget prefers exact targetText and targetDesc over substring matches
  const exactByText = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg, text: 'Save' });
  assert.equal(exactByText?.text, 'Save');
  const exactByDesc = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg, desc: 'Save Action' });
  assert.equal(exactByDesc?.desc, 'Save Action');

  // findElement throws on tied top score instead of silently choosing the first node
  const tiedXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Retry" clickable="true" bounds="[10,10][200,80]"/>
      <node package="${pkg}" class="android.widget.Button" text="Retry" clickable="true" bounds="[10,90][200,160]"/>
    </node>
  </hierarchy>`;
  assert.throws(
    () => UiNodeFinder.findElement(tiedXml, { text: 'Retry' }, pkg),
    /Ambiguous element selector: 2 live elements tie at top score/
  );
});

test('devgen_lite_inspect_screen does not push duplicate count-only headers into reportSections', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Go" clickable="true" bounds="[10,10][200,80]"/>
    </node>
  </hierarchy>`;
  const ctx = {
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
    bridge: {
      resolveActiveSerial: async () => 'dedup-sections-dev',
      getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardVisible: false, keyboardHeight: 0, occludedY: 2400, probeSucceeded: true }),
      readScreenContext: async () => ({
        xml, treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true, dumpSource: 'devgen_inspect',
      }),
    },
  } as unknown as ServerContext;
  const result = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  const sections = (result?.structuredContent as { reportSections: string[] }).reportSections;
  assert.ok(!sections.some((s) => s.startsWith('📱 Active App:')));
  assert.ok(!sections.some((s) => s.startsWith('🔘 Clickable Elements')));
  assert.ok(!sections.some((s) => s.startsWith('📝 Editable Inputs')));
  assert.ok(!sections.some((s) => s.startsWith('📄 Visible Text')));
});

test('visible-to-user parses tri-state, emits [hidden] only when false, deprioritizes hidden matches, and allows omitted rotation', () => {
  const xml = `<hierarchy>
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Vis" clickable="true" visible-to-user="true" bounds="[10,10][200,80]"/>
      <node package="${pkg}" class="android.widget.Button" text="Unk" clickable="true" bounds="[10,90][200,160]"/>
      <node package="${pkg}" class="android.widget.Button" text="Hid" clickable="true" visible-to-user="false" bounds="[10,170][200,240]"/>
      <node package="${pkg}" class="android.widget.Button" text="Dup" clickable="true" visible-to-user="false" bounds="[10,250][200,320]"/>
      <node package="${pkg}" class="android.widget.Button" text="Dup" clickable="true" visible-to-user="true" bounds="[10,330][200,400]"/>
    </node>
  </hierarchy>`;

  // 1. Omitted rotation attribute still passes structural XML completeness validation
  assert.equal(extractCompleteHierarchyXml(xml), xml);

  // 2. Tri-state parsing
  const nodes = UiNodeFinder.parseNodes(xml, pkg);
  assert.equal(nodes.find((n) => n.text === 'Vis')?.visibleToUser, true);
  assert.equal(nodes.find((n) => n.text === 'Unk')?.visibleToUser, undefined);
  assert.equal(nodes.find((n) => n.text === 'Hid')?.visibleToUser, false);

  // 3. Exception-only [hidden] tag in text output
  const inspection = UiNodeFinder.getCompactInspection(xml, pkg);
  const evidence = createInspectionEvidence('vis-dev', {
    xml, treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    dumpSource: 'devgen_inspect',
  }, pkg, {
    hierarchyDerived: { status: 'AVAILABLE', data: { inspection }, reason: null },
    contactHistory: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    sourceTextMatches: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    keyboard: { status: 'UNAVAILABLE', data: null, reason: 'none' },
    icons: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
    layoutShift: { status: 'NOT_REQUESTED', data: null, reason: 'none' },
  }, []);
  const textLines = formatInspectionEvidence(evidence).split('\n');
  assert.doesNotMatch(textLines.find((l) => l.includes('"Vis"')) ?? '', /\[hidden\]/);
  assert.doesNotMatch(textLines.find((l) => l.includes('"Unk"')) ?? '', /\[hidden\]/);
  assert.match(textLines.find((l) => l.includes('"Hid"')) ?? '', /\[hidden\]/);

  // 4. resolveTapTarget & findElement prefer visible node over hidden duplicate, yet keep lone hidden node
  const tapDup = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg }, 'Dup');
  assert.equal(tapDup?.visibleToUser, true);
  assert.equal(tapDup?.center.y, 365);

  const findDup = UiNodeFinder.findElement(xml, { text: 'Dup' }, pkg);
  assert.equal(findDup?.visibleToUser, true);
  assert.equal(findDup?.center.y, 365);

  const loneHiddenTap = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg }, 'Hid');
  assert.equal(loneHiddenTap?.visibleToUser, false);
  const loneHiddenFind = UiNodeFinder.findElement(xml, { text: 'Hid' }, pkg);
  assert.equal(loneHiddenFind?.visibleToUser, false);
});

test('key action rejects invalid keyCode values and invalidates settled freshness on valid key', async () => {
  const executed: string[] = [];
  const invalidated: string[] = [];
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'key-dev',
      executeShell: async (_serial: string, cmd: string) => { executed.push(cmd); return ''; },
    },
    invalidateSettledFreshness: (serial: string) => { invalidated.push(serial); },
  } as unknown as ServerContext;

  for (const bad of [-1, 4.5, 1e21]) {
    await assert.rejects(
      () => handleTouchTool(ctx, 'devgen_lite_input_keyboard', { action: 'key', keyCode: bad }),
      /non-negative safe integer/
    );
  }
  assert.deepEqual(executed, []);
  assert.deepEqual(invalidated, []);

  const res = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', { action: 'key', keyCode: 4 });
  assert.equal((res?.structuredContent as { keyCode: number }).keyCode, 4);
  assert.deepEqual(executed, ['input keyevent 4']);
  assert.deepEqual(invalidated, ['key-dev']);
});

test('swipeCurve falls back only on pre-DOWN unsupported output and sends CANCEL/UP on post-DOWN error', async () => {
  // 1. Unsupported motionevent -> safe fallback to input swipe with disclosure
  const fallbackCmds: string[] = [];
  const fallbackBridge = {
    resolveActiveSerial: async () => 'curve-fb',
    getResolution: async () => ({ width: 1000, height: 1200 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, cmd: string) => {
      fallbackCmds.push(cmd);
      if (cmd.includes('input motionevent DOWN')) return 'Unknown command: motionevent';
      return '';
    },
  } as unknown as AdbBridge;
  const fbRes = await new TouchEngine(fallbackBridge).swipeCurve(100, 900, 200, 300);
  assert.match(fbRes.details, /\[Fallback: input swipe\]/);
  assert.ok(fallbackCmds.some((c) => c.startsWith('input swipe ')));

  // 2. Post-DOWN error -> sends CANCEL (and does NOT emit input swipe), rethrows error
  const failCmds: string[] = [];
  const failBridge = {
    resolveActiveSerial: async () => 'curve-err',
    getResolution: async () => ({ width: 1000, height: 1200 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, cmd: string) => {
      failCmds.push(cmd);
      if (cmd.includes('input motionevent DOWN')) throw new Error('transport drop mid-move');
      return '';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(failBridge).swipeCurve(100, 900, 200, 300),
    /transport drop mid-move.*CANCEL sent/
  );
  assert.ok(failCmds.some((c) => c.startsWith('input motionevent CANCEL ')));
  assert.ok(!failCmds.some((c) => c.startsWith('input swipe ')));

  // 3. CANCEL fails -> falls back to UP, still throws root error without input swipe
  const upCmds: string[] = [];
  const upBridge = {
    resolveActiveSerial: async () => 'curve-up',
    getResolution: async () => ({ width: 1000, height: 1200 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, cmd: string) => {
      upCmds.push(cmd);
      if (cmd.includes('input motionevent DOWN')) throw new Error('mid-gesture fail');
      if (cmd.startsWith('input motionevent CANCEL ')) throw new Error('cancel unsupported');
      return '';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(upBridge).swipeCurve(100, 900, 200, 300),
    /mid-gesture fail.*UP sent/
  );
  assert.ok(upCmds.some((c) => c.startsWith('input motionevent UP ')));
  assert.ok(!upCmds.some((c) => c.startsWith('input swipe ')));
});

test('tap warns [disabled] / [hidden] only on flagged resolved targets without blocking dispatch', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Normal" clickable="true" enabled="true" visible-to-user="true" bounds="[10,10][200,80]"/>
      <node package="${pkg}" class="android.widget.Button" text="Ghost" clickable="true" enabled="false" visible-to-user="false" bounds="[10,90][200,160]"/>
    </node>
  </hierarchy>`;
  const makeCtx = () => ({
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml, treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => {},
    checkInteractionHealth: async () => '',
    bridge: { resolveActiveSerial: async () => 'warn-dev' },
    touchEngine: {
      tap: async (x: number, y: number) => ({ success: true, action: 'tap', durationMs: 50, target: { x, y }, details: 'ok' }),
    },
  }) as unknown as ServerContext;

  const normalRes = await handleTouchTool(makeCtx(), 'devgen_lite_dispatch_gesture', { action: 'tap', targetLabel: 'Normal', settle: false });
  assert.equal((normalRes?.structuredContent as Record<string, unknown>).targetStateWarnings, undefined);
  assert.doesNotMatch((normalRes?.content[0] as { text: string }).text, /\[disabled\]|\[hidden\]/);

  const ghostRes = await handleTouchTool(makeCtx(), 'devgen_lite_dispatch_gesture', { action: 'tap', targetLabel: 'Ghost', settle: false });
  assert.deepEqual((ghostRes?.structuredContent as { targetStateWarnings: string[] }).targetStateWarnings, ['disabled', 'hidden']);
  assert.match((ghostRes?.content[0] as { text: string }).text, /\[disabled\]\[hidden\]/);
});

test('flick and swipe honor settle: false without fabricating revealsContent', async () => {
  let observeCalls = 0;
  const ctx = {
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => undefined,
    invalidateSettledFreshness: () => {},
    checkInteractionHealth: async () => '',
    observeContactOutcome: async () => { observeCalls++; return { settleNote: '', driftAlert: '', postReadProblem: '', anomaly: null }; },
    bridge: { resolveActiveSerial: async () => 'nosettle-dev' },
    touchEngine: {
      flick: async () => ({ success: true, action: 'flick', durationMs: 80, target: { from: { x: 500, y: 1000 }, to: { x: 500, y: 400 } }, details: 'ok' }),
      swipe: async () => ({ success: true, action: 'swipe', durationMs: 120, target: { from: { x: 500, y: 1000 }, to: { x: 500, y: 400 } }, details: 'ok' }),
    },
  } as unknown as ServerContext;

  const flickRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'scroll_up', settle: false });
  assert.equal(observeCalls, 0);
  assert.equal((flickRes?.structuredContent as Record<string, unknown>).revealsContent, undefined);
  assert.match((flickRes?.content[0] as { text: string }).text, /settle skipped/);

  const swipeRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'swipe', x1: 100, y1: 800, x2: 100, y2: 200, settle: false });
  assert.equal(observeCalls, 0);
  assert.equal((swipeRes?.structuredContent as { action: string }).action, 'swipe');
});

test('press_and_hold/tap report clamped durations, PinchHelper passes bounded timeoutMs, and emoji count uses code points', async () => {
  const ctx = {
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => undefined,
    invalidateSettledFreshness: () => {},
    checkInteractionHealth: async () => '',
    bridge: { resolveActiveSerial: async () => 'clamp-dev' },
    touchEngine: {
      pressAndHold: async () => ({ success: true, action: 'press', durationMs: 50, target: { x: 50, y: 50 }, details: 'ok' }),
      inputText: async () => ({
        success: true, action: 'type', pasteVerification: 'FAST_PATH_NOT_VERIFIED',
        durationMs: 40, target: { length: 3, method: 'clipboard' }, details: 'ok',
      }),
    },
    motionTracker: {
      tapWithFeedback: async () => ({
        coordinate: { x: 50, y: 50 }, diffPercent: 0, feedbackDetected: false, latencyMs: 30, postBase64: 'AA==',
      }),
    },
    observeContactOutcome: async () => ({ settleNote: '', driftAlert: '', postReadProblem: '', anomaly: null }),
  } as unknown as ServerContext;

  const holdLow = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'press_and_hold', x: 50, y: 50, durationMs: 50 });
  assert.equal((holdLow?.structuredContent as { holdDurationMs: number }).holdDurationMs, 350);
  const holdHigh = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'press_and_hold', x: 50, y: 50, durationMs: 99999 });
  assert.equal((holdHigh?.structuredContent as { holdDurationMs: number }).holdDurationMs, 5000);

  const tapLow = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 50, y: 50, durationMs: 5, inspectFeedback: true });
  assert.equal((tapLow?.structuredContent as { dwellMs: number }).dwellMs, 30);
  const tapHigh = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 50, y: 50, durationMs: 999, inspectFeedback: true });
  assert.equal((tapHigh?.structuredContent as { dwellMs: number }).dwellMs, 300);

  const emojiRes = await handleTouchTool(ctx, 'devgen_lite_input_keyboard', { action: 'text', text: '😀a', settle: false, verifyDelivery: false });
  assert.equal((emojiRes?.structuredContent as { characterCount: number }).characterCount, 2);
  assert.match((emojiRes?.content[0] as { text: string }).text, /2 chars/);

  // PinchHelper passes explicit bounded timeoutMs derived from durationMs
  const seenTimeouts: Array<number | undefined> = [];
  const pinchBridge = {
    getSdkVersion: async () => 33, // route cleanly to legacyEmbedded in mock
    executeShell: async (_serial: string, cmd: string, timeoutMs?: number) => {
      if (cmd.includes('DevGenPinch')) {
        seenTimeouts.push(timeoutMs);
        return 'DEVGEN_PINCH_OK';
      }
      if (cmd.includes('sha256sum')) return 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a  /data/local/tmp/devgen-lite-pinch.dex';
      return '4268';
    },
  } as unknown as AdbBridge;
  try {
    await PinchHelper.pinch(pinchBridge, 'pinch-to', { x: 100, y: 100 }, { x: 200, y: 200 }, { x: 400, y: 400 }, { x: 300, y: 300 }, 350);
    await PinchHelper.pinch(pinchBridge, 'pinch-to', { x: 100, y: 100 }, { x: 200, y: 200 }, { x: 400, y: 400 }, { x: 300, y: 300 }, 12000);
    await PinchHelper.pinch(pinchBridge, 'pinch-to', { x: 100, y: 100 }, { x: 200, y: 200 }, { x: 400, y: 400 }, { x: 300, y: 300 }, 120000);
    assert.deepEqual(seenTimeouts, [5350, 17000, 70000]);
  } finally {
    PinchHelper.clearDeploymentCache('pinch-to');
  }
});

test('AdbBridge and TouchEngine invalidate cached resolution when observed hierarchy rotation changes', async () => {
  const origDump = InspectHelper.dumpHierarchy;
  let activeXml = `<hierarchy rotation="0"><node package="${pkg}" bounds="[0,0][1080,2400]"/></hierarchy>`;
  let resCalls = 0;
  try {
    InspectHelper.dumpHierarchy = async () => activeXml;
    const bridge = new AdbBridge();
    bridge.executeShell = async (_serial: string, cmd: string) => {
      if (cmd.includes('cur=')) {
        resCalls++;
        return activeXml.includes('rotation="1"') ? 'cur=2400x1080' : 'cur=1080x2400';
      }
      return '';
    };
    const engine = new TouchEngine(bridge);

    await bridge.dumpUiHierarchy('rot-dev', { forceFresh: true });
    assert.deepEqual(await engine.getResolution(false, 'rot-dev'), { width: 1080, height: 2400 });
    assert.equal(resCalls, 1);

    // Same rotation keeps cache warm
    await bridge.dumpUiHierarchy('rot-dev', { forceFresh: true });
    assert.deepEqual(await engine.getResolution(false, 'rot-dev'), { width: 1080, height: 2400 });
    assert.equal(resCalls, 1);

    // Rotation changes -> zero-overhead invalidation refreshes resolution immediately
    activeXml = `<hierarchy rotation="1"><node package="${pkg}" bounds="[0,0][2400,1080]"/></hierarchy>`;
    await bridge.dumpUiHierarchy('rot-dev', { forceFresh: true });
    assert.deepEqual(await engine.getResolution(false, 'rot-dev'), { width: 2400, height: 1080 });
    assert.equal(resCalls, 2);
  } finally {
    InspectHelper.dumpHierarchy = origDump;
  }
});

test('UiNodeFinder supports multi-root split-pane and split-screen hierarchies without clipping sibling roots', () => {
  const settingsPkg = 'com.android.settings';
  const splitPaneXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="1">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${settingsPkg}" clickable="false" enabled="true" bounds="[0,0][842,1800]">
    <node index="0" text="Search settings" resource-id="${settingsPkg}:id/search_input" class="android.widget.EditText" package="${settingsPkg}" clickable="true" enabled="true" bounds="[40,180][800,280]" />
    <node index="1" text="Display &amp; brightness" resource-id="" class="android.widget.LinearLayout" package="${settingsPkg}" clickable="true" enabled="true" bounds="[40,940][800,1080]">
      <node index="0" text="Display &amp; brightness" resource-id="" class="android.widget.TextView" package="${settingsPkg}" clickable="false" enabled="true" bounds="[120,970][700,1050]" />
    </node>
    <node index="2" text="Settings" resource-id="" class="android.widget.TextView" package="${settingsPkg}" clickable="false" enabled="true" bounds="[200,80][600,150]" />
  </node>
  <node index="1" text="" resource-id="" class="android.widget.FrameLayout" package="${settingsPkg}" clickable="false" enabled="true" bounds="[842,0][2880,1800]">
    <node index="0" text="Device name" resource-id="${settingsPkg}:id/device_name_card_view" class="android.widget.LinearLayout" package="${settingsPkg}" clickable="true" enabled="true" bounds="[973,1021][2749,1175]" />
    <node index="1" text="Xiaomi Pad 6" resource-id="" class="android.widget.TextView" package="${settingsPkg}" clickable="false" enabled="true" bounds="[2400,1050][2700,1150]" />
  </node>
</hierarchy>`;

  const extracted = extractCompleteHierarchyXml(splitPaneXml);
  assert.ok(extracted, 'extractCompleteHierarchyXml must accept multi-root <hierarchy>');
  assert.deepEqual(UiNodeFinder.parseDisplayDimensions(extracted), { width: 2880, height: 1800 });
  assert.deepEqual(UiNodeFinder.parseDisplayDimensions(extracted, settingsPkg), { width: 2880, height: 1800 });

  for (const compact of [
    UiNodeFinder.getCompactInspection(extracted),
    UiNodeFinder.getCompactInspection(extracted, settingsPkg),
  ]) {
    assert.ok(compact.inputs.some((i) => i.resourceIdSuffix === 'search_input' && i.center.x < 842));
    assert.ok(compact.clickables.some((c) => c.label === 'Display & brightness' && c.center.x < 842));
    assert.ok(compact.clickables.some((c) => c.label === 'Device name' && c.center.x >= 842));
    assert.ok(compact.texts.includes('Settings'));
    assert.ok(compact.texts.includes('Xiaomi Pad 6'));
  }

  const leftMatch = UiNodeFinder.resolveTapTarget(extracted, { packageName: settingsPkg }, 'Display & brightness');
  assert.ok(leftMatch && leftMatch.center.x < 842);
  const rightMatch = UiNodeFinder.resolveTapTarget(extracted, { packageName: settingsPkg }, 'Device name');
  assert.ok(rightMatch && rightMatch.center.x >= 842);

  const complexity = UiNodeFinder.computeTreeComplexity(extracted, settingsPkg);
  assert.equal(complexity.totalNodes, 8);
  assert.equal(complexity.maxDepth, 3);
  assert.equal(complexity.interactiveCount, 3);
  assert.equal(complexity.inputCount, 1);
  assert.equal(complexity.textCount, 5);

  // Two different apps in side-by-side split-screen
  const splitScreenXml = `<hierarchy rotation="1">
    <node index="0" class="android.widget.FrameLayout" package="com.app.left" bounds="[0,0][1440,1800]">
      <node index="0" text="Left Action" class="android.widget.Button" package="com.app.left" clickable="true" bounds="[100,200][500,320]" />
    </node>
    <node index="1" class="android.widget.FrameLayout" package="com.app.right" bounds="[1440,0][2880,1800]">
      <node index="0" text="Right Action" class="android.widget.Button" package="com.app.right" clickable="true" bounds="[1600,200][2000,320]" />
    </node>
  </hierarchy>`;

  assert.deepEqual(UiNodeFinder.parseDisplayDimensions(splitScreenXml), { width: 2880, height: 1800 });
  const bothApps = UiNodeFinder.getCompactInspection(splitScreenXml);
  assert.deepEqual(bothApps.clickables.map((c) => c.label), ['Left Action', 'Right Action']);

  const rightOnly = UiNodeFinder.getCompactInspection(splitScreenXml, 'com.app.right');
  assert.deepEqual(rightOnly.clickables.map((c) => c.label), ['Right Action']);
  const rightTap = UiNodeFinder.resolveTapTarget(splitScreenXml, { packageName: 'com.app.right' }, 'Right Action');
  assert.ok(rightTap && rightTap.center.x === 1800);
});

test('wait_for_change guards empty baseline, rejects explicit maxWaitMs:null, and surfaces inputs/caveats/fallbacks', async () => {
  const invalidated: string[] = [];
  const baseXml = `<hierarchy><node package="${pkg}" text="Old" class="android.widget.Button" clickable="true" bounds="[0,0][200,100]"/></hierarchy>`;
  const nextXml = `<hierarchy>
    <node package="${pkg}" text="Old" class="android.widget.Button" clickable="true" bounds="[0,0][200,100]"/>
    <node package="${pkg}" resource-id="${pkg}:id/search_box" class="android.widget.EditText" clickable="true" bounds="[0,120][400,200]"/>
  </hierarchy>`;

  // 1. Explicit maxWaitMs: null must throw instead of falling through to timeoutMs
  await assert.rejects(
    () => handleVisionTool({
      bridge: { resolveActiveSerial: async () => 's1' },
      invalidateSettledFreshness: (s: string) => invalidated.push(s),
    } as unknown as ServerContext, 'devgen_lite_wait_for_change', { maxWaitMs: null, timeoutMs: 500 }),
    /maxWaitMs/
  );

  // 2. Empty baseline dump returns honest error without polling
  let waitCalled = false;
  const emptyRes = await handleVisionTool({
    bridge: {
      resolveActiveSerial: async () => 'empty-dev',
      dumpUiHierarchy: async () => '',
      waitForScreenSettled: async () => { waitCalled = true; throw new Error('must not poll'); },
    },
    invalidateSettledFreshness: (s: string) => invalidated.push(s),
  } as unknown as ServerContext, 'devgen_lite_wait_for_change', { maxWaitMs: 300 });
  assert.equal(waitCalled, false);
  assert.equal(emptyRes?.isError, true);
  assert.equal((emptyRes?.structuredContent as { reason?: string }).reason, 'EMPTY_BASELINE_DUMP');
  assert.ok(invalidated.includes('empty-dev'));

  // 3. Added inputs, SINGLE_CHANGE_AFTER_400MS caveat, fallbackReason, and clamped maxWaitMs
  const transitionRes = await handleVisionTool({
    bridge: {
      resolveActiveSerial: async () => 'input-dev',
      dumpUiHierarchy: async (_s: string, opts?: { onSnapshot?: (snap: { serial: string; xml: string; timestamp: number; dumpSource?: 'devgen_inspect' }) => void }) => {
        opts?.onSnapshot?.({ serial: 'input-dev', xml: baseXml, timestamp: Date.now(), dumpSource: 'devgen_inspect' });
        return baseXml;
      },
      waitForScreenSettled: async () => ({
        settled: true,
        transitionOccurred: true,
        settleLatencyMs: 420,
        settleEvidence: 'SINGLE_CHANGE_AFTER_400MS' as const,
        settledXml: nextXml,
        dumpSource: 'uiautomator_compressed' as const,
        fallbackReason: 'DevGenInspect returned no complete hierarchy XML.',
        failedPollCount: 0,
        validPostBaselineReads: 1,
      }),
    },
    invalidateSettledFreshness: (s: string) => invalidated.push(s),
  } as unknown as ServerContext, 'devgen_lite_wait_for_change', { maxWaitMs: 50 });
  const trText = transitionRes?.content.find((c) => c.type === 'text')?.text ?? '';
  assert.match(trText, /stability not proven/);
  assert.match(trText, /Added Inputs: "search_box"/);
  assert.match(trText, /Hierarchy fallback: uiautomator_compressed/);
  assert.match(trText, /clamped to 100ms/);
  const trPayload = transitionRes?.structuredContent as Record<string, unknown>;
  assert.deepEqual(trPayload.addedInputs, ['search_box']);
  assert.deepEqual(trPayload.removedInputs, []);
  assert.equal(trPayload.dumpSource, 'uiautomator_compressed');
  assert.equal(trPayload.fallbackReason, 'DevGenInspect returned no complete hierarchy XML.');
  assert.equal(trPayload.maxWaitMs, 100);
  assert.equal(trPayload.requestedMaxWaitMs, 50);
  assert.ok(invalidated.includes('input-dev'));

  // 4. Zero-diff transition emits factual explanation instead of blank diff
  const attrOnlyXml = `<hierarchy><node package="${pkg}" text="Old" class="android.widget.Button" clickable="true" bounds="[10,0][210,100]"/></hierarchy>`;
  const zeroDiffRes = await handleVisionTool({
    bridge: {
      resolveActiveSerial: async () => 'attr-dev',
      dumpUiHierarchy: async () => baseXml,
      waitForScreenSettled: async () => ({
        settled: true,
        transitionOccurred: true,
        settleLatencyMs: 200,
        settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
        settledXml: attrOnlyXml,
        failedPollCount: 0,
        validPostBaselineReads: 2,
      }),
    },
    invalidateSettledFreshness: (s: string) => invalidated.push(s),
  } as unknown as ServerContext, 'devgen_lite_wait_for_change', { maxWaitMs: 800 });
  assert.match(zeroDiffRes?.content.find((c) => c.type === 'text')?.text ?? '', /outside top-25 visible elements/);

  // 5. All mid-poll reads failed -> honest warning, never "Screen Static"
  const allFailRes = await handleVisionTool({
    bridge: {
      resolveActiveSerial: async () => 'fail-dev',
      dumpUiHierarchy: async () => baseXml,
      waitForScreenSettled: async () => ({
        settled: false,
        transitionOccurred: false,
        settleLatencyMs: 320,
        settleEvidence: 'BUDGET_EXHAUSTED' as const,
        settledXml: baseXml,
        failedPollCount: 2,
        validPostBaselineReads: 0,
      }),
    },
    invalidateSettledFreshness: (s: string) => invalidated.push(s),
  } as unknown as ServerContext, 'devgen_lite_wait_for_change', { maxWaitMs: 300 });
  const failText = allFailRes?.content.find((c) => c.type === 'text')?.text ?? '';
  assert.match(failText, /No valid post-baseline hierarchy reads \(2 failed poll\(s\)/);
  assert.doesNotMatch(failText, /Screen Static/);
});

test('AdbBridge.waitForScreenSettled avoids dumpSource-switch false positives, ignores empty polls, and propagates deadline/AbortSignal', async () => {
  const bridge = new AdbBridge();
  const inspectXml = `<hierarchy rotation="0"><node package="${pkg}" text="Save" class="android.widget.Button" clickable="true" visible-to-user="true" bounds="[0,0][200,100]"/></hierarchy>`;
  const uiaSameXml = `<hierarchy rotation="0"><node package="${pkg}" bounds="[0,0][200,100]" clickable="true" class="android.widget.Button" text="Save"/></hierarchy>`;
  const uiaChangedXml = `<hierarchy rotation="0"><node package="${pkg}" bounds="[0,0][200,100]" clickable="true" class="android.widget.Button" text="Saved!"/></hierarchy>`;

  // 1. Source switch with identical semantic elements -> NO false-positive transition
  bridge.dumpUiHierarchy = async (serial, opts) => {
    opts?.onSnapshot?.({
      serial,
      xml: uiaSameXml,
      timestamp: Date.now(),
      dumpSource: 'uiautomator_compressed',
      fallbackReason: 'DevGenInspect failed',
    });
    return uiaSameXml;
  };
  const sameSwitch = await bridge.waitForScreenSettled('sw-same', inspectXml, 500, undefined, undefined, {
    initialDumpSource: 'devgen_inspect',
  });
  assert.equal(sameSwitch.transitionOccurred, false);
  assert.equal(sameSwitch.settled, true);
  assert.equal(sameSwitch.dumpSource, 'uiautomator_compressed');
  assert.equal(sameSwitch.fallbackReason, 'DevGenInspect failed');

  // 2. Source switch with real semantic change -> detects transition & preserves source metadata
  let step = 0;
  bridge.dumpUiHierarchy = async (serial, opts) => {
    step++;
    const xml = step === 1 ? uiaChangedXml : uiaChangedXml;
    opts?.onSnapshot?.({
      serial,
      xml,
      timestamp: Date.now(),
      dumpSource: 'uiautomator',
      fallbackReason: 'DevGenInspect empty',
    });
    return xml;
  };
  const realSwitch = await bridge.waitForScreenSettled('sw-real', inspectXml, 800, undefined, undefined, {
    initialDumpSource: 'devgen_inspect',
  });
  assert.equal(realSwitch.transitionOccurred, true);
  assert.equal(realSwitch.dumpSource, 'uiautomator');
  assert.equal(realSwitch.fallbackReason, 'DevGenInspect empty');

  // 3. Empty mid-poll dumps do NOT trigger transition or clobber last valid XML
  bridge.dumpUiHierarchy = async () => '';
  const emptyPolls = await bridge.waitForScreenSettled('empty-poll', inspectXml, 180, undefined, undefined, {
    initialDumpSource: 'devgen_inspect',
  });
  assert.equal(emptyPolls.transitionOccurred, false);
  assert.equal(emptyPolls.settled, false);
  assert.equal(emptyPolls.settledXml, inspectXml);
  assert.ok((emptyPolls.failedPollCount ?? 0) >= 1);
  assert.equal(emptyPolls.validPostBaselineReads, 0);

  // 4. Deadline and AbortSignal propagate into dumpUiHierarchy
  let receivedDeadline: number | undefined;
  let receivedSignal: AbortSignal | undefined;
  const ac = new AbortController();
  bridge.dumpUiHierarchy = async (serial, opts) => {
    receivedDeadline = opts?.deadlineAt;
    receivedSignal = opts?.signal;
    opts?.onSnapshot?.({ serial, xml: inspectXml, timestamp: Date.now(), dumpSource: 'devgen_inspect' });
    return inspectXml;
  };
  await bridge.waitForScreenSettled('sig-dev', inspectXml, 600, undefined, undefined, {
    initialDumpSource: 'devgen_inspect',
    signal: ac.signal,
  });
  assert.ok(receivedDeadline !== undefined && receivedDeadline > Date.now() - 1000);
  assert.equal(receivedSignal, ac.signal);

  ac.abort();
  await assert.rejects(
    () => bridge.waitForScreenSettled('sig-dev', inspectXml, 600, undefined, undefined, { signal: ac.signal }),
    /aborted/i
  );
});

test('touch-handlers wires initialDumpSource, AbortSignal, pinch cache invalidation, x2/y2 routing, inspectFeedback dedup, and input_text dedup', async () => {
  // 1. dispatch_gesture(settle: true) passes initialDumpSource -> observeContactOutcome -> readScreenContext -> waitForScreenSettled
  const inspectXml = `<hierarchy rotation="0"><node package="${pkg}" text="Save" class="android.widget.Button" clickable="true" visible-to-user="true" bounds="[0,0][200,100]"/></hierarchy>`;
  const uiaSameXml = `<hierarchy rotation="0"><node package="${pkg}" bounds="[0,0][200,100]" clickable="true" class="android.widget.Button" text="Save"/></hierarchy>`;
  let seenInitialSource: string | undefined;
  let seenSignal: AbortSignal | undefined;
  const tapCtx = {
    bridge: {
      resolveActiveSerial: async () => 'tap-src',
      dumpUiHierarchy: async (serial: string, opts?: { onSnapshot?: (s: { serial: string; xml: string; timestamp: number; dumpSource: 'uiautomator_compressed' }) => void }) => {
        opts?.onSnapshot?.({ serial, xml: uiaSameXml, timestamp: Date.now(), dumpSource: 'uiautomator_compressed' });
        return uiaSameXml;
      },
      getFocusedApp: async () => ({ packageName: pkg, activityName: 'Main' }),
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => ({
      xml: inspectXml,
      treePackage: pkg,
      foregroundPackage: pkg,
      foregroundActivity: 'Main',
      consistent: true,
      dumpSource: 'devgen_inspect' as const,
    }),
    touchEngine: {
      tap: async () => ({ success: true, action: 'tap', durationMs: 65, target: { x: 100, y: 50 }, details: 'ok' }),
    },
    observeContactOutcome: async (_serial: string, opts?: { initialDumpSource?: string; signal?: AbortSignal }) => {
      seenInitialSource = opts?.initialDumpSource;
      seenSignal = opts?.signal;
      return {
        settleNote: '',
        postReadProblem: '',
        driftAlert: '',
        anomaly: null,
        postContext: {
          xml: uiaSameXml,
          treePackage: pkg,
          foregroundPackage: pkg,
          foregroundActivity: 'Main',
          consistent: true,
          settled: true,
          transitionOccurred: false,
        },
      };
    },
    checkInteractionHealth: async () => '',
  } as unknown as ServerContext;

  const ac = new AbortController();
  await handleTouchTool(tapCtx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 50 }, ac.signal);
  assert.equal(seenInitialSource, 'devgen_inspect');
  assert.equal(seenSignal, ac.signal);

  // Also verify end-to-end AdbBridge.readScreenContext forwards initialDumpSource into waitForScreenSettled
  const realBridge = new AdbBridge();
  realBridge.getFocusedApp = async () => ({ packageName: pkg, activityName: 'Main' });
  realBridge.dumpUiHierarchy = async (serial, opts) => {
    opts?.onSnapshot?.({ serial, xml: uiaSameXml, timestamp: Date.now(), dumpSource: 'uiautomator_compressed' });
    return uiaSameXml;
  };
  const settledCtx = await realBridge.readScreenContext('e2e-src', {
    settle: true,
    changedSince: inspectXml,
    initialDumpSource: 'devgen_inspect',
  });
  assert.equal(settledCtx.transitionOccurred, false, 'source switch with identical elements must not report transition');

  // 2. AbortSignal cancels autoFocus 300ms wait promptly
  const abortAc = new AbortController();
  const abortCtx = {
    ...tapCtx,
    touchEngine: {
      tap: async () => {
        abortAc.abort();
        return { success: true, action: 'tap', durationMs: 10, target: { x: 100, y: 50 }, details: 'ok' };
      },
      clearFocusedInput: async () => 'none',
      inputText: async () => { throw new Error('must not run after abort'); },
    },
  } as unknown as ServerContext;
  await assert.rejects(
    () => handleTouchTool(abortCtx, 'devgen_lite_input_keyboard', { action: 'text', targetLabel: 'Save', text: 'hi' }, abortAc.signal),
    /aborted/i
  );

  // 3. pinch invalidates settledFreshnessMap
  const pinchInvalidated: string[] = [];
  const pinchCtx = {
    bridge: { resolveActiveSerial: async () => 'pinch-cache' },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: (s: string) => pinchInvalidated.push(s),
    touchEngine: {
      pinch: async () => ({
        success: true,
        action: 'pinch',
        dispatchMode: 'dual_pointer_helper',
        durationMs: 350,
        finger1: { from: { x: 200, y: 200 }, to: { x: 100, y: 100 } },
        finger2: { from: { x: 400, y: 400 }, to: { x: 500, y: 500 } },
        details: 'ok',
      }),
    },
    checkInteractionHealth: async () => '',
  } as unknown as ServerContext;
  await handleTouchTool(pinchCtx, 'devgen_lite_dispatch_gesture', { action: 'pinch', direction: 'out' });
  assert.ok(pinchInvalidated.includes('pinch-cache'));

  // 4. Omitted action with endX/endY routes as swipe; scroll with endX/endY does not inject direction: 'down'
  let swipeCalls = 0;
  let flickCalls = 0;
  const routeCtx = {
    bridge: { resolveActiveSerial: async () => 'route-dev' },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => undefined,
    observeContactOutcome: async () => ({ settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      swipe: async () => {
        swipeCalls++;
        return { success: true, action: 'swipe', durationMs: 200, target: { from: { x: 100, y: 900 }, to: { x: 100, y: 300 } }, details: 'ok' };
      },
      flick: async () => {
        flickCalls++;
        return { success: true, action: 'flick', durationMs: 85, target: { from: { x: 500, y: 800 }, to: { x: 500, y: 200 } }, details: 'ok' };
      },
    },
  } as unknown as ServerContext;
  await handleTouchTool(routeCtx, 'devgen_lite_dispatch_gesture', { x: 100, y: 900, x2: 100, y2: 300, settle: false });
  await handleTouchTool(routeCtx, 'devgen_lite_dispatch_gesture', { action: 'scroll', x: 100, y: 900, x2: 100, y2: 300, settle: false });
  assert.equal(swipeCalls, 2);
  assert.equal(flickCalls, 0);

  // Cardinal scroll_up with ignored durationMs surfaces concise note
  const flickRes = await handleTouchTool(routeCtx, 'devgen_lite_dispatch_gesture', { action: 'scroll_up', durationMs: 600, settle: false });
  assert.match(flickRes?.content.find((c) => c.type === 'text')?.text ?? '', /ignores durationMs/);

  // 5. tap with inspectFeedback: true does NOT run duplicate checkInteractionHealth alongside observeContactOutcome
  let healthCalls = 0;
  let observeCalls = 0;
  const fbCtx = {
    ...tapCtx,
    motionTracker: {
      tapWithFeedback: async () => ({
        coordinate: { x: 100, y: 50 },
        diffPercent: 2.5,
        feedbackDetected: true,
        latencyMs: 120,
        postBase64: '',
      }),
    },
    checkInteractionHealth: async () => { healthCalls++; return ''; },
    observeContactOutcome: async () => {
      observeCalls++;
      return { settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null };
    },
  } as unknown as ServerContext;
  await handleTouchTool(fbCtx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 50, inspectFeedback: true });
  assert.equal(observeCalls, 1);
  assert.equal(healthCalls, 0);

  // 6. input_text renders result.details once in content[0].text while keeping structuredContent.details
  const inputDetail = 'Typed 5 chars in 42ms [Input observation: EXACT_MATCH]';
  const inputCtx = {
    bridge: { resolveActiveSerial: async () => 'txt-dedup' },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => undefined,
    observeContactOutcome: async () => ({ settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      inputText: async () => ({
        success: true,
        action: 'type',
        pasteVerification: 'VERIFIED_EXACT',
        durationMs: 42,
        target: { length: 5, method: 'typed' },
        details: inputDetail,
      }),
    },
  } as unknown as ServerContext;
  const txtRes = await handleTouchTool(inputCtx, 'devgen_lite_input_keyboard', { action: 'text', text: 'hello', settle: false });
  const txtOut = txtRes?.content.find((c) => c.type === 'text')?.text ?? '';
  assert.equal(txtOut.split('5 chars').length - 1, 1, 'char count must appear exactly once in content text');
  assert.doesNotMatch(txtOut, /• Details:/, 'legacy bracketed Details line must not appear in content text');
  assert.doesNotMatch(txtOut, /VERIFIED_EXACT|VERIFIED_NORMALIZED|FAST_PATH_NOT_VERIFIED/, 'conflicting observation labels must not appear in content text');
  assert.match(txtOut, /- 👁️ Observation: `EXACT_MATCH`/);
  assert.equal((txtRes?.structuredContent as { details?: string }).details, inputDetail);
});

test('TouchEngine rejects Error stdout on exit 0, clamps explicit durationMs: 0, and rejects NaN pinch angleDegrees', async () => {
  const seenCmds: string[] = [];
  const errBridge = {
    resolveActiveSerial: async () => 'err-out',
    getResolution: async () => ({ width: 1000, height: 1200 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, cmd: string) => {
      seenCmds.push(cmd);
      return 'Error: Invalid argument';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(errBridge).tap(100, 100),
    /Touch gesture failed: Error: Invalid argument/
  );

  // pressAndHold and swipe clamp explicit durationMs: 0 to min instead of jumping to default
  const clampCmds: string[] = [];
  const clampBridge = {
    resolveActiveSerial: async () => 'clamp-0',
    getResolution: async () => ({ width: 1000, height: 1200 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, cmd: string) => {
      clampCmds.push(cmd);
      return '';
    },
  } as unknown as AdbBridge;
  const engine = new TouchEngine(clampBridge, { defaultLongPressDurationMs: 600, defaultSwipeDurationMs: 400 });
  await engine.pressAndHold(200, 200, 0);
  await engine.swipe(100, 100, 100, 500, 0);
  assert.match(clampCmds[0], /input swipe .* 350$/, 'durationMs: 0 on pressAndHold must clamp to min 350ms');
  assert.doesNotMatch(clampCmds[1], / 400$/, 'durationMs: 0 on swipe must not fall back to defaultSwipeDurationMs');

  // angleDegrees: NaN must throw instead of emitting NaN coords
  assert.throws(
    () => calculatePinchCoordinates({ x: 500, y: 500 }, 'out', { angleDegrees: Number.NaN }, { width: 1000, height: 1000 }),
    /angleDegrees/
  );
});

test('TelemetryService pidof uses ; true, telemetry labels jank as process lifetime, CrashRadar enforces package boundaries, and LaunchSpeedometer handles AbortSignal & iterations: 0', async () => {
  // 1. pidof absent process emits "pidof returned no process id" (not "pidof failed") and passes "; true"
  const pidCmds: string[] = [];
  const pidBridge = {
    resolveActiveSerial: async () => 'pid-dev',
    getDeviceName: async () => 'Mock Tablet',
    executeShell: async (_serial: string, cmd: string) => {
      pidCmds.push(cmd);
      if (cmd.startsWith('pidof ')) return '';
      return '';
    },
  } as unknown as AdbBridge;
  const tel = await new TelemetryService(pidBridge).collectTelemetry('com.example.absent');
  assert.ok(tel);
  assert.ok(pidCmds.some((c) => c === 'pidof com.example.absent; true'));
  assert.ok(tel.warnings.some((w) => w.includes('pidof returned no process id')));
  assert.ok(!tel.warnings.some((w) => w.includes('pidof failed')));

  // 2. telemetry-handlers labels cumulative gfxinfo jank as process lifetime
  const telCtx = {
    bridge: { resolveActiveSerial: async () => 'tel-life' },
    resolveTargetPackage: (p: unknown) => (typeof p === 'string' ? p : undefined),
    telemetryService: {
      collectTelemetry: async () => ({
        packageName: 'com.example.life',
        activityName: 'Main',
        ramMb: 120,
        cpuPercent: 4.5,
        totalFrames: 100,
        jankyFrames: 25,
        jankPercent: 25,
        deviceModel: 'Mock Pad',
        warnings: [],
        timestamp: Date.now(),
      }),
    },
  } as unknown as ServerContext;
  const telRes = await handleTelemetryTool(telCtx, 'devgen_lite_get_app_telemetry', { targetPackage: 'com.example.life' });
  const telText = telRes?.content.find((c) => c.type === 'text')?.text ?? '';
  assert.match(telText, /25% jank \(25\/100 frames, process lifetime\)/);

  // 3. CrashRadar boundary-aware package match (no prefix collision)
  const makeLogBridge = (logs: string) => ({ executeShell: async () => logs }) as unknown as AdbBridge;
  const crashPro = `12-27 10:00:00.123  100  100 E AndroidRuntime: FATAL EXCEPTION: main\nProcess: com.app.pro, PID: 100\njava.lang.NullPointerException: boom`;
  const crashApp2 = `12-27 10:00:01.123  101  101 E AndroidRuntime: FATAL EXCEPTION: main\nProcess: com.app2, PID: 101\njava.lang.NullPointerException: boom`;
  const crashExact = `12-27 10:00:02.123  102  102 E AndroidRuntime: FATAL EXCEPTION: main\nProcess: com.app, PID: 102\njava.lang.NullPointerException: boom`;
  const crashRemote = `12-27 10:00:03.123  103  103 E AndroidRuntime: FATAL EXCEPTION: main\nProcess: com.app:remote, PID: 103\njava.lang.NullPointerException: boom`;
  assert.equal(await SubconsciousAnomalyRadar.inspectCrash(makeLogBridge(crashPro), 'cr-pro', 'com.app'), null);
  assert.equal(await SubconsciousAnomalyRadar.inspectCrash(makeLogBridge(crashApp2), 'cr-app2', 'com.app'), null);
  assert.ok(await SubconsciousAnomalyRadar.inspectCrash(makeLogBridge(crashExact), 'cr-exact', 'com.app'));
  assert.ok(await SubconsciousAnomalyRadar.inspectCrash(makeLogBridge(crashRemote), 'cr-remote', 'com.app'));

  // 4. LaunchSpeedometer clamps explicit iterations: 0 -> 1 and aborts cleanly on AbortSignal
  let coldCount = 0;
  let warmCount = 0;
  const benchBridge = {
    resolveActiveSerial: async () => 'bench-dev',
    getDeviceName: async () => 'Mock Pad',
    isPackageProcessAlive: async () => true,
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('resolve-activity')) return 'com.example.app/.MainActivity';
      if (cmd.startsWith('am start -W -S ')) {
        coldCount++;
        return 'TotalTime: 400\nWaitTime: 420\nLaunchState: COLD\nActivity: com.example.app/.MainActivity';
      }
      if (cmd.startsWith('am start -W ')) {
        warmCount++;
        return 'TotalTime: 150\nWaitTime: 160\nLaunchState: WARM\nActivity: com.example.app/.MainActivity';
      }
      return '';
    },
  } as unknown as AdbBridge;
  const speedometer = new LaunchSpeedometer(benchBridge);
  const benchRes = await speedometer.benchmark({ serial: 'bench-dev', packageName: 'com.example.app', iterations: 0 });
  assert.equal(coldCount, 1);
  assert.equal(warmCount, 1);
  assert.equal(benchRes.details.coldRuns.length, 1);
  assert.equal(benchRes.details.warmRuns.length, 1);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => speedometer.benchmark({ serial: 'bench-dev', packageName: 'com.example.app', iterations: 2, signal: ac.signal }),
    /aborted/i
  );
});

test('handleTelemetryTool invalidates settled freshness on measureLaunchSpeed (including on throw) and collectTelemetry throws on pre-aborted signal', async () => {
  const invalidated: string[] = [];
  const makeCtx = (shouldThrow: boolean) => ({
    bridge: { resolveActiveSerial: async () => 'tel-fresh-serial' },
    resolveTargetPackage: (pkg: unknown) => pkg as string | undefined,
    invalidateSettledFreshness: (serial: string) => { invalidated.push(serial); },
    telemetryService: {
      collectTelemetry: async (pkg?: string) => ({
        packageName: pkg || 'unknown', activityName: '', ramMb: 64, warnings: [], timestamp: Date.now(),
      }),
    },
    launchSpeedometer: {
      benchmark: async () => {
        if (shouldThrow) throw new Error('benchmark boom');
        return { coldStartMs: 100, warmStartMs: 50, activity: 'MainActivity' };
      },
    },
  } as unknown as ServerContext);

  await handleTelemetryTool(makeCtx(false), 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.app',
  });
  assert.deepEqual(invalidated, [], 'Read-only telemetry must not invalidate settled freshness');

  await handleTelemetryTool(makeCtx(false), 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.app', measureLaunchSpeed: true,
  });
  assert.deepEqual(invalidated, ['tel-fresh-serial']);

  await assert.rejects(
    () => handleTelemetryTool(makeCtx(true), 'devgen_lite_get_app_telemetry', {
      targetPackage: 'com.example.app', measureLaunchSpeed: true,
    }),
    /benchmark boom/
  );
  assert.deepEqual(invalidated, ['tel-fresh-serial', 'tel-fresh-serial']);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => new TelemetryService({} as AdbBridge).collectTelemetry('com.example.app', 'tel-fresh-serial', ac.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('handleTouchTool clearFirst invalidates settled freshness before clearing and reading baseline', async () => {
  const events: string[] = [];
  let cachedFreshness: { xml: string; foregroundPackage: string; foregroundActivity: string; treePackage: string; consistent: boolean } | undefined = {
    xml: '<hierarchy><node text="stale-pre-clear"/></hierarchy>',
    foregroundPackage: pkg,
    foregroundActivity: 'Main',
    treePackage: pkg,
    consistent: true,
  };
  let capturedBaselineXml: string | undefined;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'clear-fresh-serial',
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: (serial: string) => {
      assert.equal(serial, 'clear-fresh-serial');
      events.push('invalidate');
      cachedFreshness = undefined;
    },
    readInteractionSource: async () => {
      events.push('readBaseline');
      if (cachedFreshness) {
        return { ...cachedFreshness, readProvenance: 'REUSED_SETTLED_READ' };
      }
      return {
        xml: '<hierarchy><node text="fresh-post-clear"/></hierarchy>',
        foregroundPackage: pkg,
        foregroundActivity: 'Main',
        treePackage: pkg,
        consistent: true,
        readProvenance: 'LIVE_READ',
      };
    },
    touchEngine: {
      clearFocusedInput: async () => {
        events.push('clear');
        return 'Cleared';
      },
      inputText: async () => {
        events.push('inputText');
        return { success: true, durationMs: 5, details: 'Typed "new"', target: { method: 'typed' } };
      },
    },
    observeContactOutcome: async (_serial: string, opts?: { baselineXml?: string }) => {
      capturedBaselineXml = opts?.baselineXml;
      return { settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null };
    },
  } as unknown as ServerContext;

  await handleTouchTool(ctx, 'devgen_lite_input_text', {
    text: 'new',
    clearFirst: true,
    settle: true,
  });

  assert.equal(events[0], 'invalidate', 'Settled freshness must be invalidated before clearFocusedInput');
  assert.equal(events[1], 'clear', 'clearFocusedInput must run after freshness invalidation');
  assert.equal(events[2], 'readBaseline', 'Baseline read must happen after clearing');
  assert.match(capturedBaselineXml ?? '', /fresh-post-clear/, 'Baseline must not reuse pre-clear cached tree');
});

test('handleTouchTool forwards AbortSignal to tapWithFeedback when inspectFeedback is true', async () => {
  const ac = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'tap-fb-serial',
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => ({
      xml: '<hierarchy/>',
      foregroundPackage: pkg,
      foregroundActivity: 'Main',
      treePackage: pkg,
      consistent: true,
    }),
    motionTracker: {
      tapWithFeedback: async (opts: { signal?: AbortSignal }) => {
        seenSignal = opts.signal;
        return { feedbackDetected: false, diffPercent: 0, coordinate: { x: 10, y: 20 }, preBase64: '', postBase64: '', latencyMs: 5 };
      },
    },
    observeContactOutcome: async () => ({ settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null }),
  } as unknown as ServerContext;

  await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'tap',
    x: 10,
    y: 20,
    inspectFeedback: true,
  }, ac.signal);
  assert.equal(seenSignal, ac.signal);
});

test('v2.0.1 audit regressions: invalid gesture action, autofocus validation order, keyevent error stdout, clearCount cap, and AbortSignal', async () => {
  // #2: Invalid explicit gesture action must throw instead of silently tapping
  let tapCalls = 0;
  const baseCtx = {
    bridge: {
      resolveActiveSerial: async () => 'audit-dev',
      executeShell: async () => '',
      dismissKeyboard: async () => ({ status: 'dismissed' as const, backKeyDispatched: true }),
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => ({
      xml: `<hierarchy><node package="${pkg}" class="android.widget.EditText" text="Search" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
      treePackage: pkg,
      foregroundPackage: pkg,
      foregroundActivity: 'Main',
      consistent: true,
    }),
    observeContactOutcome: async () => ({ settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      tap: async () => { tapCalls++; return { success: true, target: { x: 50, y: 50 }, durationMs: 10, details: 'ok' }; },
      clearFocusedInput: async () => 'ok',
      inputText: async () => ({ success: true, durationMs: 10, details: 'ok', target: { length: 1, method: 'typed' } }),
    },
  } as unknown as ServerContext;

  for (const badAction of ['double_tap', 'hover', 'drag']) {
    await assert.rejects(
      () => handleTouchTool(baseCtx, 'devgen_lite_dispatch_gesture', { action: badAction, x: 10, y: 20 }),
      /Invalid action/
    );
  }
  assert.equal(tapCalls, 0, 'Invalid gesture actions must never dispatch tap');

  // #4: Malformed input_keyboard text requests must fail before autofocus tap
  await assert.rejects(
    () => handleTouchTool(baseCtx, 'devgen_lite_input_keyboard', { action: 'text', targetLabel: 'Search' }),
    /Parameter "text" must be a string/
  );
  await assert.rejects(
    () => handleTouchTool(baseCtx, 'devgen_lite_input_keyboard', { action: 'text', text: 123, targetLabel: 'Search' }),
    /Parameter "text" must be a string/
  );
  await assert.rejects(
    () => handleTouchTool(baseCtx, 'devgen_lite_input_keyboard', { action: 'text', text: 'hi', targetLabel: 'Search', autoFocus: false, clearCount: 5 }),
    /requires "clearFirst: true"/
  );
  await assert.rejects(
    () => handleTouchTool(baseCtx, 'devgen_lite_input_keyboard', { action: 'text', text: 'hi', targetLabel: 'Search', clearFirst: true, clearCount: 2001 }),
    /between 0 and 2000/
  );
  assert.equal(tapCalls, 0, 'Autofocus tap must not run before text/clearCount validation succeeds');

  // #5: Keyevent rejects exit-0 stdout containing error markers
  for (const errOut of ['Error: Invalid key code: 999999', 'Usage: input keyevent <key>', 'Invalid argument: foo']) {
    const keyCtx = {
      ...baseCtx,
      bridge: { resolveActiveSerial: async () => 'audit-dev', executeShell: async () => errOut },
    } as unknown as ServerContext;
    await assert.rejects(
      () => handleTouchTool(keyCtx, 'devgen_lite_input_keyboard', { action: 'key', keyCode: 999999 }),
      /Keyevent 999999 failed/
    );
  }

  // #6: clearFocusedInput enforces MAX_CLEAR_COUNT (0..2000 allowed, 2001 rejected)
  let clearShellCalls = 0;
  const clearBridge = {
    resolveActiveSerial: async () => 'audit-dev',
    invalidateHierarchyCache: () => {},
    executeShell: async () => { clearShellCalls++; return ''; },
    dumpUiHierarchy: async () => '<hierarchy/>',
  } as unknown as AdbBridge;
  const clearEngine = new TouchEngine(clearBridge);
  await assert.rejects(() => clearEngine.clearFocusedInput(2001, 'audit-dev'), /between 0 and 2000/);
  assert.equal(clearShellCalls, 0);
  await clearEngine.clearFocusedInput(2000, 'audit-dev');
  assert.equal(clearShellCalls, 10);

  // #3: AbortSignal stops multiline ASCII inputText and multi-chunk clearFocusedInput
  const lineAbort = new AbortController();
  const lineCmds: Array<{ cmd: string; sig?: AbortSignal }> = [];
  const lineBridge = {
    resolveActiveSerial: async () => 'audit-dev',
    invalidateHierarchyCache: () => {},
    executeShell: async (_s: string, cmd: string, _t?: number, _sens?: boolean, sig?: AbortSignal) => {
      lineCmds.push({ cmd, sig });
      if (lineCmds.length === 1) lineAbort.abort();
      return '';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(lineBridge).inputText('one\ntwo\nthree', { verifyDelivery: false, signal: lineAbort.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  assert.equal(lineCmds.length, 1);
  assert.equal(lineCmds[0].sig, lineAbort.signal);

  const clearAbort = new AbortController();
  const clearChunkSignals: Array<AbortSignal | undefined> = [];
  const abortClearBridge = {
    resolveActiveSerial: async () => 'audit-dev',
    invalidateHierarchyCache: () => {},
    executeShell: async (_s: string, _cmd: string, _t?: number, _sens?: boolean, sig?: AbortSignal) => {
      clearChunkSignals.push(sig);
      clearAbort.abort();
      return '';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(abortClearBridge).clearFocusedInput(450, 'audit-dev', pkg, clearAbort.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  assert.equal(clearChunkSignals.length, 1);
  assert.equal(clearChunkSignals[0], clearAbort.signal);

  // Bonus: dismiss_keyboard forwards AbortSignal and aborts cleanly
  const dismissAbort = new AbortController();
  let seenDismissSignal: AbortSignal | undefined;
  const dismissCtx = {
    ...baseCtx,
    bridge: {
      resolveActiveSerial: async () => 'audit-dev',
      dismissKeyboard: async (_s: string, sig?: AbortSignal) => {
        seenDismissSignal = sig;
        return { status: 'dismissed' as const, backKeyDispatched: true };
      },
    },
  } as unknown as ServerContext;
  await handleTouchTool(dismissCtx, 'devgen_lite_input_keyboard', { action: 'dismiss_keyboard' }, dismissAbort.signal);
  assert.equal(seenDismissSignal, dismissAbort.signal);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    () => AdbBridge.prototype.dismissKeyboard.call({} as AdbBridge, 'audit-dev', alreadyAborted.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('v2.0.2 audit regressions: non-string action rejection, dismissKeyboard/getKeyboardState abort, and exit-0 shell error checks', async () => {
  // #1: Non-string explicit action values must throw in both tools; omitted action still infers default
  let tapCount = 0;
  let typeCount = 0;
  const actionCtx = {
    bridge: { resolveActiveSerial: async () => 'dev-1', executeShell: async () => '' },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => {},
    readInteractionSource: async () => undefined,
    observeContactOutcome: async () => ({ settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      tap: async (x: number, y: number) => { tapCount++; return { success: true, target: { x, y }, durationMs: 10, details: 'ok' }; },
      inputText: async () => { typeCount++; return { success: true, durationMs: 10, details: 'ok', target: { length: 2, method: 'typed' } }; },
      clearFocusedInput: async () => 'ok',
    },
  } as unknown as ServerContext;

  for (const badAction of [null, 123, false, {}, []]) {
    await assert.rejects(
      () => handleTouchTool(actionCtx, 'devgen_lite_dispatch_gesture', { action: badAction, x: 10, y: 20, settle: false }),
      /must be a string/
    );
    await assert.rejects(
      () => handleTouchTool(actionCtx, 'devgen_lite_input_keyboard', { action: badAction, text: 'hi', settle: false }),
      /must be a string/
    );
  }
  assert.equal(tapCount, 0);
  assert.equal(typeCount, 0);

  await handleTouchTool(actionCtx, 'devgen_lite_dispatch_gesture', { x: 10, y: 20, settle: false });
  await handleTouchTool(actionCtx, 'devgen_lite_input_keyboard', { text: 'hi', settle: false });
  assert.equal(tapCount, 1);
  assert.equal(typeCount, 1);

  // #4: dismissKeyboard forwards signal into both getKeyboardState probes and rejects on abort during final probe
  const seenProbeSignals: Array<AbortSignal | undefined> = [];
  const finalAbort = new AbortController();
  let probeCall = 0;
  const fakeDismissBridge = {
    getKeyboardState: async (_s: string, _h?: number, _r?: boolean, sig?: AbortSignal) => {
      seenProbeSignals.push(sig);
      probeCall++;
      if (probeCall === 1) {
        return { isKeyboardOpen: true, keyboardVisible: true, keyboardHeight: 300, occludedY: 1700, probeSucceeded: true };
      }
      finalAbort.abort();
      return { isKeyboardOpen: false, keyboardVisible: false, keyboardHeight: 0, occludedY: 2000, probeSucceeded: true };
    },
    invalidateHierarchyCache: () => {},
    executeShell: async () => '',
  } as unknown as AdbBridge;
  await assert.rejects(
    () => AdbBridge.prototype.dismissKeyboard.call(fakeDismissBridge, 'dev-1', finalAbort.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  assert.deepEqual(seenProbeSignals, [finalAbort.signal, finalAbort.signal]);

  // getKeyboardState rethrows AbortError even when requireVisibilityEvidence is false
  const probeAbort = new AbortController();
  const fakeKbBridge = {
    getResolution: async () => ({ width: 1080, height: 2400 }),
    executeShell: async (_s: string, _cmd: string, _t?: number, _sens?: boolean, sig?: AbortSignal) => {
      assert.equal(sig, probeAbort.signal);
      probeAbort.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => AdbBridge.prototype.getKeyboardState.call(fakeKbBridge, 'dev-1', undefined, false, probeAbort.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );

  // #6: exit-0 error stdout rejected across typeLinesWithEnter, clearFocusedInput, paste keyevent 279, auto-submit 66, and dismissKeyboard 4
  const errStdoutBridge = {
    resolveActiveSerial: async () => 'dev-1',
    invalidateHierarchyCache: () => {},
    executeShell: async () => 'Error: Invalid argument',
  } as unknown as AdbBridge;
  const errEngine = new TouchEngine(errStdoutBridge);
  await assert.rejects(() => errEngine.inputText('hello', { verifyDelivery: false }), /Text input failed/);
  await assert.rejects(() => errEngine.inputText('a\nb', { verifyDelivery: false }), /Text input failed/);
  await assert.rejects(() => errEngine.clearFocusedInput(5, 'dev-1'), /Clear focused input failed/);

  // Auto-submit keyevent 66
  const submitCtx = {
    ...actionCtx,
    bridge: { resolveActiveSerial: async () => 'dev-1', executeShell: async () => 'Error: Invalid argument' },
  } as unknown as ServerContext;
  await assert.rejects(
    () => handleTouchTool(submitCtx, 'devgen_lite_input_keyboard', { action: 'text', text: 'hi', submit: true, settle: false }),
    /Auto-submit keyevent 66 failed/
  );

  // Paste keyevent 279 (clean-room clipboard seam via mock)
  let sawPasteErr = false;
  const origSetStdin = (await import('../touch/clipboard-helper.js')).ClipboardHelper.setClipboardWithStdin;
  const origClearDetail = (await import('../touch/clipboard-helper.js')).ClipboardHelper.clearClipboardWithDetail;
  const { ClipboardHelper } = await import('../touch/clipboard-helper.js');
  ClipboardHelper.setClipboardWithStdin = async () => true;
  ClipboardHelper.clearClipboardWithDetail = async () => ({ status: 'CLEARED' });
  try {
    const pasteBridge = {
      resolveActiveSerial: async () => 'dev-1',
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => cmd.includes('279') ? 'Error: Invalid argument' : '',
    } as unknown as AdbBridge;
    await new TouchEngine(pasteBridge).inputText('বাংলা', { verifyDelivery: false });
  } catch (err) {
    sawPasteErr = err instanceof Error && /Paste keyevent 279 failed/.test(err.message);
  } finally {
    ClipboardHelper.setClipboardWithStdin = origSetStdin;
    ClipboardHelper.clearClipboardWithDetail = origClearDetail;
  }
  assert.equal(sawPasteErr, true, 'Paste keyevent 279 must reject exit-0 error stdout');

  // dismissKeyboard keyevent 4 exit-0 error stdout -> returns unknown (not dismissed)
  const dismissErrBridge = {
    getKeyboardState: async () => ({ isKeyboardOpen: true, keyboardVisible: true, keyboardHeight: 300, occludedY: 1700, probeSucceeded: true }),
    invalidateHierarchyCache: () => {},
    executeShell: async () => 'Error: Invalid argument',
  } as unknown as AdbBridge;
  const dismissErrRes = await AdbBridge.prototype.dismissKeyboard.call(dismissErrBridge, 'dev-1');
  assert.equal(dismissErrRes.status, 'unknown');
  assert.equal(dismissErrRes.backKeyDispatched, false);
});

test('v2.0.3 audit regressions: sensitive input text omits exit-0 error stdout while keyevent 66 stays non-sensitive', async () => {
  const line1 = 'SYNTH_LINE_ONE_8472';
  const line2 = 'SYNTH_LINE_TWO_9134';
  const partial = 'SYNTH_PARTIAL_PREFIX';

  // Multiline ASCII input text echoing line 1 on exit-0 error stdout
  const multilineBridge = {
    resolveActiveSerial: async () => 'dev-1',
    invalidateHierarchyCache: () => {},
    executeShell: async (_s: string, cmd: string) =>
      cmd.startsWith('input text') ? `Error: Invalid argument ${line1}` : '',
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(multilineBridge).inputText(`${line1}\n${line2}`, { verifyDelivery: false }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Text input failed [sensitive payload omitted]');
      assert.equal(err.message.includes(line1), false);
      assert.equal(err.message.includes(line2), false);
      return true;
    }
  );

  // Partial single-line ASCII input text echoing prefix on exit-0 error stdout
  const partialBridge = {
    resolveActiveSerial: async () => 'dev-1',
    invalidateHierarchyCache: () => {},
    executeShell: async (_s: string, cmd: string) =>
      cmd.startsWith('input text') ? `Error: Invalid argument ${partial}` : '',
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(partialBridge).inputText(`${partial}_SUFFIX_999`, { verifyDelivery: false }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Text input failed [sensitive payload omitted]');
      assert.equal(err.message.includes(partial), false);
      return true;
    }
  );

  // Inter-line keyevent 66 remains non-sensitive and includes stdout context
  const enterErrBridge = {
    resolveActiveSerial: async () => 'dev-1',
    invalidateHierarchyCache: () => {},
    executeShell: async (_s: string, cmd: string) =>
      cmd === 'input keyevent 66' ? 'Error: Unknown command' : '',
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TouchEngine(enterErrBridge).inputText(`${line1}\n${line2}`, { verifyDelivery: false }),
    /Keyevent 66 failed: Error: Unknown command/
  );
});

const SAMPLE_FRAMESTATS = `** Graphics info for pid 4242 [com.example.smooth] **

Stats since: 1000000000ns
Total frames rendered: 100
Janky frames: 12 (12.00%)
50th percentile: 7ms
90th percentile: 14ms
95th percentile: 19ms
99th percentile: 28ms
Number Missed Vsync: 3
Number High input latency: 1
Number Slow UI thread: 5
Number Slow bitmap uploads: 0
Number Slow issue draw commands: 4
Number Frame deadline missed: 2
---PROFILEDATA---
Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,FrameCompleted,
0,1000000000,1000000000,0,0,1001000000,1006000000,
0,2000000000,2000000000,0,0,2001000000,2010000000,
0,3000000000,3000000000,0,0,3001000000,3020000000,
1,4000000000,4000000000,0,0,4001000000,4050000000,
0,5000000000,5000000000,0,0,5001000000,9223372036854775807,
0,6000000000,6000000000,0,0,6001000000,5999000000,
0,-1,7000000000,0,0,7001000000,7010000000,
0,8000000000,8000000000,0,0,bad,
---PROFILEDATA---
`;

test('parseGfxInfo parses framestats, computes budget counts at 60Hz/120Hz, filters invalid rows, and isolates PID blocks', () => {
  const at60 = parseGfxInfo(SAMPLE_FRAMESTATS, {
    targetPackage: 'com.example.smooth',
    targetPid: 4242,
    refreshRateHz: 60,
    refreshRateIsFallback: false,
  });
  assert.equal(at60.hasSummaryLines, true);
  assert.equal(at60.stats.status, 'OK');
  assert.equal(at60.stats.refreshRateHz, 60);
  assert.equal(at60.stats.frameBudgetMs, 16.67);
  assert.equal(at60.stats.totalFrames, 100);
  assert.equal(at60.stats.jankyFrames, 12);
  assert.equal(at60.stats.jankyPercent, 12);
  assert.equal(at60.stats.p50Ms, 7);
  assert.equal(at60.stats.p90Ms, 14);
  assert.equal(at60.stats.p95Ms, 19);
  assert.equal(at60.stats.p99Ms, 28);
  assert.equal(at60.stats.missedVsync, 3);
  assert.equal(at60.stats.highInputLatency, 1);
  assert.equal(at60.stats.slowUiThread, 5);
  assert.equal(at60.stats.slowBitmapUploads, 0);
  assert.equal(at60.stats.slowIssueDrawCommands, 4);
  assert.equal(at60.stats.frameDeadlineMissed, 2);
  assert.equal(at60.stats.profiledFrames, 3);
  assert.equal(at60.stats.framesOverBudget, 1);
  assert.equal(at60.stats.multiPidDetected, false);

  const at120 = parseGfxInfo(SAMPLE_FRAMESTATS, {
    targetPackage: 'com.example.smooth',
    targetPid: 4242,
    refreshRateHz: 120,
    refreshRateIsFallback: false,
  });
  assert.equal(at120.stats.frameBudgetMs, 8.33);
  assert.equal(at120.stats.profiledFrames, 3);
  assert.equal(at120.stats.framesOverBudget, 2);

  // Vsync column fallback when IntendedVsync column is absent
  const vsyncOnly = `Total frames rendered: 10
Janky frames: 1 (10.00%)
---PROFILEDATA---
Flags,Vsync,FrameCompleted,
0,1000000000,1012000000,
---PROFILEDATA---`;
  const vsyncParsed = parseGfxInfo(vsyncOnly, {
    refreshRateHz: 120,
    refreshRateIsFallback: true,
  });
  assert.equal(vsyncParsed.stats.profiledFrames, 1);
  assert.equal(vsyncParsed.stats.framesOverBudget, 1);
  assert.equal(vsyncParsed.stats.refreshRateIsFallback, true);

  // Multi-PID block isolation selects matching targetPid without mixing headers/rows
  const multiPid = `** Graphics info for pid 111 [com.example.other] **
Total frames rendered: 999
Janky frames: 999 (100.00%)
50th percentile: 99ms
---PROFILEDATA---
Flags,IntendedVsync,FrameCompleted,
0,1000000000,1100000000,
---PROFILEDATA---
${SAMPLE_FRAMESTATS}`;
  const multi = parseGfxInfo(multiPid, {
    targetPackage: 'com.example.smooth',
    targetPid: 4242,
    refreshRateHz: 120,
    refreshRateIsFallback: false,
  });
  assert.equal(multi.stats.multiPidDetected, true);
  assert.equal(multi.stats.totalFrames, 100);
  assert.equal(multi.stats.p50Ms, 7);
  assert.equal(multi.stats.profiledFrames, 3);
  assert.equal(multi.stats.framesOverBudget, 2);
});

test('parseGfxInfo handles NO_HWUI_FRAMES_OBSERVED, UNAVAILABLE, and corrupt PROFILEDATA headers', () => {
  const zeroFrames = parseGfxInfo('Total frames rendered: 0\nJanky frames: 0\n50th percentile: 0ms\n', {
    refreshRateHz: 60,
    refreshRateIsFallback: false,
  });
  assert.equal(zeroFrames.stats.status, 'NO_HWUI_FRAMES_OBSERVED');
  assert.equal(zeroFrames.stats.totalFrames, 0);
  assert.equal(zeroFrames.stats.jankyPercent, undefined);
  assert.equal(zeroFrames.stats.p50Ms, undefined);
  assert.equal(zeroFrames.stats.framesOverBudget, undefined);

  const empty = parseGfxInfo('   \n  ', { refreshRateHz: 60, refreshRateIsFallback: false });
  assert.equal(empty.stats.status, 'UNAVAILABLE');
  assert.equal(empty.hasSummaryLines, false);

  const noProc = parseGfxInfo('No process found for: com.example.gone', {
    refreshRateHz: 60,
    refreshRateIsFallback: false,
  });
  assert.equal(noProc.stats.status, 'UNAVAILABLE');

  const corruptHeader = parseGfxInfo('---PROFILEDATA---\nFoo,Bar,Baz\n1,2,3\n---PROFILEDATA---\n', {
    refreshRateHz: 60,
    refreshRateIsFallback: false,
  });
  assert.equal(corruptHeader.stats.status, 'UNAVAILABLE');
  assert.equal(corruptHeader.stats.profiledFrames, undefined);
});

test('TelemetryService supports includeGfxStats single framestats call, summary fallback, resetGfxStats ordering, and error handling', async () => {
  const cmds: string[] = [];
  const bridge = {
    resolveActiveSerial: async () => 'gfx-dev',
    getDeviceName: async () => 'Mock Tab',
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: true }),
    executeShell: async (_serial: string, cmd: string) => {
      cmds.push(cmd);
      if (cmd.startsWith('pidof ')) return '4242';
      if (cmd.startsWith('dumpsys meminfo')) return 'TOTAL PSS: 102400';
      if (cmd === 'dumpsys cpuinfo') return '  2.0% 4242/com.example.smooth: 2% user';
      if (cmd === 'dumpsys gfxinfo com.example.smooth framestats') return SAMPLE_FRAMESTATS;
      if (cmd === 'dumpsys gfxinfo com.example.smooth reset') return 'Graphics info reset';
      return '';
    },
  } as unknown as AdbBridge;

  const res = await new TelemetryService(bridge).collectTelemetry('com.example.smooth', 'gfx-dev', undefined, {
    includeGfxStats: true,
    resetGfxStats: true,
  });
  assert.ok(res?.gfxStats);
  assert.equal(res.gfxStats.status, 'OK');
  assert.equal(res.gfxStats.refreshRateIsFallback, true);
  assert.equal(res.gfxStats.resetPerformed, true);
  // Single framestats call, no plain gfxinfo call when summary lines are already present
  assert.equal(cmds.filter((c) => c === 'dumpsys gfxinfo com.example.smooth').length, 0);
  const framestatsIdx = cmds.indexOf('dumpsys gfxinfo com.example.smooth framestats');
  const resetIdx = cmds.indexOf('dumpsys gfxinfo com.example.smooth reset');
  assert.ok(framestatsIdx >= 0 && resetIdx > framestatsIdx, 'reset must execute strictly after read');

  // Verify handler rendering for includeGfxStats + fallback disclosure + Evidence limits + reset confirmation
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'gfx-dev' },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    telemetryService: { collectTelemetry: async () => res },
  } as unknown as ServerContext;
  const toolRes = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.smooth',
    includeGfxStats: true,
    resetGfxStats: true,
  });
  const text = toolRes?.content.map((c) => c.text ?? '').join('\n') ?? '';
  assert.match(text, /Frame Smoothness \(`dumpsys gfxinfo`\)/);
  assert.match(text, /60Hz \(16\.67ms budget\) \(fallback\)/);
  assert.match(text, /Percentiles: p50 7ms, p90 14ms, p95 19ms, p99 28ms/);
  assert.match(text, /Profiled \(`PROFILEDATA`\): 3 frames, 1 over 16\.67ms budget/);
  assert.match(text, /missedVsync=3/);
  assert.doesNotMatch(text, /slowBitmapUploads=/, 'zero bottleneck counters should be omitted');
  assert.match(text, /Counter Reset: performed/);
  assert.match(text, /Evidence limits: HWUI\/Compose RenderThread frames only/);

  // Fallback to plain summary when framestats omits summary lines + reset failure warning
  const fbCmds: string[] = [];
  const fbBridge = {
    resolveActiveSerial: async () => 'gfx-fb',
    getDeviceName: async () => 'Mock Tab',
    getDisplayRefreshRateInfo: async () => ({ rate: 120, isFallback: false }),
    executeShell: async (_serial: string, cmd: string) => {
      fbCmds.push(cmd);
      if (cmd.startsWith('pidof ')) return '4242';
      if (cmd === 'dumpsys gfxinfo com.example.fb framestats') {
        return '---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted,\n0,1000000000,1010000000,\n---PROFILEDATA---';
      }
      if (cmd === 'dumpsys gfxinfo com.example.fb') {
        return 'Total frames rendered: 20\nJanky frames: 4 (20.00%)\n50th percentile: 6ms';
      }
      if (cmd === 'dumpsys gfxinfo com.example.fb reset') {
        throw new Error('reset denied');
      }
      return '';
    },
  } as unknown as AdbBridge;
  const fbRes = await new TelemetryService(fbBridge).collectTelemetry('com.example.fb', 'gfx-fb', undefined, {
    includeGfxStats: true,
    resetGfxStats: true,
  });
  assert.ok(fbRes?.gfxStats);
  assert.ok(fbCmds.includes('dumpsys gfxinfo com.example.fb'), 'must fall back to plain summary when absent');
  assert.equal(fbRes.gfxStats.totalFrames, 20);
  assert.equal(fbRes.gfxStats.profiledFrames, 1);
  assert.equal(fbRes.gfxStats.framesOverBudget, 1);
  assert.equal(fbRes.gfxStats.resetPerformed, false);
  assert.ok(fbRes.warnings.some((w) => w.includes('gfxinfo reset failed')));
});

test('handleTelemetryTool validates boolean gfx args, rejects unsafe package names, and preserves default output', async () => {
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'gfx-val' },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    telemetryService: {
      collectTelemetry: async (pkg?: string) => ({
        packageName: pkg || 'com.example.default',
        activityName: 'Main',
        ramMb: 120,
        cpuPercent: 3.5,
        totalFrames: 50,
        jankyFrames: 2,
        jankPercent: 4,
        deviceModel: 'Mock',
        warnings: [],
        timestamp: Date.now(),
      }),
    },
  } as unknown as ServerContext;

  for (const bad of ['false', 1, null, {}]) {
    const res1 = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', { includeGfxStats: bad });
    assert.equal(res1?.isError, true);
    assert.match(res1?.content[0].text ?? '', /includeGfxStats.*boolean/i);

    const res2 = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', { resetGfxStats: bad });
    assert.equal(res2?.isError, true);
    assert.match(res2?.content[0].text ?? '', /resetGfxStats.*boolean/i);
  }

  await assert.rejects(
    () => handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', { targetPackage: 'com.bad;id', includeGfxStats: true }),
    /Invalid Android package name/
  );

  const defaultRes = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.default',
    includeGfxStats: false,
  });
  const defaultText = defaultRes?.content[0].text ?? '';
  assert.match(defaultText, /4% jank \(2\/50 frames, process lifetime\)/);
  assert.doesNotMatch(defaultText, /Frame Smoothness/);
});

test('AdbBridge.getFocusedApp and getDisplayRefreshRateInfo propagate AbortSignal cleanly', async () => {
  const bridge = new AdbBridge();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => bridge.getFocusedApp('s1', preAborted.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  await assert.rejects(
    () => bridge.getDisplayRefreshRateInfo('s1', preAborted.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );

  const midAbort = new AbortController();
  const origExecute = bridge.executeShell.bind(bridge);
  bridge.executeShell = async (_s, _c, _t, _sens, sig) => {
    midAbort.abort();
    if (sig?.aborted) {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    }
    return '';
  };
  await assert.rejects(
    () => bridge.getFocusedApp('s2', midAbort.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  const midAbort2 = new AbortController();
  bridge.executeShell = async (_s, _c, _t, _sens, sig) => {
    midAbort2.abort();
    if (sig?.aborted) {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    }
    return '';
  };
  await assert.rejects(
    () => bridge.getDisplayRefreshRateInfo('s2', midAbort2.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  bridge.executeShell = origExecute;
});

function createNodeBackedBridge(t: import('node:test').TestContext, scriptBody: string): AdbBridge {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-adb-stderr-'));
  const scriptPath = path.join(dir, 'fake-adb.cjs');
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  class NodeBackedAdbBridge extends AdbBridge {
    constructor() {
      super({ adbPath: process.execPath, defaultTimeoutMs: 5000 });
    }
    protected override async execWithOutput(
      args: string[],
      timeoutMs?: number,
      sensitive = false,
      signal?: AbortSignal
    ): Promise<{ stdout: string; stderr: string }> {
      return super.execWithOutput([scriptPath, ...args], timeoutMs, sensitive, signal);
    }
  }
  return new NodeBackedAdbBridge();
}

test('Finding 1: real AdbBridge.executeShellChecked catches exit-0 stderr on actuation, omits sensitive stderr, and keeps stdout clean', async (t) => {
  const bridge = createNodeBackedBridge(t, `
    const mode = process.env.DEVGEN_TEST_ADB_MODE || '';
    if (mode === 'stderr_err') {
      process.stderr.write('Error: synthetic stderr command failure\\n');
      process.exit(0);
    }
    if (mode === 'stderr_sensitive') {
      process.stderr.write('Error: SECRET_PAYLOAD_VALUE failed\\n');
      process.exit(0);
    }
    if (mode === 'stderr_benign') {
      process.stderr.write('* daemon not running; starting now at tcp:5037\\n* daemon started successfully\\nwarning: harmless notice\\n');
      process.stdout.write('ok-pure-stdout\\n');
      process.exit(0);
    }
    if (mode === 'stderr_stdout_mixed') {
      process.stderr.write('Exception: SecurityException: denied\\n');
      process.stdout.write('partial\\n');
      process.exit(0);
    }
  `);

  const origMode = process.env.DEVGEN_TEST_ADB_MODE;
  t.after(() => {
    if (origMode === undefined) delete process.env.DEVGEN_TEST_ADB_MODE;
    else process.env.DEVGEN_TEST_ADB_MODE = origMode;
  });

  // 1. Benign stderr (daemon banners + non-error warning) must NOT throw and must NOT pollute stdout
  process.env.DEVGEN_TEST_ADB_MODE = 'stderr_benign';
  assert.equal(await bridge.executeShell('s1', 'echo ok'), 'ok-pure-stdout');
  assert.equal(await bridge.executeShellChecked('s1', 'input tap 10 20', 'Touch gesture'), 'ok-pure-stdout');

  // 2. Exit-0 stderr failure throws in TouchEngine.tap(), keyevent (touch-handlers / dismissKeyboard), and inputText()
  process.env.DEVGEN_TEST_ADB_MODE = 'stderr_err';
  const engine = new TouchEngine(bridge, { serial: 's1' });
  engine.getResolution = async () => ({ width: 1080, height: 2400 });
  engine.getDisplayRefreshRate = async () => 60;
  await assert.rejects(
    () => engine.tap(10, 20, undefined, 's1'),
    /Touch gesture failed: Error: synthetic stderr command failure/
  );
  await assert.rejects(
    () => bridge.executeShellChecked('s1', 'input keyevent 66', 'Keyevent 66'),
    /Keyevent 66 failed: Error: synthetic stderr command failure/
  );

  // 3. Sensitive exit-0 stderr omits raw stderr payload completely
  process.env.DEVGEN_TEST_ADB_MODE = 'stderr_sensitive';
  await assert.rejects(
    () => engine.inputText('SECRET_PAYLOAD_VALUE', { serial: 's1', verifyDelivery: false }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'Text input failed [sensitive payload omitted]');
      assert.equal(err.message.includes('SECRET_PAYLOAD_VALUE'), false);
      return true;
    }
  );

  // 4. executeShell() still returns stdout only for read callers while executeShellChecked() catches exit-0 stderr Exception
  process.env.DEVGEN_TEST_ADB_MODE = 'stderr_stdout_mixed';
  assert.equal(await bridge.executeShell('s1', 'getprop foo'), 'partial');
  await assert.rejects(
    () => bridge.executeShellChecked('s1', 'input keyevent 4', 'Keyevent 4'),
    /Keyevent 4 failed: Exception: SecurityException: denied/
  );

  // 5. Curved swipe inspects exit-0 stderr too
  process.env.DEVGEN_TEST_ADB_MODE = 'stderr_stdout_mixed';
  await assert.rejects(
    () => engine.swipeCurve(100, 200, 300, 400, { durationMs: 200, serial: 's1' }),
    /Curved swipe motionevent failed:[\s\S]*SecurityException/
  );

  // 6. AbortSignal remains honored before any shell spawn/check
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => bridge.executeShellChecked('s1', 'input tap 10 20', 'Touch gesture', undefined, false, ac.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('Finding 2: TouchEngine.pinch fallback tracks explicit PIDs, propagates failures without retry, and rejects exit-0 markers', async (t) => {
  const origPinch = PinchHelper.pinch;
  PinchHelper.pinch = async () => false;
  t.after(() => { PinchHelper.pinch = origPinch; });

  const captured: string[] = [];
  let mode: 'ok' | 'stdout_err' | 'stderr_err' | 'first_fail' | 'second_fail' | 'both_fail' = 'ok';

  const bridge = createNodeBackedBridge(t, `
    const m = process.env.DEVGEN_PINCH_MODE || 'ok';
    if (m === 'stdout_err') { process.stdout.write('Error: Invalid argument\\n'); process.exit(0); }
    if (m === 'stderr_err') { process.stderr.write('Error: Invalid argument\\n'); process.exit(0); }
    if (m === 'first_fail') { process.stderr.write('first failed\\n'); process.exit(7); }
    if (m === 'second_fail') { process.stderr.write('second failed\\n'); process.exit(9); }
    if (m === 'both_fail') { process.stderr.write('both failed\\n'); process.exit(255); }
    process.exit(0);
  `);
  const origExecWithOutput = bridge['execWithOutput'].bind(bridge);
  bridge['execWithOutput'] = async (args: string[], timeoutMs?: number, sensitive?: boolean, signal?: AbortSignal) => {
    if (!signal?.aborted) {
      captured.push(args[args.length - 1] ?? '');
    }
    process.env.DEVGEN_PINCH_MODE = mode;
    return origExecWithOutput(args, timeoutMs, sensitive, signal);
  };
  const origEnv = process.env.DEVGEN_PINCH_MODE;
  t.after(() => {
    if (origEnv === undefined) delete process.env.DEVGEN_PINCH_MODE;
    else process.env.DEVGEN_PINCH_MODE = origEnv;
  });

  const makeEngine = () => {
    const eng = new TouchEngine(bridge, { serial: 'pinch-dev' });
    eng.getResolution = async () => ({ width: 1080, height: 2400 });
    return eng;
  };

  // 1. Both succeed -> resolves with explicit PID wait command
  captured.length = 0;
  mode = 'ok';
  const okRes = await makeEngine().pinch('out', { durationMs: 300 }, 'pinch-dev');
  assert.equal(okRes.success, true);
  assert.equal(okRes.dispatchMode, 'parallel_swipe_fallback');
  assert.equal(captured.length, 1);
  assert.match(captured[0], /& p1=\$!; /);
  assert.match(captured[0], /& p2=\$!; /);
  assert.match(captured[0], /wait \$p1; r1=\$\?; wait \$p2; r2=\$\?;/);
  assert.match(captured[0], /\[ \$r1 -ne 0 \] && exit \$r1; \[ \$r2 -ne 0 \] && exit \$r2; exit 0$/);

  // 2. First/second/both fail or exit-0 stdout/stderr error markers -> throws with exactly 1 dispatch (no retry)
  for (const [m, pattern] of [
    ['stdout_err', /Pinch fallback failed: Error: Invalid argument/],
    ['stderr_err', /Pinch fallback failed: Error: Invalid argument/],
    ['first_fail', /ADB command failed.*first failed/],
    ['second_fail', /ADB command failed.*second failed/],
    ['both_fail', /ADB command failed.*both failed/],
  ] as const) {
    captured.length = 0;
    mode = m;
    await assert.rejects(() => makeEngine().pinch('out', { durationMs: 300 }, 'pinch-dev'), pattern);
    assert.equal(captured.length, 1, `Must never retry fallback on ${m}`);
  }

  // 3. Pre-aborted AbortSignal throws AbortError without dispatching fallback
  captured.length = 0;
  mode = 'ok';
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => makeEngine().pinch('out', { durationMs: 300, signal: ac.signal }, 'pinch-dev'),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  assert.equal(captured.length, 0, 'Pre-aborted pinch fallback must not execute shell command');
});

test('v2.1.1 Finding 1: handleTelemetryTool strictly validates package aliases, rejects conflicts, and pins launch benchmark package', async () => {
  let telemetryCalls = 0;
  let benchmarkedPkg: string | undefined;
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'val-dev' },
    resolveTargetPackage: (p: unknown) => (typeof p === 'string' && p.trim().length > 0 ? p.trim() : undefined),
    invalidateSettledFreshness: () => {},
    telemetryService: {
      collectTelemetry: async (pkg?: string) => {
        telemetryCalls++;
        return {
          packageName: pkg ?? 'com.victim.foreground',
          activityName: 'Main',
          ramMb: 100,
          warnings: [],
          timestamp: Date.now(),
        };
      },
    },
    launchSpeedometer: {
      benchmark: async (opts: { packageName?: string }) => {
        benchmarkedPkg = opts.packageName;
        return { coldStartMs: 120, warmStartMs: 60, activity: 'Main' };
      },
    },
  } as unknown as ServerContext;

  // Reject malformed values across all three aliases without invoking collectTelemetry or benchmark
  for (const alias of ['targetPackage', 'packageName', 'package'] as const) {
    for (const bad of [123, true, null, {}, [], '', '   ']) {
      telemetryCalls = 0;
      const res = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
        [alias]: bad,
        resetGfxStats: true,
        measureLaunchSpeed: true,
      });
      assert.equal(res?.isError, true, `Expected error for ${alias}=${JSON.stringify(bad)}`);
      assert.match(res?.content[0].text ?? '', new RegExp(`Invalid argument "${alias}"`));
      assert.equal(telemetryCalls, 0);
    }
  }

  // Invalid primary alias must not fall through to valid secondary alias or foreground
  telemetryCalls = 0;
  const mixedInvalid = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 123,
    packageName: 'com.alias.ok',
    resetGfxStats: true,
  });
  assert.equal(mixedInvalid?.isError, true);
  assert.equal(telemetryCalls, 0);

  // Conflicting explicit aliases must be rejected
  telemetryCalls = 0;
  const conflict = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.first.pkg',
    packageName: 'com.second.pkg',
  });
  assert.equal(conflict?.isError, true);
  assert.match(conflict?.content[0].text ?? '', /Conflicting package arguments/);
  assert.equal(telemetryCalls, 0);

  // Matching explicit aliases succeed cleanly
  const matching = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: ' com.same.pkg ',
    packageName: 'com.same.pkg',
  });
  assert.notEqual(matching?.isError, true);
  assert.equal((matching?.structuredContent as { telemetry: { packageName: string } }).telemetry.packageName, 'com.same.pkg');

  // Omitted aliases legitimately fall back to foreground, and launchSpeedometer receives resolved telemetry.packageName
  benchmarkedPkg = undefined;
  const omitted = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    measureLaunchSpeed: true,
  });
  assert.notEqual(omitted?.isError, true);
  assert.equal(benchmarkedPkg, 'com.victim.foreground');
});

test('v2.1.1 Finding 2: TelemetryService verifies dumpsys gfxinfo reset output, real exit-0 stderr, and preserves read-before-reset', async (t) => {
  // 1. Failing stdout outputs set resetPerformed: false + warning without retrying
  for (const resetOut of [
    'No process found for: com.example.audit',
    "Can't find service: gfxinfo",
    'Error: Permission denied',
    'Unknown command: reset',
  ]) {
    const resetCalls: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => 'rst-dev',
      getDeviceName: async () => 'Mock',
      getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.endsWith(' reset')) {
          resetCalls.push(cmd);
          return resetOut;
        }
        return 'Total frames rendered: 10\nJanky frames: 1';
      },
    } as unknown as AdbBridge;
    const res = await new TelemetryService(bridge).collectTelemetry('com.example.audit', 'rst-dev', undefined, {
      includeGfxStats: true,
      resetGfxStats: true,
    });
    assert.equal(res?.gfxStats?.resetPerformed, false, `Expected resetPerformed=false for: ${resetOut}`);
    assert.equal(resetCalls.length, 1, 'Must never retry ambiguous/failed reset');
    assert.ok(res?.warnings.some((w) => w.includes('gfxinfo reset failed')));
  }

  // 2. Empty output and normal Android 14 stats dump output confirm resetPerformed: true after read
  for (const resetOut of [
    '',
    'Applications Graphics Acceleration Info:\n** Graphics info for pid 100 [com.example.ok] **\nTotal frames rendered: 10\n',
  ]) {
    const order: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => 'rst-ok',
      getDeviceName: async () => 'Mock',
      getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
      executeShell: async (_s: string, cmd: string) => {
        order.push(cmd);
        if (cmd.endsWith(' reset')) return resetOut;
        return 'Total frames rendered: 10\nJanky frames: 1';
      },
    } as unknown as AdbBridge;
    const res = await new TelemetryService(bridge).collectTelemetry('com.example.ok', 'rst-ok', undefined, {
      includeGfxStats: true,
      resetGfxStats: true,
    });
    assert.equal(res?.gfxStats?.resetPerformed, true);
    const readIdx = order.indexOf('dumpsys gfxinfo com.example.ok framestats');
    const resetIdx = order.indexOf('dumpsys gfxinfo com.example.ok reset');
    assert.ok(readIdx >= 0 && resetIdx > readIdx);
  }

  // 3. Real AdbBridge exit-0 stderr failure on gfxinfo reset sets resetPerformed: false
  const realBridge = createNodeBackedBridge(t, `
    const cmd = process.argv[process.argv.length - 1] || '';
    if (cmd.endsWith(' reset')) {
      process.stderr.write('Error: synthetic reset stderr failure\\n');
      process.exit(0);
    }
    if (cmd.includes('framestats')) {
      process.stdout.write('Total frames rendered: 12\\nJanky frames: 1\\n');
      process.exit(0);
    }
    process.exit(0);
  `);
  const realRes = await new TelemetryService(realBridge).collectTelemetry('com.example.real', 'rst-real', undefined, {
    includeGfxStats: true,
    resetGfxStats: true,
  });
  assert.equal(realRes?.gfxStats?.resetPerformed, false);
  assert.ok(realRes?.warnings.some((w) => w.includes('synthetic reset stderr failure')));

  // 4. Pre-aborted signal rethrows AbortError before reset command
  const ac = new AbortController();
  const abortBridge = {
    resolveActiveSerial: async () => 'rst-abort',
    getDeviceName: async () => 'Mock',
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    executeShell: async (_s: string, cmd: string) => {
      if (cmd.includes('framestats')) {
        ac.abort();
        return 'Total frames rendered: 10\nJanky frames: 1';
      }
      if (cmd.endsWith(' reset')) throw new Error('must not run reset after abort');
      return '';
    },
  } as unknown as AdbBridge;
  await assert.rejects(
    () => new TelemetryService(abortBridge).collectTelemetry('com.example.abort', 'rst-abort', ac.signal, {
      includeGfxStats: true,
      resetGfxStats: true,
    }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('v2.1.1 Finding 3: parseGfxInfo parses all PROFILEDATA sections in the selected PID while isolating other PIDs', () => {
  const multiWindow = `** Graphics info for pid 111 [com.example.other] **
Total frames rendered: 999
Janky frames: 999 (100.00%)
---PROFILEDATA---
Flags,IntendedVsync,FrameCompleted,
0,1000000000,1100000000,
---PROFILEDATA---
** Graphics info for pid 5000 [com.example.multi] **
Total frames rendered: 50
Janky frames: 5 (10.00%)
---PROFILEDATA---
---PROFILEDATA---
---PROFILEDATA---
BadColA,BadColB
1,2
---PROFILEDATA---
---PROFILEDATA---
Flags,IntendedVsync,FrameCompleted,
0,1000000000,1005000000,
0,2000000000,2010000000,
---PROFILEDATA---
---PROFILEDATA---
Flags,IntendedVsync,FrameCompleted,
0,3000000000,3004000000,
0,4000000000,4020000000,
0,5000000000,5025000000,
---PROFILEDATA---
`;
  const r = parseGfxInfo(multiWindow, {
    targetPackage: 'com.example.multi',
    targetPid: 5000,
    refreshRateHz: 60,
    refreshRateIsFallback: false,
  });
  assert.equal(r.stats.multiPidDetected, true);
  assert.equal(r.stats.profiledFrames, 5);
  assert.equal(r.stats.framesOverBudget, 2);

  // Odd/unclosed trailing PROFILEDATA marker still parses cleanly
  const unclosed = `Total frames rendered: 5
Janky frames: 1 (20.00%)
---PROFILEDATA---
Flags,IntendedVsync,FrameCompleted,
0,1000000000,1020000000,
`;
  const ru = parseGfxInfo(unclosed, { refreshRateHz: 60, refreshRateIsFallback: false });
  assert.equal(ru.stats.profiledFrames, 1);
  assert.equal(ru.stats.framesOverBudget, 1);
});

test('v2.1.1 Finding 4: parseGfxInfo classifies failures as UNAVAILABLE and readGfxFrameStats keeps framestats fallback selective', async () => {
  for (const errOut of [
    'Error: Permission denied',
    "Can't find service: gfxinfo",
    'Unknown command: framestats',
    'Exception occurred while executing: java.lang.SecurityException',
    'No process found for: com.example.gone',
    'Usage: gfxinfo <package>',
  ]) {
    const r = parseGfxInfo(errOut, { refreshRateHz: 60, refreshRateIsFallback: false });
    assert.equal(r.stats.status, 'UNAVAILABLE', `Expected UNAVAILABLE for: ${errOut}`);
    assert.equal(r.stats.jankyPercent, undefined);
    assert.equal(r.stats.p50Ms, undefined);
    assert.ok(r.failureReason, `Expected failureReason for: ${errOut}`);
  }

  // `Unknown command: framestats` still falls back to plain `dumpsys gfxinfo <pkg>`
  const unknownCmds: string[] = [];
  const unknownBridge = {
    resolveActiveSerial: async () => 'f4-unk',
    getDeviceName: async () => 'Mock',
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    executeShell: async (_s: string, cmd: string) => {
      unknownCmds.push(cmd);
      if (cmd === 'dumpsys gfxinfo com.example.old framestats') return 'Unknown command: framestats';
      if (cmd === 'dumpsys gfxinfo com.example.old') return 'Total frames rendered: 30\nJanky frames: 3 (10.00%)';
      return '';
    },
  } as unknown as AdbBridge;
  const unknownRes = await new TelemetryService(unknownBridge).collectTelemetry('com.example.old', 'f4-unk', undefined, {
    includeGfxStats: true,
  });
  assert.ok(unknownCmds.includes('dumpsys gfxinfo com.example.old'));
  assert.equal(unknownRes?.gfxStats?.status, 'OK');
  assert.equal(unknownRes?.gfxStats?.totalFrames, 30);

  // Fatal errors skip wasted plain fallback and surface failureReason in warnings
  for (const fatal of ['No process found for: com.example.dead', "Can't find service: gfxinfo", 'Error: Permission denied']) {
    const cmds: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => 'f4-fatal',
      getDeviceName: async () => 'Mock',
      getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
      executeShell: async (_s: string, cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith('dumpsys gfxinfo')) return fatal;
        return '';
      },
    } as unknown as AdbBridge;
    const res = await new TelemetryService(bridge).collectTelemetry('com.example.dead', 'f4-fatal', undefined, {
      includeGfxStats: true,
    });
    assert.equal(res?.gfxStats?.status, 'UNAVAILABLE');
    assert.equal(cmds.filter((c) => c === 'dumpsys gfxinfo com.example.dead').length, 0, `Must skip fallback for: ${fatal}`);
    assert.ok(res?.warnings.some((w) => w.includes('gfxinfo failed')));
  }
});
