import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { handleMotionTool } from '../mcp/handlers/motion-handlers.js';
import type { ServerContext } from '../mcp/handlers/handler-context.js';
import type { ScreenContext } from '../types/device.js';
import type { MotionPhysicsProfile } from '../types/vision.js';
import { MotionPhysicsEngine } from '../vision/motion-physics-engine.js';
import { ScreenCaptureService } from '../vision/screen-capture.js';
import { AdbBridge } from '../device/adb-bridge.js';
import { MotionTracker } from '../vision/motion-tracker.js';
import {
  SliceHelper,
  computeRecordingSize,
  normalizeTimestampsMs,
  scaleCropToRecordingSize,
  scaleTelemetryToPhysicalSize,
  resolveSliceDisplaySize,
} from '../vision/slice-helper.js';
import { handleVisionTool } from '../mcp/handlers/vision-handlers.js';

async function compactInspectionFixture(xmlOverride?: string): Promise<string> {
  const pkg = 'com.example.audit';
  const xml = xmlOverride ?? `<hierarchy><node package="${pkg}" class="android.widget.LinearLayout" bounds="[0,0][100,100]">` +
    `<node package="${pkg}" text="Loading..." class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][50,50]" />` +
    `<node package="${pkg}" text="Next" class="android.widget.Button" clickable="true" enabled="true" bounds="[30,0][80,50]" />` +
    '</node></hierarchy>';
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'inspection-fixture',
      readScreenContext: async () => ({
        xml, foregroundPackage: pkg, foregroundActivity: 'MainActivity',
        treePackage: pkg, consistent: true, settled: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;
  const result = await handleVisionTool(ctx, 'devgen_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text;
  assert.equal(typeof text, 'string');
  return text!;
}

function conflictButton(label: string, bounds: string): string {
  return `<node package="com.example.audit" text="${label}" class="android.widget.Button" clickable="true" enabled="true" bounds="${bounds}" />`;
}

for (const scenario of ['open', 'keyboard-failure', 'identity-mismatch', 'hierarchy-failure'] as const) {
  test(`inspection overlaps keyboard and hierarchy reads without changing failure handling (${scenario})`, async () => {
    const pkg = 'com.example.audit';
    let releaseKeyboard!: () => void;
    let markHierarchyStarted!: () => void;
    const keyboardGate = new Promise<void>(resolve => { releaseKeyboard = resolve; });
    const hierarchyStarted = new Promise<void>(resolve => { markHierarchyStarted = resolve; });
    let keyboardCalls = 0;
    let hierarchyCalls = 0;
    let keyboardFinished = false;
    const ctx = {
      bridge: {
        resolveActiveSerial: async () => 'parallel-inspection',
        getKeyboardState: async (serial: string) => {
          assert.equal(serial, 'parallel-inspection');
          keyboardCalls++;
          await keyboardGate;
          keyboardFinished = true;
          if (scenario === 'keyboard-failure' || scenario === 'hierarchy-failure') {
            throw new Error('Keyboard read unavailable');
          }
          return { isKeyboardOpen: true, keyboardHeight: 300, occludedY: 900 };
        },
        readScreenContext: async (serial: string) => {
          assert.equal(serial, 'parallel-inspection');
          hierarchyCalls++;
          markHierarchyStarted();
          assert.equal(keyboardCalls, 1, 'Keyboard read must start before the hierarchy completes');
          assert.equal(keyboardFinished, false, 'Hierarchy read must not wait for the keyboard');
          if (scenario === 'hierarchy-failure') throw new Error('Hierarchy read unavailable');
          return {
            xml: `<hierarchy>${conflictButton('Save', '[0,0][100,100]')}</hierarchy>`,
            foregroundPackage: pkg, foregroundActivity: 'MainActivity',
            treePackage: scenario === 'identity-mismatch' ? 'com.example.other' : pkg,
            consistent: scenario !== 'identity-mismatch',
          };
        },
      },
      resolveTargetPackage: () => pkg,
      getSettledFreshness: () => undefined,
    } as unknown as ServerContext;
    let completed = false;
    const inspection = handleVisionTool(ctx, 'devgen_inspect_screen', {});
    const outcome = inspection.then(
      value => { completed = true; return { value, error: undefined }; },
      (error: unknown) => { completed = true; return { value: undefined, error }; }
    );
    await hierarchyStarted;
    // Let hierarchy processing finish while the keyboard remains deliberately pending.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (scenario !== 'hierarchy-failure') assert.equal(completed, false);
    releaseKeyboard();
    const result = await outcome;
    // Drain the keyboard rejection even when the hierarchy fails first.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(keyboardFinished, true);
    assert.equal(keyboardCalls, 1);
    assert.equal(hierarchyCalls, 1);
    if (scenario === 'hierarchy-failure') {
      assert.ok(result.error instanceof Error);
      assert.equal(result.error.message, 'Hierarchy read unavailable');
      return;
    }
    assert.equal(result.error, undefined);
    assert.ok(result.value);
    const text = result.value.content.map(item => item.text ?? '').join('\n');
    assert.match(text, /Save/);
    if (scenario === 'keyboard-failure') {
      assert.doesNotMatch(text, /Active Keyboard:/);
      assert.match(text, /Measurement keyboard: UNAVAILABLE/);
    } else {
      assert.match(text, /Reported boundary Y=900 \(300px tall\)/);
      assert.match(text, /individual element occlusion is not verified/);
    }
    if (scenario === 'identity-mismatch') assert.match(text, /Screen identity unconfirmed:/);
    else assert.doesNotMatch(text, /Screen identity unconfirmed:/);
  });
}

test('compact inspection reports literal ellipsis without a truncation verdict', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /Loading\.\.\./);
  assert.doesNotMatch(text, /Text Truncation \/ Ellipsis Detected/);
  assert.match(text, /(?:truncation|clipping)[^\n]*(?:not verified|not established|unverified)/i);
});

test('compact inspection does not equate the 80px heuristic with a 48dp measurement', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /50x50px/);
  assert.doesNotMatch(text, /below recommended 48dp threshold/);
  assert.match(text, /(?:density|dp)[^\n]*(?:unavailable|not verified|not measured)/i);
});

test('compact inspection reports center proximity without certifying accidental-tap risk', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /30px apart/);
  assert.doesNotMatch(text, /Accidental-Tap Risk \(Tight Spacing/);
  assert.match(text, /(?:risk|accidental.tap)[^\n]*(?:not verified|not established|unverified)/i);
});

for (const invalidSide of ['before', 'after'] as const) {
  test(`pixel comparison rejects unreadable ${invalidSide} evidence instead of measured zero`, () => {
    const invalid = Buffer.from('Unreadable PNG fixture');
    const valid = frameBuffer();
    assert.throws(() => MotionTracker.comparePixelBuffers(
      invalidSide === 'before' ? invalid : valid,
      invalidSide === 'after' ? invalid : valid
    ), /PNG|decode|unreadable|unavailable/i);
  });
}

test('valid identical frames retain a measured zero pixel difference', () => {
  const frame = frameBuffer();
  assert.equal(MotionTracker.comparePixelBuffers(frame, frame), 0);
});

test('blank detection rejects unreadable evidence rather than reporting nonblank', () => {
  assert.throws(() => ScreenCaptureService.isBufferBlank(Buffer.from('Unreadable PNG fixture')),
    /PNG|decode|unreadable|unavailable/i);
});

test('valid blank and nonblank frames retain distinct blank readings', () => {
  const black = new PNG({ width: 100, height: 100 });
  for (let i = 3; i < black.data.length; i += 4) black.data[i] = 255;
  assert.equal(ScreenCaptureService.isBufferBlank(PNG.sync.write(black)), true);
  assert.equal(ScreenCaptureService.isBufferBlank(frameBuffer()), false);
});

for (const checkBlank of [false, true]) {
  test(`capture rejects a header-only PNG instead of returning image evidence (checkBlank=${checkBlank})`, async () => {
    const buffer = frameBuffer().subarray(0, 33);
    assert.throws(() => PNG.sync.read(buffer));
    const bridge = {
      resolveActiveSerial: async () => 'capture-fixture',
      captureRawFrame: async () => ({ buffer, latencyMs: 0 }),
    } as unknown as AdbBridge;
    const capture = new ScreenCaptureService(bridge);
    await assert.rejects(capture.captureFrame({ checkBlank }), /PNG|decode|unreadable|invalid/i);
    assert.equal(capture.getLastCapturedFrame('capture-fixture'), undefined,
      'Rejected image evidence must not enter the frame cache');
  });
}

test('valid capture retains dimensions and a measured nonblank result', async () => {
  const buffer = frameBuffer();
  const bridge = {
    resolveActiveSerial: async () => 'capture-fixture',
    captureRawFrame: async () => ({ buffer, latencyMs: 0 }),
  } as unknown as AdbBridge;
  const frame = await new ScreenCaptureService(bridge).captureFrame({ checkBlank: true });
  assert.equal(frame.width, 100);
  assert.equal(frame.height, 100);
  assert.equal(frame.isBlank, false);
  assert.deepEqual(frame.buffer, buffer);
});

test('icon inspection rejects decode failure instead of returning an empty icon result', async () => {
  const bridge = { resolveActiveSerial: async () => 'icon-fixture' } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => ({ buffer: Buffer.from('Unreadable PNG fixture') }),
  } as unknown as ScreenCaptureService;
  const tracker = new MotionTracker(bridge, capture);
  await assert.rejects(tracker.inspectVisualIcons({
    visualRegions: [{ left: 10, top: 10, right: 30, bottom: 30 }],
  }), /PNG|decode|unreadable|unavailable/i);
});

test('icon inspection preserves a genuine no-target result without capturing a frame', async () => {
  let captures = 0;
  const bridge = {
    resolveActiveSerial: async () => 'icon-fixture',
    dumpUiHierarchy: async () => `<hierarchy>${node('No icons')}</hierarchy>`,
  } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => { captures++; throw new Error('Unexpected capture'); },
  } as unknown as ScreenCaptureService;
  const result = await new MotionTracker(bridge, capture).inspectVisualIcons();
  assert.equal(result.totalFound, 0);
  assert.deepEqual(result.icons, []);
  assert.equal(captures, 0);
});

function frameBuffer(centerBlack = false): Buffer {
  const png = new PNG({ width: 100, height: 100 });
  png.data.fill(255);
  if (centerBlack) {
    const index = (50 * 100 + 50) * 4;
    png.data[index] = 0;
    png.data[index + 1] = 0;
    png.data[index + 2] = 0;
  }
  return PNG.sync.write(png);
}

function node(text: string, bounds = '[10,10][90,90]'): string {
  return `<node text="${text}" class="android.widget.TextView" package="com.example.audit" bounds="${bounds}" enabled="true" />`;
}

async function profileMotionFrames(frames: Buffer[]) {
  let captures = 0;
  const bridge = {
    resolveActiveSerial: async () => 'motion-fixture',
  } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => {
    const buffer = frames[captures++];
    assert.ok(buffer, 'The fixture provides baseline, intermediate, and final frames only');
    return {
      buffer, base64: '', width: 100, height: 100, scale: 1,
      orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
      latencyMs: 200, timestamp: Date.now(),
    };
  };
  const profile = await new MotionPhysicsEngine(bridge, captureService).extractMotionPhysics({
    action: 'none', sampleWindowMs: 250,
  });
  assert.equal(captures, 3);
  const temporal = profile.temporalEvidence!;
  assert.equal(temporal.clock, 'HOST_WALL_CLOCK_MS');
  assert.equal(temporal.requestedSampleWindowMs, 250);
  assert.equal(temporal.appliedSampleWindowMs, 250);
  assert.equal(temporal.observedSamplingDurationMs, profile.durationMs);
  assert.equal(temporal.settledState, 'NOT_VERIFIED');
  assert.equal(temporal.interaction, undefined);
  assert.deepEqual(temporal.captures.map(item => item.stage), ['BASELINE', 'INTERMEDIATE', 'LAST']);
  assert.equal(temporal.pixelDifferences.length, captures);
  assert.equal(temporal.captures[0].rawCaptureStartedOffsetMs, undefined);
  return profile;
}

test('motion timeline separates gesture dispatch, delayed capture and applied scheduling window', async () => {
  const buffer = frameBuffer();
  const bridge = { resolveActiveSerial: async () => 'timeline-device' } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => {
    const captureStartedAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    const captureCompletedAt = Date.now();
    return {
      buffer, base64: '', width: 100, height: 100, scale: 1, orientation: 'portrait',
      aspectRatio: 1, byteLength: buffer.length, latencyMs: 200, timestamp: Date.now(),
      captureStartedAt, captureCompletedAt,
    };
  };
  let contacts = 0;
  const touch = {
    normalizePoint: async (x: number, y: number) => ({ x, y }),
    tap: async () => { contacts++; await new Promise(resolve => setTimeout(resolve, 5)); },
  } as unknown as import('../touch/touch-engine.js').TouchEngine;
  const profile = await new MotionPhysicsEngine(bridge, captureService, touch).extractMotionPhysics({
    action: 'tap', x: 50, y: 50, sampleWindowMs: 1,
  });
  const evidence = profile.temporalEvidence!;
  assert.equal(contacts, 1);
  assert.equal(evidence.requestedSampleWindowMs, 1);
  assert.equal(evidence.appliedSampleWindowMs, 250);
  assert.ok(evidence.observedSamplingDurationMs > evidence.appliedSampleWindowMs);
  assert.ok(evidence.interaction!.startedOffsetMs >= evidence.captures[0].responseCompletedOffsetMs);
  assert.ok(evidence.interaction!.completedOffsetMs >= evidence.interaction!.startedOffsetMs);
  assert.ok(evidence.captures[1].requestStartedOffsetMs >= evidence.interaction!.completedOffsetMs);
  for (const capture of evidence.captures) {
    assert.ok(capture.rawCaptureStartedOffsetMs! >= capture.requestStartedOffsetMs);
    assert.ok(capture.rawCaptureCompletedOffsetMs! >= capture.rawCaptureStartedOffsetMs!);
    assert.ok(capture.responseCompletedOffsetMs >= capture.rawCaptureCompletedOffsetMs!);
  }
  assert.equal(evidence.classification, 'NO_CHANGE_SAMPLED');
  assert.equal(evidence.settledState, 'NOT_VERIFIED');
});

test('motion engine rejects nonfinite sampling requests before device access', async () => {
  const engine = new MotionPhysicsEngine({} as AdbBridge);
  for (const sampleWindowMs of [NaN, Infinity, -Infinity]) {
    await assert.rejects(() => engine.extractMotionPhysics({ sampleWindowMs }), /must be finite/);
  }
});

test('motion trace preserves raw endpoint difference and empirical classification', async () => {
  const baseline = frameBuffer();
  const changed = PNG.sync.read(baseline);
  for (let index = 0; index < changed.data.length; index += 4) {
    changed.data[index] = 0;
    changed.data[index + 1] = 0;
    changed.data[index + 2] = 0;
  }
  const profile = await profileMotionFrames([baseline, baseline, PNG.sync.write(changed)]);
  assert.equal(profile.temporalEvidence?.classification, 'CHANGE_SAMPLED');
  assert.deepEqual(profile.temporalEvidence?.pixelDifferences.map(item => item.changedPixelPercent), [0, 0, 100]);
  assert.match(profile.summary, /peak pixel change 100\.00%/);
  assert.match(profile.summary, /final pixel change 100\.00%/);
});

for (const scenario of ['full', 'scaled', 'crop', 'deduplicated'] as const) {
  test(`capture response reports payload evidence without invented token costs (${scenario})`, async () => {
    const buffer = frameBuffer();
    const frame = {
      buffer, base64: buffer.toString('base64'), width: 100, height: 100,
      scale: scenario === 'scaled' ? 0.5 : 1,
      originalWidth: scenario === 'scaled' ? 200 : undefined,
      originalHeight: scenario === 'scaled' ? 200 : undefined,
      orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
      latencyMs: 5, timestamp: 0,
    };
    const ctx = {
      bridge: {
        resolveActiveSerial: async () => 'capture-fixture',
        getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
      },
      resolveTargetPackage: () => 'com.example.audit',
      lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
      captureService: {
        captureFrame: async () => frame,
        captureRegion: async () => ({
          ...frame, region: { x: 10, y: 20, width: 100, height: 100 },
          screenWidth: 1000, screenHeight: 2000,
        }),
      },
    } as unknown as ServerContext;
    const args = scenario === 'crop'
      ? { x: 10, y: 20, width: 100, height: 100 }
      : scenario === 'scaled' ? { scale: 0.5 } : {};
    if (scenario === 'deduplicated') {
      const first = await handleVisionTool(ctx, 'devgen_capture_screen', args);
      assert.ok(first?.content.some(item => item.type === 'image'));
    }
    const result = await handleVisionTool(ctx, 'devgen_capture_screen', args);
    assert.ok(result);
    assert.equal(result.content.filter(item => item.type === 'image').length,
      scenario === 'deduplicated' ? 0 : 1);
    const text = result.content.map(item => item.text ?? '').join('\n');
    if (scenario === 'deduplicated') assert.match(text, /payload omitted/i);
    else assert.match(text, /100x100/);
    assert.doesNotMatch(text, /\d[\d,.]*\s*(?:multimodal\s+)?tokens\b|\d[\d,.]*%[^\n]*token savings/i,
      'Image dimensions and payload deduplication do not measure client/model token costs');
  });
}

test('capture states a default resolution cap while an explicit resolution stays the caller choice', async () => {
  const buffer = frameBuffer();
  const seen: Array<{ scale?: number; maxDimension?: number }> = [];
  const frame = {
    buffer, base64: buffer.toString('base64'), width: 1440, height: 900, scale: 0.5,
    originalWidth: 2880, originalHeight: 1800,
    orientation: 'landscape', aspectRatio: 1.6, byteLength: buffer.length,
    latencyMs: 5, timestamp: 0,
  };
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'cap-fixture',
      getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
    },
    resolveTargetPackage: () => 'com.example.audit',
    lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
    captureService: {
      captureFrame: async (options: { scale?: number; maxDimension?: number }) => { seen.push(options); return frame; },
      captureRegion: async () => ({
        ...frame, region: { x: 0, y: 0, width: 1, height: 1 }, screenWidth: 1, screenHeight: 1,
      }),
    },
  } as unknown as ServerContext;

  const uncapped = await handleVisionTool(ctx, 'devgen_capture_screen', {});
  await handleVisionTool(ctx, 'devgen_capture_screen', { scale: 1 });
  await handleVisionTool(ctx, 'devgen_capture_screen', { maxDimension: 4000 });

  assert.equal(seen[0]?.maxDimension, 1440,
    'A capture that states no resolution is capped so a high-density still is not multi-megabyte');
  assert.equal(seen[1]?.maxDimension, undefined, 'An explicit scale states the caller resolution and is never capped');
  assert.equal(seen[1]?.scale, 1, 'scale: 1 must reach the capture service as the caller wrote it');
  assert.equal(seen[2]?.maxDimension, 4000, 'An explicit maxDimension is used as given');

  assert.ok(uncapped);
  const text = uncapped.content.map(item => item.text ?? '').join('\n');
  assert.match(text, /Scaled from 2880x1800 to 1440x900/,
    'The applied default must be disclosed in the response rather than applied silently');
});

for (const scenario of ['unreadable-before', 'unreadable-after', 'dimension-change', 'unchanged'] as const) {
  test(`layout shift inspection does not certify stability from unavailable optical evidence (${scenario})`, async () => {
    const xml = '<hierarchy><node package="com.example.audit" class="android.view.View" bounds="[0,0][100,100]" /></hierarchy>';
    const context: ScreenContext = {
      xml, foregroundPackage: 'com.example.audit', treePackage: 'com.example.audit',
      foregroundActivity: 'MainActivity', consistent: true,
    };
    const invalid = Buffer.alloc(32, 0xff);
    const resized = new PNG({ width: 120, height: 100 });
    resized.data.fill(255);
    const frames = [
      scenario === 'unreadable-before' ? invalid : frameBuffer(),
      scenario === 'unreadable-after' ? invalid
        : scenario === 'dimension-change' ? PNG.sync.write(resized) : frameBuffer(),
    ];
    const bridge = {
      resolveActiveSerial: async () => 'layout-fixture',
      dumpUiHierarchy: async () => xml,
      readScreenContext: async () => context,
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    } as unknown as AdbBridge;
    const captureService = new ScreenCaptureService(bridge);
    let captures = 0;
    captureService.captureFrame = async () => {
      const buffer = frames[captures++];
      assert.ok(buffer, 'Layout inspection requires exactly two optical captures');
      return {
        buffer, base64: '', width: 100, height: 100, scale: 1,
        orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
        latencyMs: 0, timestamp: Date.now(),
      };
    };
    const tracker = new MotionTracker(bridge, captureService);
    const ctx = {
      bridge, motionTracker: tracker,
      resolveTargetPackage: () => 'com.example.audit',
      getSettledFreshness: () => undefined,
    } as unknown as ServerContext;

    const result = await handleVisionTool(ctx, 'devgen_inspect_screen', {
      trackLayoutShift: true, sampleWindowMs: 50,
    });
    assert.ok(result);
    const text = result.content.map(item => item.text ?? '').join('\n');
    assert.equal(captures, 2);
    assert.match(text, /Layout Shift Radar:/);
    assert.doesNotMatch(text, /Screen layout is stable/);
    if (scenario === 'unchanged') {
      assert.doesNotMatch(text, /Could not measure layout shift/);
      assert.match(text, /No displacement meeting the detection thresholds/);
      assert.match(text, /Stability between observations is not verified/);
    } else {
      assert.match(text, /Could not measure layout shift: Optical layout-shift measurement unavailable/);
      const reason = scenario === 'dimension-change'
        ? 'frame dimensions differ (100x100 vs 120x100)'
        : `${scenario === 'unreadable-before' ? 'before' : 'after'} PNG could not be decoded`;
      assert.ok(text.includes(reason));
    }
  });
}

for (const invalidStage of ['baseline', 'intermediate', 'final'] as const) {
  test(`motion profiling rejects unreadable PNG evidence instead of reporting no change (${invalidStage})`, async () => {
    const valid = frameBuffer();
    const stages = ['baseline', 'intermediate', 'final'] as const;
    const frames = stages.map(stage => stage === invalidStage
      ? Buffer.alloc(32, 0xff)
      : valid);

    await assert.rejects(() => profileMotionFrames(frames),
      { message: `Motion profiling unavailable: ${invalidStage} PNG could not be decoded.` },
      'Unreadable frame evidence must not produce a motion classification');
  });
}

for (const transientChange of [false, true]) {
  test(`motion profiling retains intermediate evidence when endpoints match (transientChange=${transientChange})`, async () => {
    const baseline = frameBuffer();
    const changedPng = PNG.sync.read(baseline);
    for (let index = 0; index < changedPng.data.length; index += 4) {
      changedPng.data[index] = 0;
      changedPng.data[index + 1] = 0;
      changedPng.data[index + 2] = 0;
    }
    const intermediate = transientChange ? PNG.sync.write(changedPng) : baseline;
    const frames = [baseline, intermediate, baseline];
    const profile = await profileMotionFrames(frames);
    assert.equal(profile.sampledFrames, 1);
    if (transientChange) {
      assert.ok(profile.samplePoints.some(point => (point.pixelDeviation ?? 0) > 0),
        'The profile must retain the measured intermediate pixel change');
      assert.equal(profile.temporalEvidence?.classification, 'CHANGE_SAMPLED');
      assert.equal(profile.samplePoints.length, 3);
      assert.equal(profile.samplePoints[1].pixelDeviation, 100);
      assert.equal(profile.samplePoints[2].pixelDeviation, 0);
      assert.match(profile.summary, /peak pixel change 100\.00%/);
      assert.match(profile.summary, /final pixel change 0\.00%/);
      assert.match(profile.summary, /settledState: NOT_VERIFIED/);
    } else {
      assert.equal(profile.temporalEvidence?.classification, 'NO_CHANGE_SAMPLED');
      assert.ok(profile.samplePoints.every(point => (point.pixelDeviation ?? 0) === 0));
    }
  });
}

async function motionHandlerFixture(scenario: 'consistent' | 'inconsistent' | 'unsettled' = 'consistent') {
  const profile: MotionPhysicsProfile = {
    durationMs: 100, sampledFrames: 1,
    sampleWindowMs: 250,
    summary: 'Synthetic motion reading without capture-window screen provenance',
    samplePoints: [
      { timestampMs: 0, pixelDeviation: 0 },
      { timestampMs: 50, pixelDeviation: 25 },
      { timestampMs: 100 },
    ],
  };
  const context: ScreenContext = {
    xml: node('Post screen'), foregroundPackage: 'com.example.audit',
    foregroundActivity: 'PostActivity',
    treePackage: scenario === 'inconsistent' ? 'com.example.other' : 'com.example.audit',
    consistent: scenario !== 'inconsistent', settled: scenario !== 'unsettled',
  };
  const writes: string[] = [];
  let extractions = 0;
  const ctx = {
    motionPhysicsEngine: {
      extractMotionPhysics: async () => {
        extractions++;
        return profile;
      },
    },
    bridge: {
      resolveActiveSerial: async () => 'motion-handler-fixture',
      readScreenContext: async () => context,
    },
  } as unknown as ServerContext;
  const result = await handleMotionTool(ctx, 'devgen_extract_motion_physics', { action: 'none' });
  assert.ok(result);
  assert.deepEqual(result.structuredContent?.evidenceBoundary, {
    evidenceKind: 'PIXEL_CHANGE_TIMELINE', screenAssociation: 'NOT_VERIFIED',
    buildFreshness: 'NOT_VERIFIED', originalAnimationParameters: 'NOT_RECOVERED',
    finalFrameSettlement: 'NOT_VERIFIED', visualBehavioralParity: 'NOT_VERIFIED',
  });
  const text = result.content.find(item => item.type === 'text')?.text;
  assert.equal(typeof text, 'string');
  assert.equal(extractions, 1);
  return { text: text!, writes, profile, structuredContent: result.structuredContent };
}

test('motion handler labels changed-pixel percentage rather than displacement in pixels', async () => {
  const { text, structuredContent } = await motionHandlerFixture();
  const summary = (structuredContent as { samplePointsSummary?: string[] })?.samplePointsSummary ?? text.split('\n');
  const sample = summary.find(line => line.includes('50ms:'));
  assert.ok(sample);
  assert.match(sample, /(?:changed pixels|pixel difference|pixel deviation)[^\n]*25(?:\.0+)?%/i);
  assert.doesNotMatch(sample, /25(?:\.0+)?px/);
});

test('motion handler distinguishes missing deviation from measured zero', async () => {
  const { text, structuredContent } = await motionHandlerFixture();
  const summary = (structuredContent as { samplePointsSummary?: string[] })?.samplePointsSummary ?? text.split('\n');
  const missing = summary.find(line => line.includes('100ms:'));
  const measuredZero = summary.find(line => /(?:^|\s|•\s*)0ms:/.test(line));
  assert.ok(missing);
  assert.ok(measuredZero);
  assert.match(missing, /unavailable|not measured|unknown/i);
  assert.doesNotMatch(measuredZero, /unavailable|not measured|unknown/i);
  assert.match(measuredZero, /0(?:\.0+)?%/);
});

for (const scenario of ['inconsistent', 'unsettled', 'consistent'] as const) {
  test(`motion handler does not persist unverified screen association (${scenario})`, async () => {
    const { text, writes } = await motionHandlerFixture(scenario);
    assert.deepEqual(writes, [], scenario === 'consistent'
      ? 'A consistent post-read alone does not establish capture-window screen provenance'
      : 'Unconfirmed post-context must not persist state');
    assert.match(text, /(?:screen|association|provenance)[^\n]*(?:unconfirmed|unverified|unavailable|not verified)/i);
  });
}

test('motion handler retains returned measurements when screen provenance is absent', async () => {
  const { text, profile, structuredContent } = await motionHandlerFixture();
  assert.ok(text.includes(profile.summary));
  assert.equal((structuredContent as Record<string, unknown>).confidenceSummary, undefined);
  assert.match(text, /Sampling: 1 intermediate frame \(requested 250ms, applied 250ms; settledState: NOT_VERIFIED\)/);
  assert.match(text, /Provenance: classification=NOT_REPORTED \| clock=HOST_WALL_CLOCK_MS/);
  assert.match(text, /baseline 0ms is a compatibility convention/);
  assert.doesNotMatch(text, /\bundefined\b/);
  assert.doesNotMatch(text, /FLAG_SECURE/);
  for (const timestamp of [0, 50, 100]) assert.ok(text.includes(`${timestamp}ms:`));
  assert.equal(profile.samplePoints[1].pixelDeviation, 25);
  assert.equal(profile.samplePoints[2].pixelDeviation, undefined);
});

test('motion engine reports raw zero pixel change and NOT_VERIFIED settled state for a static frame', async () => {
  const baseline = frameBuffer();
  const profile = await profileMotionFrames([baseline, baseline, baseline]);
  assert.equal(profile.sampledFrames, 1);
  assert.equal(profile.temporalEvidence?.classification, 'NO_CHANGE_SAMPLED');
  assert.equal(profile.temporalEvidence?.settledState, 'NOT_VERIFIED');
  assert.equal(profile.samplePoints.length, 3);
  assert.ok(profile.samplePoints.every(point => point.pixelDeviation === 0));
  assert.match(profile.summary, /peak pixel change 0\.00%/);
  assert.match(profile.summary, /final pixel change 0\.00%/);
  assert.match(profile.summary, /settledState: NOT_VERIFIED/);
});

test('motion handler distinguishes requested, applied, and actual elapsed durations across 0, 1, and 3 frames', async () => {
  const cases = [
    { sampledFrames: 0, expected: /Sampling: 0 intermediate frames \(requested 400ms, applied 400ms, actual elapsed 1573ms; settledState: NOT_VERIFIED\)/ },
    { sampledFrames: 1, expected: /Sampling: 1 intermediate frame \(requested 400ms, applied 400ms, actual elapsed 1573ms; settledState: NOT_VERIFIED\)/ },
    { sampledFrames: 3, expected: /Sampling: 3 intermediate frames \(requested 400ms, applied 400ms, actual elapsed 1573ms; settledState: NOT_VERIFIED\)/ },
  ] as const;

  for (const c of cases) {
    const profile: MotionPhysicsProfile = {
      durationMs: 1573,
      sampledFrames: c.sampledFrames,
      sampleWindowMs: 400,
      summary: 'Synthetic profile',
      samplePoints: [{ timestampMs: 0, pixelDeviation: 0 }],
      temporalEvidence: {
        clock: 'HOST_WALL_CLOCK_MS',
        originAt: 0,
        requestedSampleWindowMs: 400,
        appliedSampleWindowMs: 400,
        samplingStartedOffsetMs: 0,
        observedSamplingDurationMs: 1573,
        action: 'none',
        captures: [],
        pixelDifferences: [],
        classification: 'NO_CHANGE_SAMPLED',
        settledState: 'NOT_VERIFIED',
        limitations: [],
      },
    };
    const ctx = {
      motionPhysicsEngine: { extractMotionPhysics: async () => profile },
      bridge: { resolveActiveSerial: async () => 'duration-fixture' },
    } as unknown as ServerContext;
    const result = await handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', { action: 'none', sampleWindowMs: 400 });
    assert.ok(result);
    const text = result.content.find(item => item.type === 'text')?.text ?? '';
    assert.match(text, c.expected);
  }
});

test('motion engine captures multiple intermediate frames and preserves measured duration and pixel diffs', async () => {
  const baseline = frameBuffer();
  const bridge = { resolveActiveSerial: async () => 'multi-frame-fixture' } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => ({
    buffer: baseline, base64: '', width: 100, height: 100, scale: 1,
    orientation: 'portrait', aspectRatio: 1, byteLength: baseline.length,
    latencyMs: 25, timestamp: Date.now(),
  });
  const profile = await new MotionPhysicsEngine(bridge, captureService).extractMotionPhysics({
    action: 'none', sampleWindowMs: 250,
  });
  assert.ok(profile.sampledFrames >= 2, `Expected multiple intermediate frames, got ${profile.sampledFrames}`);
  assert.equal(profile.samplePoints.length, profile.sampledFrames + 2);
  assert.equal(profile.temporalEvidence?.pixelDifferences.length, profile.sampledFrames + 2);
  assert.equal(profile.temporalEvidence?.observedSamplingDurationMs, profile.durationMs);
  assert.equal(profile.temporalEvidence?.classification, 'NO_CHANGE_SAMPLED');
  assert.ok(profile.durationMs >= profile.sampleWindowMs);
});

function solidFrameBuffer(r: number, g: number, b: number, width = 100, height = 100): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test('extract_motion_physics flags blank/FLAG_SECURE frames, emits warning only when blank, and keeps text provenance compact', async () => {
  const black = blackFrameBuffer();
  const lit = frameBuffer();

  const runWithBuffer = async (buf: Buffer) => {
    const bridge = {
      resolveActiveSerial: async () => 'motion-blank-fixture',
      captureRawFrame: async () => ({ buffer: buf, latencyMs: 200 }),
    } as unknown as AdbBridge;
    const captureService = new ScreenCaptureService(bridge);
    const engine = new MotionPhysicsEngine(bridge, captureService);
    const ctx = {
      motionPhysicsEngine: engine,
      bridge,
    } as unknown as ServerContext;
    const result = await handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', {
      action: 'none',
      sampleWindowMs: 250,
    });
    assert.ok(result);
    const text = result.content.find((item) => item.type === 'text')?.text ?? '';
    const profile = (result.structuredContent as { profile: MotionPhysicsProfile }).profile;
    return { text, profile };
  };

  const blankRun = await runWithBuffer(black);
  assert.equal(blankRun.profile.temporalEvidence?.blankFrameCount, blankRun.profile.temporalEvidence?.captures.length);
  assert.ok(blankRun.profile.temporalEvidence?.captures.every((c) => c.isBlank === true));
  assert.match(blankRun.profile.summary, /1 intermediate frame/);
  assert.match(blankRun.profile.summary, /blankFrames: 3/);
  assert.match(blankRun.text, /Sampling: 1 intermediate frame/);
  assert.match(blankRun.text, /Provenance: classification=NO_CHANGE_SAMPLED \| clock=HOST_WALL_CLOCK_MS/);
  assert.match(blankRun.text, /baseline 0ms is a compatibility convention/);
  assert.match(blankRun.text, /FLAG_SECURE/);
  assert.match(blankRun.text, /3 capture\(s\) flagged/);
  assert.doesNotMatch(blankRun.text, /\bundefined\b/);

  const litRun = await runWithBuffer(lit);
  assert.equal(litRun.profile.temporalEvidence?.blankFrameCount, 0);
  assert.ok(litRun.profile.temporalEvidence?.captures.every((c) => c.isBlank === false));
  assert.doesNotMatch(litRun.profile.summary, /blankFrames:/);
  assert.doesNotMatch(litRun.text, /FLAG_SECURE/);
  assert.match(litRun.text, /Provenance: classification=NO_CHANGE_SAMPLED \| clock=HOST_WALL_CLOCK_MS/);
  assert.doesNotMatch(litRun.text, /\bundefined\b/);
});

test('extract_motion_physics decodes each unique native frame once and short-circuits identical frames', async () => {
  const framesUnique = [
    solidFrameBuffer(10, 20, 30),
    solidFrameBuffer(100, 120, 140),
    solidFrameBuffer(200, 210, 220),
  ];
  const framesIdentical = [framesUnique[0], framesUnique[0], framesUnique[0]];

  const runDecodeCount = async (frames: Buffer[]) => {
    let idx = 0;
    const bridge = {
      resolveActiveSerial: async () => 'decode-count-fixture',
      captureRawFrame: async () => ({ buffer: frames[idx++], latencyMs: 200 }),
    } as unknown as AdbBridge;
    const captureService = new ScreenCaptureService(bridge);
    const engine = new MotionPhysicsEngine(bridge, captureService);

    const origRead = PNG.sync.read;
    let decodeCount = 0;
    PNG.sync.read = ((buf: Buffer, opts?: unknown) => {
      decodeCount++;
      return origRead.call(PNG.sync, buf, opts as never);
    }) as typeof PNG.sync.read;
    try {
      const profile = await engine.extractMotionPhysics({ action: 'none', sampleWindowMs: 250 });
      return { decodeCount, profile };
    } finally {
      PNG.sync.read = origRead;
    }
  };

  const uniqueRes = await runDecodeCount(framesUnique);
  assert.equal(uniqueRes.decodeCount, 3, `Expected 3 single-pass decodes for 3 unique frames, got ${uniqueRes.decodeCount}`);
  assert.equal(uniqueRes.profile.temporalEvidence?.classification, 'CHANGE_SAMPLED');

  const identicalRes = await runDecodeCount(framesIdentical);
  assert.equal(identicalRes.decodeCount, 1, `Expected 1 decode for 3 identical frames, got ${identicalRes.decodeCount}`);
  assert.equal(identicalRes.profile.temporalEvidence?.classification, 'NO_CHANGE_SAMPLED');
});

test('extract_motion_physics aligns samplePoints and pixelDifferences precision while evaluating threshold unrounded', async () => {
  // Flip 1 pixel on a 200x100 frame = 0.005% to ensure 3-decimal consistency (not rounded away to 0),
  // and 21 pixels = 0.105% (> 0.1% threshold).
  const wideBase = solidFrameBuffer(10, 10, 10, 200, 100);
  const wideOnePx = PNG.sync.read(wideBase);
  wideOnePx.data[0] = 250;
  wideOnePx.data[1] = 250;
  wideOnePx.data[2] = 250;
  const wideChanged = PNG.sync.read(wideBase);
  for (let p = 0; p < 21; p++) {
    wideChanged.data[p * 4] = 250;
    wideChanged.data[p * 4 + 1] = 250;
    wideChanged.data[p * 4 + 2] = 250;
  }
  const profile = await profileMotionFrames([wideBase, PNG.sync.write(wideOnePx), PNG.sync.write(wideChanged)]);
  assert.equal(profile.samplePoints[1].pixelDeviation, 0.005);
  assert.equal(profile.temporalEvidence?.pixelDifferences[1].changedPixelPercent, 0.005);
  assert.equal(profile.samplePoints[2].pixelDeviation, 0.105);
  assert.equal(profile.temporalEvidence?.pixelDifferences[2].changedPixelPercent, 0.105);
  assert.equal(profile.temporalEvidence?.classification, 'CHANGE_SAMPLED');
});

test('extract_motion_physics rejects invalid swipeDirection in both handler and engine before dispatching', async () => {
  let swipes = 0;
  const touch = {
    normalizePoint: async (x: number, y: number) => ({ x, y }),
    swipe: async () => { swipes++; },
  } as unknown as import('../touch/touch-engine.js').TouchEngine;
  const bridge = { resolveActiveSerial: async () => 'dir-fixture' } as unknown as AdbBridge;
  const engine = new MotionPhysicsEngine(bridge, new ScreenCaptureService(bridge), touch);

  await assert.rejects(
    () => engine.extractMotionPhysics({
      action: 'swipe',
      x: 50,
      y: 50,
      swipeDirection: 'diagonal' as unknown as 'up',
    }),
    /Invalid swipeDirection/
  );

  const ctx = {
    motionPhysicsEngine: engine,
    bridge,
  } as unknown as ServerContext;
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', {
      action: 'swipe',
      x: 50,
      y: 50,
      swipeDirection: 'diagonal',
    }),
    /Invalid swipeDirection/
  );
  assert.equal(swipes, 0);
});

test('extract_motion_physics clamps backward host clock jumps so elapsed deltas stay monotonic and non-negative', async () => {
  const buf = frameBuffer();
  const bridge = {
    resolveActiveSerial: async () => 'clock-jump-fixture',
    captureRawFrame: async () => ({ buffer: buf, latencyMs: 200 }),
  } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  const engine = new MotionPhysicsEngine(bridge, captureService);

  const origNow = Date.now;
  let fakeNow = 1_000_000;
  let call = 0;
  Date.now = () => {
    call++;
    // Jump clock backward mid-run after sampling begins
    if (call >= 8 && call <= 12) {
      return fakeNow - 5000;
    }
    fakeNow += 5;
    return fakeNow;
  };
  try {
    const profile = await engine.extractMotionPhysics({ action: 'none', sampleWindowMs: 250 });
    assert.ok(profile.durationMs >= 0, `Expected non-negative durationMs, got ${profile.durationMs}`);
    for (let i = 0; i < profile.samplePoints.length; i++) {
      assert.ok(profile.samplePoints[i].timestampMs >= 0);
      if (i > 0) {
        assert.ok(profile.samplePoints[i].timestampMs >= profile.samplePoints[i - 1].timestampMs);
      }
    }
    assert.ok((profile.temporalEvidence?.observedSamplingDurationMs ?? -1) >= 0);
  } finally {
    Date.now = origNow;
  }
});

function blackFrameBuffer(width = 100, height = 100): Buffer {
  const png = new PNG({ width, height });
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}

test('capture_screen reports isBlank, factual notice, and timing/payload evidence on blank, nonblank, and deduplicated frames', async () => {
  const black = blackFrameBuffer();
  const lit = frameBuffer();
  let activeBuffer = black;
  const seenOptions: Array<{ checkBlank?: boolean }> = [];
  const bridge = {
    resolveActiveSerial: async () => 'blank-evidence-fixture',
    captureRawFrame: async () => ({ buffer: activeBuffer, latencyMs: 12 }),
    getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
  } as unknown as AdbBridge;
  const realCapture = new ScreenCaptureService(bridge);
  const wrappedCapture = {
    captureFrame: async (opts: { serial?: string; scale?: number; maxDimension?: number; checkBlank?: boolean }) => {
      seenOptions.push({ checkBlank: opts.checkBlank });
      return realCapture.captureFrame(opts);
    },
    captureRegion: realCapture.captureRegion.bind(realCapture),
  };
  const ctx = {
    bridge,
    captureService: wrappedCapture,
    resolveTargetPackage: () => 'com.example.audit',
    lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
  } as unknown as ServerContext;

  const firstBlank = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {});
  assert.ok(firstBlank);
  assert.equal(seenOptions[0]?.checkBlank, true);
  const scFirst = firstBlank.structuredContent as Record<string, unknown>;
  assert.equal(scFirst.isIdentical, false);
  assert.equal(scFirst.isBlank, true);
  assert.equal(scFirst.latencyMs, 12);
  assert.equal(scFirst.byteLength, black.length);
  assert.equal(typeof scFirst.capturedAt, 'number');
  assert.ok((scFirst.capturedAt as number) > 0);
  const firstText = firstBlank.content.map(item => item.text ?? '').join('\n');
  assert.match(firstText, /Blank\/black frame detected.*FLAG_SECURE/);

  // Deduplicated second call on the same blank frame must preserve latencyMs, capturedAt, byteLength, and isBlank
  const dedupBlank = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {});
  assert.ok(dedupBlank);
  const scDedup = dedupBlank.structuredContent as Record<string, unknown>;
  assert.equal(scDedup.isIdentical, true);
  assert.equal(scDedup.isBlank, true);
  assert.equal(scDedup.latencyMs, 12);
  assert.equal(scDedup.byteLength, black.length);
  assert.equal(typeof scDedup.capturedAt, 'number');
  assert.ok((scDedup.capturedAt as number) > 0);
  const dedupText = dedupBlank.content.map(item => item.text ?? '').join('\n');
  assert.match(dedupText, /Blank\/black frame detected.*FLAG_SECURE/);

  // Non-black frame must report isBlank: false without the blank notice
  activeBuffer = lit;
  const nonBlank = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {});
  assert.ok(nonBlank);
  const scLit = nonBlank.structuredContent as Record<string, unknown>;
  assert.equal(scLit.isIdentical, false);
  assert.equal(scLit.isBlank, false);
  assert.equal(scLit.byteLength, lit.length);
  assert.equal(scLit.latencyMs, 12);
  assert.equal(typeof scLit.capturedAt, 'number');
  const litText = nonBlank.content.map(item => item.text ?? '').join('\n');
  assert.doesNotMatch(litText, /Blank\/black frame detected/);
});

test('capture_screen regional crop returns clamped region, screen dimensions, isBlank, and timing/payload evidence', async () => {
  const mixed = new PNG({ width: 100, height: 80 });
  mixed.data.fill(255);
  // Make the bottom-right corner [60,50][100,80] purely black to simulate a secure/blank sub-region
  for (let y = 50; y < 80; y++) {
    for (let x = 60; x < 100; x++) {
      const idx = (y * 100 + x) * 4;
      mixed.data[idx] = 0;
      mixed.data[idx + 1] = 0;
      mixed.data[idx + 2] = 0;
      mixed.data[idx + 3] = 255;
    }
  }
  const mixedBuffer = PNG.sync.write(mixed);
  const bridge = {
    resolveActiveSerial: async () => 'crop-evidence-fixture',
    captureRawFrame: async () => ({ buffer: mixedBuffer, latencyMs: 7 }),
    getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
  } as unknown as AdbBridge;
  const ctx = {
    bridge,
    captureService: new ScreenCaptureService(bridge),
    resolveTargetPackage: () => 'com.example.audit',
    lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
  } as unknown as ServerContext;

  // Request extends beyond the 100x80 screen bounds
  const blankCrop = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {
    x: 60, y: 50, width: 120, height: 100,
  });
  assert.ok(blankCrop);
  const sc = blankCrop.structuredContent as Record<string, unknown>;
  assert.equal(sc.isRegionalCrop, true);
  assert.deepEqual(sc.crop, { x: 60, y: 50, width: 40, height: 30 });
  assert.deepEqual(sc.requestedCrop, { x: 60, y: 50, width: 120, height: 100 });
  assert.equal(sc.width, 40);
  assert.equal(sc.height, 30);
  assert.equal(sc.screenWidth, 100);
  assert.equal(sc.screenHeight, 80);
  assert.equal(sc.isBlank, true);
  assert.equal(typeof sc.byteLength, 'number');
  assert.ok((sc.byteLength as number) > 0);
  assert.equal(typeof sc.latencyMs, 'number');
  assert.ok((sc.latencyMs as number) >= 7);
  assert.equal(typeof sc.capturedAt, 'number');
  const cropText = blankCrop.content.map(item => item.text ?? '').join('\n');
  assert.match(cropText, /\[60,50\]\[100,80\] \(40x30 px/);
  assert.match(cropText, /Blank\/black frame detected.*FLAG_SECURE/);

  // Non-blank sub-region reports isBlank: false without notice
  const litCrop = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {
    x: 0, y: 0, width: 40, height: 30,
  });
  assert.ok(litCrop);
  const scLit = litCrop.structuredContent as Record<string, unknown>;
  assert.equal(scLit.isBlank, false);
  assert.deepEqual(scLit.crop, { x: 0, y: 0, width: 40, height: 30 });
  assert.equal(scLit.screenWidth, 100);
  assert.equal(scLit.screenHeight, 80);
  const litCropText = litCrop.content.map(item => item.text ?? '').join('\n');
  assert.doesNotMatch(litCropText, /Blank\/black frame detected/);
});

test('capture_screen pre-decode raw hash short-circuits decode/resize/blank-scan and respects force and scale changes', async () => {
  const black = blackFrameBuffer(120, 120);
  let rawLatency = 11;
  const bridge = {
    resolveActiveSerial: async () => 'predecode-fixture',
    captureRawFrame: async () => ({ buffer: black, latencyMs: rawLatency }),
    getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
  } as unknown as AdbBridge;
  const ctx = {
    bridge,
    captureService: new ScreenCaptureService(bridge),
    resolveTargetPackage: () => 'com.example.audit',
    lastScreenVisualHash: new Map(),
  } as unknown as ServerContext;

  const origRead = PNG.sync.read;
  const origWrite = PNG.sync.write;
  const origDownscale = ScreenCaptureService.downscaleBuffer;
  const origIsBlank = ScreenCaptureService.isBufferBlank;

  let readCalls = 0;
  let writeCalls = 0;
  let downscaleCalls = 0;
  let blankCalls = 0;
  const resetCounters = () => {
    readCalls = 0;
    writeCalls = 0;
    downscaleCalls = 0;
    blankCalls = 0;
  };

  PNG.sync.read = ((...args: Parameters<typeof PNG.sync.read>) => {
    readCalls++;
    return origRead(...args);
  }) as typeof PNG.sync.read;
  PNG.sync.write = ((...args: Parameters<typeof PNG.sync.write>) => {
    writeCalls++;
    return origWrite(...args);
  }) as typeof PNG.sync.write;
  ScreenCaptureService.downscaleBuffer = (...args: Parameters<typeof ScreenCaptureService.downscaleBuffer>) => {
    downscaleCalls++;
    return origDownscale(...args);
  };
  ScreenCaptureService.isBufferBlank = (...args: Parameters<typeof ScreenCaptureService.isBufferBlank>) => {
    blankCalls++;
    return origIsBlank(...args);
  };

  try {
    // 1. Cold capture executes full decode and blank scan
    resetCounters();
    const first = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {});
    assert.ok(first);
    const sc1 = first.structuredContent as Record<string, unknown>;
    assert.equal(sc1.isIdentical, false);
    assert.equal(sc1.isBlank, true);
    assert.equal(sc1.latencyMs, 11);
    assert.equal(readCalls, 1);
    assert.equal(blankCalls, 1);
    assert.ok(first.content.some(item => item.type === 'image'));

    // 2. Identical raw PNG with same effective scale short-circuits BEFORE decode/downscale/blank-scan/write
    await new Promise(resolve => setTimeout(resolve, 5));
    rawLatency = 29;
    resetCounters();
    const second = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {});
    assert.ok(second);
    const sc2 = second.structuredContent as Record<string, unknown>;
    assert.equal(sc2.isIdentical, true);
    assert.equal(sc2.visualHash, sc1.visualHash);
    assert.equal(sc2.isBlank, true);
    assert.equal(sc2.byteLength, sc1.byteLength);
    assert.equal(sc2.latencyMs, 29);
    assert.ok((sc2.capturedAt as number) > (sc1.capturedAt as number));
    assert.equal(readCalls, 0, 'Pre-decode short-circuit must skip PNG.sync.read');
    assert.equal(writeCalls, 0, 'Pre-decode short-circuit must skip PNG.sync.write');
    assert.equal(downscaleCalls, 0, 'Pre-decode short-circuit must skip downscaleBuffer');
    assert.equal(blankCalls, 0, 'Pre-decode short-circuit must skip isBufferBlank');
    assert.equal(second.content.filter(item => item.type === 'image').length, 0);
    assert.match(second.content.map(item => item.text ?? '').join('\n'), /Blank\/black frame detected.*FLAG_SECURE/);

    // 3. force: true bypasses pre-decode short-circuit and returns full image payload
    rawLatency = 17;
    resetCounters();
    const forced = await handleVisionTool(ctx, 'devgen_lite_capture_screen', { force: true });
    assert.ok(forced);
    const scForced = forced.structuredContent as Record<string, unknown>;
    assert.equal(scForced.isIdentical, false);
    assert.equal(scForced.isBlank, true);
    assert.equal(scForced.latencyMs, 17);
    assert.equal(readCalls, 1);
    assert.equal(blankCalls, 1);
    assert.equal(forced.content.filter(item => item.type === 'image').length, 1);

    // 4. Changing scale does NOT falsely short-circuit
    resetCounters();
    const rescaled = await handleVisionTool(ctx, 'devgen_lite_capture_screen', { scale: 0.5 });
    assert.ok(rescaled);
    const scScaled = rescaled.structuredContent as Record<string, unknown>;
    assert.equal(scScaled.isIdentical, false);
    assert.equal(scScaled.width, 60);
    assert.equal(scScaled.height, 60);
    assert.equal(readCalls, 1);
    assert.equal(downscaleCalls, 1);
    assert.equal(writeCalls, 1);
    assert.equal(blankCalls, 1);
    assert.equal(rescaled.content.filter(item => item.type === 'image').length, 1);

    // 5. Changing maxDimension also does NOT falsely short-circuit
    resetCounters();
    const maxDim = await handleVisionTool(ctx, 'devgen_lite_capture_screen', { maxDimension: 40 });
    assert.ok(maxDim);
    const scMaxDim = maxDim.structuredContent as Record<string, unknown>;
    assert.equal(scMaxDim.isIdentical, false);
    assert.equal(scMaxDim.width, 40);
    assert.equal(scMaxDim.height, 40);
    assert.equal(readCalls, 1);
    assert.equal(downscaleCalls, 1);
    assert.equal(writeCalls, 1);
    assert.equal(blankCalls, 1);
  } finally {
    PNG.sync.read = origRead;
    PNG.sync.write = origWrite;
    ScreenCaptureService.downscaleBuffer = origDownscale;
    ScreenCaptureService.isBufferBlank = origIsBlank;
  }
});

function coloredFrameBuffer(width: number, height: number, r: number, g: number, b: number): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test('computeRecordingSize and scaleCropToRecordingSize align safely to multiples of 16', () => {
  assert.deepEqual(computeRecordingSize(1800, 2880), { width: 1200, height: 1920 });
  assert.deepEqual(computeRecordingSize(2880, 1800), { width: 1920, height: 1200 });
  assert.deepEqual(computeRecordingSize(1080, 2400), { width: 864, height: 1920 });
  assert.deepEqual(computeRecordingSize(3200, 1440), { width: 1920, height: 864 });
  assert.deepEqual(computeRecordingSize(2880, 1800, 2880), { width: 2880, height: 1792 });
  assert.deepEqual(computeRecordingSize(240, 320), { width: 240, height: 320 });
  assert.deepEqual(computeRecordingSize(120, 120), { width: 160, height: 160 });

  assert.deepEqual(
    scaleCropToRecordingSize(
      { x: 180, y: 288, width: 900, height: 1440 },
      { width: 1800, height: 2880 },
      { width: 1792, height: 2880 }
    ),
    { x: 179, y: 288, width: 896, height: 1440 }
  );
  // Out-of-bounds crop clamps cleanly inside recording bounds
  assert.deepEqual(
    scaleCropToRecordingSize(
      { x: 1700, y: 2800, width: 500, height: 500 },
      { width: 1800, height: 2880 },
      { width: 1792, height: 2880 }
    ),
    { x: 1692, y: 2800, width: 100, height: 80 }
  );
});

test('capture_motion_reel mode=high_fps deploys DEX, records, slices, returns 1 Contact Sheet image, reports blank notice, and cleans up temp files', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(672, 720, 40, 120, 200);
  const commands: string[] = [];
  const bridge = {
    resolveActiveSerial: async () => 'slice-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      commands.push(cmd);
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') {
        return 'Physical size: 1800x2880';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        return JSON.stringify({
          status: 'ok',
          videoDurationMs: 1000,
          frameCount: 6,
          gridCols: 3,
          gridRows: 2,
          sheetWidth: 672,
          sheetHeight: 720,
          tileWidth: 224,
          tileHeight: 360,
          syncFallbackCount: 0,
          duplicateFrameCount: 0,
          frames: [
            { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 1, row: 0, col: 1, requestedMs: 200, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 2, row: 0, col: 2, requestedMs: 400, isBlank: true, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 3, row: 1, col: 0, requestedMs: 600, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 4, row: 1, col: 1, requestedMs: 800, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 5, row: 1, col: 2, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
          ],
        });
      }
      return '';
    },
    startShell: (_serial: string, cmd: string) => {
      commands.push(cmd);
      return { promise: Promise.resolve(''), terminate: () => {} };
    },
    readBinaryStream: async (_serial: string, args: string[]) => {
      assert.equal(args[0], 'exec-out');
      assert.equal(args[1], 'cat');
      assert.match(args[2], /^\/data\/local\/tmp\/devgen_reel_.*\.png$/);
      return sheetPng;
    },
  } as unknown as AdbBridge;
  const ctx = {
    bridge,
    motionTracker: new MotionTracker(bridge),
  } as unknown as ServerContext;

  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    crop: { x: 180, y: 288, width: 900, height: 1440 },
  });
  assert.ok(res);

  // Verify default high_fps args for large crop: 2s time-limit (ceil(1200/1000)), 1200x1920, 12Mbps, frameCount 12, tileMaxDim 720, scaled crop 120,192,600,960
  const recCmd = commands.find(c => c.includes('screenrecord --time-limit'));
  assert.ok(recCmd);
  assert.match(recCmd, /rm -f \/data\/local\/tmp\/devgen_clip_\*\.mp4/);
  assert.match(recCmd, /screenrecord --time-limit 2 --size 1200x1920 --bit-rate 12000000 \/data\/local\/tmp\/devgen_clip_[a-f0-9]{12}\.mp4/);
  assert.match(recCmd, /devgen_reel_.*\.pid/);
  const sliceCmd = commands.find(c => c.includes('devgen.DevGenSlice'));
  assert.ok(sliceCmd);
  assert.match(sliceCmd, /app_process \/system\/bin devgen\.DevGenSlice .* 12 720 120,192,600,960$/);

  // Verify cleanup ran for .png and .pid, while keeping cached devgen_clip_<clipId>.mp4 on success
  const cleanupCmd = commands.find(c => c.startsWith('rm -f /data/local/tmp/devgen_reel_') && !c.includes('screenrecord'));
  assert.ok(cleanupCmd);
  assert.match(cleanupCmd, /\.png \/data\/local\/tmp\/devgen_reel_.*\.pid/);
  assert.doesNotMatch(cleanupCmd, /devgen_clip_/);

  // Verify single image block and accurate structuredContent
  const images = res.content.filter(item => item.type === 'image');
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].data, sheetPng.toString('base64'));

  const sc = res.structuredContent as Record<string, unknown>;
  assert.equal(sc.mode, 'high_fps');
  assert.deepEqual(sc.recordingSize, { width: 1200, height: 1920 });
  assert.equal(sc.videoDurationMs, 1000);
  assert.equal(sc.frameCount, 6);
  assert.equal(sc.emittedImageCount, 1);
  assert.equal(sc.gridCols, 3);
  assert.equal(sc.gridRows, 2);
  assert.equal(sc.sheetWidth, 672);
  assert.equal(sc.sheetHeight, 720);
  assert.equal(sc.tileWidth, 224);
  assert.equal(sc.tileHeight, 360);
  assert.equal(sc.byteLength, sheetPng.length);
  assert.equal(typeof sc.totalDurationMs, 'number');
  assert.equal((sc.frames as unknown[]).length, 6);

  const text = res.content.find(item => item.type === 'text')?.text ?? '';
  assert.match(text, /3x2 grid/);
  assert.match(text, /1000ms video/);
  assert.match(text, /Blank\/black frame detected.*FLAG_SECURE/);
  assert.doesNotMatch(text, /OPTION_CLOSEST_SYNC|\[sync-fallback\]/);
  assert.doesNotMatch(text, /pixel-identical|\[dup\]/);
});

test('capture_motion_reel mode=high_fps clamps parameters, rejects invalid mode/crop, and cleans up on screenrecord failure', async () => {
  SliceHelper.clearDeploymentCache();
  const commands: string[] = [];
  const bridge = {
    resolveActiveSerial: async () => 'slice-err-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      commands.push(cmd);
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') {
        return 'Physical size: 1080x2400';
      }
      return '';
    },
    startShell: (_serial: string, cmd: string) => {
      commands.push(cmd);
      return {
        promise: Promise.reject(new Error('MediaCodec encoder unavailable')),
        terminate: () => {},
      };
    },
    readBinaryStream: async () => { throw new Error('Should not pull PNG after screenrecord failure'); },
  } as unknown as AdbBridge;
  const ctx = {
    bridge,
    motionTracker: new MotionTracker(bridge),
  } as unknown as ServerContext;

  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      crop: { x: -1, y: 0, width: 100, height: 100 },
    }),
    /cannot be negative/
  );
  // Default capture is already 1920px (864x1920 @ 12Mbps) -> NO redundant retry
  await assert.rejects(
    () => SliceHelper.captureContactSheet(bridge, {
      durationMs: 99999,
      frameCount: 20,
      tileMaxDim: 999,
    }),
    /screenrecord failed.*MediaCodec encoder unavailable/
  );
  const defaultRecCmds = commands.filter(c => c.includes('screenrecord --time-limit'));
  assert.equal(defaultRecCmds.length, 1);
  assert.match(defaultRecCmds[0], /--time-limit 5 --size 864x1920 --bit-rate 12000000/);

  // Explicit small manual crop (<=640px) uses native 1072x2400 @ 20Mbps first, then retries once at 864x1920 @ 10Mbps
  commands.length = 0;
  await assert.rejects(
    () => SliceHelper.captureContactSheet(bridge, {
      durationMs: 5000,
      crop: { x: 100, y: 100, width: 400, height: 400 },
    }),
    /screenrecord failed.*MediaCodec encoder unavailable/
  );
  const recCmds = commands.filter(c => c.includes('screenrecord --time-limit'));
  assert.equal(recCmds.length, 2);
  assert.match(recCmds[0], /--time-limit 5 --size 1072x2400 --bit-rate 20000000/);
  assert.match(recCmds[1], /--time-limit 5 --size 864x1920 --bit-rate 10000000/);

  // Confirm cleanup ran even after screenrecord threw (removes failed devgen_clip_<clipId>.mp4 too)
  const cleanupCmd = commands.find(c => c.startsWith('rm -f /data/local/tmp/devgen_clip_') && !c.includes('screenrecord'));
  assert.ok(cleanupCmd);
  assert.match(cleanupCmd, /devgen_clip_[a-f0-9]{12}\.mp4 \/data\/local\/tmp\/devgen_reel_.*\.png \/data\/local\/tmp\/devgen_reel_.*\.pid/);
});

test('capture_motion_reel mode=high_fps supports intervalMs, fps/physicalSize metadata, and multi-sheet PNG image blocks', async () => {
  SliceHelper.clearDeploymentCache();
  const sheet0 = coloredFrameBuffer(240, 240, 10, 40, 80);
  const sheet1 = coloredFrameBuffer(240, 240, 80, 40, 10);
  let sliceCmd = '';
  const pulledPaths: string[] = [];

  const bridge = {
    resolveActiveSerial: async () => 'hifps-multisheet-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd.includes('dumpsys window displays')) {
        return '    cur=2880x1800 app=2880x1800 rng=1800x1800-2880x2880';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        sliceCmd = cmd;
        return JSON.stringify({
          status: 'ok',
          videoDurationMs: 1200,
          fps: 60.0,
          frameCount: 12,
          sheetCount: 2,
          gridCols: 3,
          gridRows: 3,
          sheetWidth: 1440,
          sheetHeight: 900,
          tileWidth: 480,
          tileHeight: 300,
          effectiveIntervalMs: 50,
          activeWindowStartMs: 120,
          activeWindowEndMs: 670,
          effectiveCrop: { x: 100, y: 80, width: 900, height: 600 },
          syncFallbackCount: 0,
          duplicateFrameCount: 0,
          sheets: [
            { index: 0, path: '/data/local/tmp/devgen_reel_ms_0.png', gridCols: 3, gridRows: 3, sheetWidth: 1440, sheetHeight: 900, frameStart: 0, frameCount: 9 },
            { index: 1, path: '/data/local/tmp/devgen_reel_ms_1.png', gridCols: 2, gridRows: 2, sheetWidth: 960, sheetHeight: 600, frameStart: 9, frameCount: 3 },
          ],
          frames: Array.from({ length: 12 }, (_, idx) => ({
            index: idx,
            sheetIndex: idx < 9 ? 0 : 1,
            row: Math.floor((idx < 9 ? idx : idx - 9) / (idx < 9 ? 3 : 2)),
            col: (idx < 9 ? idx : idx - 9) % (idx < 9 ? 3 : 2),
            requestedMs: 120 + idx * 50,
            isBlank: false,
            usedSyncFallback: false,
            isDuplicateOfPrevious: false,
          })),
        });
      }
      return '';
    },
    startShell: () => ({ promise: Promise.resolve(''), terminate: () => {} }),
    readBinaryStream: async (_serial: string, args: string[]) => {
      pulledPaths.push(args[2]);
      return args[2].endsWith('_0.png') ? sheet0 : sheet1;
    },
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    intervalMs: 50,
  });
  assert.ok(res);
  assert.match(sliceCmd, /none intervalMs=50$/);
  assert.deepEqual(pulledPaths, [
    '/data/local/tmp/devgen_reel_ms_0.png',
    '/data/local/tmp/devgen_reel_ms_1.png',
  ]);
  const images = res.content.filter((item) => item.type === 'image');
  assert.equal(images.length, 2);
  assert.equal(images[0].data, sheet0.toString('base64'));
  assert.equal(images[1].data, sheet1.toString('base64'));

  const sc = res.structuredContent as Record<string, unknown>;
  assert.deepEqual(sc.physicalSize, { width: 2880, height: 1800 });
  assert.deepEqual(sc.recordingSize, { width: 1920, height: 1200 });
  assert.equal(sc.fps, 60.0);
  assert.equal(sc.emittedImageCount, 2);
  assert.equal(sc.effectiveIntervalMs, 50);
  assert.equal((sc.sheets as unknown[]).length, 2);
  const text = res.content.find((item) => item.type === 'text')?.text ?? '';
  assert.match(text, /2 sheets/);
  assert.match(text, /~50ms avg requested gap/);
  assert.match(text, /60fps/);
  assert.match(text, /physical 2880x1800/);
  assert.match(text, /window 120\.\.670ms/);
  assert.match(text, /crop 900x600@\(100,80\)/);
  assert.match(text, /\[s1:r0,c0\]/);

  // Verify MIN_INTERVAL_MS floor is 16ms (allows 16ms native 60fps, clamps <16ms up to 16ms)
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    intervalMs: 16,
  });
  assert.match(sliceCmd, /none intervalMs=16$/);
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    intervalMs: 8,
  });
  assert.match(sliceCmd, /none intervalMs=16$/);
});

test('capture_motion_reel propagates screenrecord and DevGenSlice errors directly without fallback', async () => {
  const bridge = { resolveActiveSerial: async () => 'direct-err-fixture' } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => { throw new Error('screencap burst must never run'); },
  } as unknown as ScreenCaptureService;
  const tracker = new MotionTracker(bridge, capture);
  const ctx = { bridge, motionTracker: tracker } as unknown as ServerContext;

  for (const errMsg of [
    'screenrecord failed on device (1072x2400, 1s): encoder unavailable',
    'DevGenSlice execution failed: exit 3',
  ]) {
    tracker.captureHighFpsMotionReel = async () => { throw new Error(errMsg); };
    await assert.rejects(
      () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { durationMs: 1000 }),
      (err: unknown) => err instanceof Error && err.message === errMsg
    );
  }
});

test('SliceHelper deletes failed/truncated MP4 after DevGenSlice error, adds FLAG_SECURE hint, and omits heuristic flags', async () => {
  SliceHelper.clearDeploymentCache();
  let lastSliceCmd = '';
  let lastCleanupCmd = '';
  let sliceResponse = JSON.stringify({ status: 'error', code: 'MISSING_DURATION', message: 'Video duration metadata unavailable' });
  const sheetPng = coloredFrameBuffer(240, 240, 10, 20, 30);
  const bridge = {
    resolveActiveSerial: async () => 'slice-hardening-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd.includes('dumpsys window displays')) {
        return '    cur=2880x1800 app=2880x1800 rng=1800x1800-2880x2880';
      }
      if (cmd.startsWith('input tap ')) {
        return '';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        lastSliceCmd = cmd;
        return sliceResponse;
      }
      if (cmd.startsWith('rm -f /data/local/tmp/devgen_clip_') && !cmd.includes('screenrecord')) {
        lastCleanupCmd = cmd;
        return '';
      }
      return '';
    },
    startShell: () => ({ promise: Promise.resolve(''), terminate: () => {} }),
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'tap', x: 1440, y: 900 },
      triggerDelayMs: 100,
    }),
    /MISSING_DURATION.*FLAG_SECURE/
  );
  assert.match(lastSliceCmd, / 12 720 none$/);
  assert.doesNotMatch(lastSliceCmd, /autoTrim|autoCrop|focusPoint/);
  assert.match(lastCleanupCmd, /devgen_clip_[a-f0-9]{12}\.mp4/, 'Failed/truncated MP4 must be deleted when DevGenSlice fails');

  // Successful parse keeps cached clip for subsequent clipId zoom-in
  lastCleanupCmd = '';
  sliceResponse = JSON.stringify({
    status: 'ok', videoDurationMs: 1000, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 482, sheetHeight: 240, tileWidth: 240, tileHeight: 240,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    triggerAction: { type: 'tap', x: 1440, y: 900 },
    triggerDelayMs: 100,
  });
  assert.equal(lastCleanupCmd, '');
});

test('capture_motion_reel validates triggerAction type, coordinates, keycode safety, and triggerDelayMs', async () => {
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'val-fixture' },
    motionTracker: new MotionTracker({} as AdbBridge),
  } as unknown as ServerContext;

  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'pinch', x: 10, y: 10 },
    }),
    /Invalid triggerAction\.type/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'tap', x: -5, y: 100 },
    }),
    /cannot be negative/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'tap', x: NaN, y: 100 },
    }),
    /valid finite number/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'swipe', x1: 10, y1: 10, x2: 100, y2: -1 },
    }),
    /cannot be negative/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'key', keycode: 'KEYCODE_HOME; rm -rf /' },
    }),
    /Invalid triggerAction\.keycode/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'key', keycode: -4 },
    }),
    /non-negative integer/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'tap', x: 10, y: 10 },
      triggerDelayMs: Infinity,
    }),
    /valid finite number/
  );
});

test('capture_motion_reel mode=high_fps fires triggerAction during active screenrecord, returns triggerResult, and cleans up', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(672, 720, 20, 90, 180);
  const events: string[] = [];
  let terminated = false;
  let resolveRecord!: (val: string) => void;
  const recordPromise = new Promise<string>(resolve => { resolveRecord = resolve; });

  const bridge = {
    resolveActiveSerial: async () => 'hifps-trigger-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') return 'Physical size: 1800x2880';
      if (cmd.startsWith('input ')) {
        events.push(`trigger:${cmd}`);
        setTimeout(() => {
          events.push('record:done');
          resolveRecord('');
        }, 5);
        return '';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        events.push('slice');
        return JSON.stringify({
          status: 'ok', videoDurationMs: 1000, frameCount: 6, gridCols: 3, gridRows: 2,
          sheetWidth: 672, sheetHeight: 720, tileWidth: 224, tileHeight: 360,
          syncFallbackCount: 0, duplicateFrameCount: 0,
          frames: [
            { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 1, row: 0, col: 1, requestedMs: 200, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 2, row: 0, col: 2, requestedMs: 400, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 3, row: 1, col: 0, requestedMs: 600, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 4, row: 1, col: 1, requestedMs: 800, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 5, row: 1, col: 2, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
          ],
        });
      }
      if (cmd.startsWith('rm -f /data/local/tmp/devgen_reel_')) {
        events.push('cleanup');
        return '';
      }
      return '';
    },
    startShell: (_serial: string, cmd: string) => {
      assert.match(cmd, /screenrecord /);
      events.push('record:start');
      return {
        promise: recordPromise,
        terminate: () => { terminated = true; },
      };
    },
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    triggerAction: { type: 'swipe', x1: 100, y1: 500, x2: 100, y2: 100, durationMs: 250 },
    triggerDelayMs: 100,
  });
  assert.ok(res);
  assert.equal(terminated, false);
  assert.deepEqual(events, [
    'record:start',
    'trigger:input swipe 100 500 100 100 250',
    'record:done',
    'slice',
    'cleanup',
  ]);
  const sc = res.structuredContent as Record<string, unknown>;
  const tr = sc.triggerResult as {
    action: { type: string };
    offsetMs: number;
    latencyMs: number;
    timingSource: string;
    offsetReference: string;
  };
  assert.equal(tr.action.type, 'swipe');
  assert.equal(tr.timingSource, 'host_adb_dispatch');
  assert.equal(tr.offsetReference, 'screenrecord_spawn');
  assert.ok(tr.offsetMs >= 80, `Expected trigger offsetMs near 100ms delay, got ${tr.offsetMs}`);
  assert.ok(tr.latencyMs >= 0);
  const text = res.content.find(item => item.type === 'text')?.text ?? '';
  assert.match(text, /Trigger \(host-side ADB dispatch\): swipe\(100, 500 -> 100, 100, 250ms\) at \+\d+ms after screenrecord spawn \(\d+ms\); not on-device video requestedMs/);
});

test('capture_motion_reel mode=high_fps emits factual notice when videoDurationMs === 0', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(672, 720, 90, 90, 120);
  const bridge = {
    resolveActiveSerial: async () => 'hifps-zero-dur-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') return 'Physical size: 1800x2880';
      if (cmd.includes('devgen.DevGenSlice')) {
        return JSON.stringify({
          status: 'ok', videoDurationMs: 0, frameCount: 6, gridCols: 3, gridRows: 2,
          sheetWidth: 672, sheetHeight: 720, tileWidth: 224, tileHeight: 360,
          syncFallbackCount: 0, duplicateFrameCount: 5,
          frames: [
            { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 1, row: 0, col: 1, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
            { index: 2, row: 0, col: 2, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
            { index: 3, row: 1, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
            { index: 4, row: 1, col: 1, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
            { index: 5, row: 1, col: 2, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
          ],
        });
      }
      return '';
    },
    startShell: () => ({ promise: Promise.resolve(''), terminate: () => {} }),
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {});
  assert.ok(res);
  const sc = res.structuredContent as Record<string, unknown>;
  assert.equal(sc.videoDurationMs, 0);
  assert.match(String(sc.zeroDurationNotice), /0ms video duration.*static/i);
  const text = res.content.map(item => item.text ?? '').join('\n');
  assert.match(text, /0ms video duration.*static/i);
});

test('capture_motion_reel mode=high_fps stops scoped remote screenrecord PID before removing temp files when triggerAction fails', async () => {
  SliceHelper.clearDeploymentCache();
  let terminated = false;
  const order: string[] = [];
  let stopCmd = '';
  let rmCmd = '';
  let rejectRecord!: (err: Error) => void;
  const recordPromise = new Promise<string>((_resolve, reject) => { rejectRecord = reject; });

  const bridge = {
    resolveActiveSerial: async () => 'hifps-trigger-err-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') return 'Physical size: 1800x2880';
      if (cmd.startsWith('input keyevent ')) {
        order.push('trigger_fail');
        throw new Error('input injection denied');
      }
      if (cmd.includes('kill -INT')) {
        order.push('remote_stop');
        stopCmd = cmd;
        return '';
      }
      if (cmd.startsWith('rm -f /data/local/tmp/devgen_clip_') && !cmd.includes('screenrecord')) {
        order.push('rm_temp');
        rmCmd = cmd;
        return '';
      }
      return '';
    },
    startShell: () => ({
      promise: recordPromise,
      terminate: () => {
        order.push('local_terminate');
        terminated = true;
        rejectRecord(new Error('terminated'));
      },
    }),
    readBinaryStream: async () => { throw new Error('Should not pull PNG'); },
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
      triggerAction: { type: 'key', keycode: 'KEYCODE_HOME' },
      triggerDelayMs: 100,
    }),
    /input injection denied/
  );
  assert.equal(terminated, true, 'Background screenrecord must be terminated when triggerAction fails');
  assert.deepEqual(order, ['trigger_fail', 'remote_stop', 'local_terminate', 'rm_temp']);
  assert.doesNotMatch(stopCmd, /\bpkill\b|\bkillall\b/, 'Must never invoke global pkill/killall');
  assert.match(stopCmd, /devgen_reel_.*\.pid/);
  assert.match(stopCmd, /kill -INT/);
  assert.match(stopCmd, /kill -KILL/);
  assert.match(rmCmd, /devgen_clip_[a-f0-9]{12}\.mp4 \/data\/local\/tmp\/devgen_reel_.*\.png \/data\/local\/tmp\/devgen_reel_.*\.pid/);
});

test('capture_motion_reel mode=high_fps surfaces syncFallbackCount, duplicateFrameCount, notices, and rejects malformed slice JSON', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(672, 720, 60, 120, 180);
  let slicePayload: string = JSON.stringify({
    status: 'ok', videoDurationMs: 1000, frameCount: 3, gridCols: 2, gridRows: 2,
    sheetWidth: 448, sheetHeight: 720, tileWidth: 224, tileHeight: 360,
    syncFallbackCount: 1, duplicateFrameCount: 1,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 500, isBlank: false, usedSyncFallback: true, isDuplicateOfPrevious: false },
      { index: 2, row: 1, col: 0, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: true },
    ],
  });
  const bridge = {
    resolveActiveSerial: async () => 'hifps-honesty-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd === 'wm size') return 'Physical size: 1800x2880';
      if (cmd.includes('devgen.DevGenSlice')) return slicePayload;
      return '';
    },
    startShell: () => ({ promise: Promise.resolve(''), terminate: () => {} }),
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 3 });
  assert.ok(res);
  const sc = res.structuredContent as Record<string, unknown>;
  assert.equal(sc.syncFallbackCount, 1);
  assert.equal(sc.duplicateFrameCount, 1);
  const frames = sc.frames as Array<{ usedSyncFallback: boolean; isDuplicateOfPrevious: boolean }>;
  assert.equal(frames[1].usedSyncFallback, true);
  assert.equal(frames[2].isDuplicateOfPrevious, true);
  const text = res.content.map(item => item.text ?? '').join('\n');
  assert.match(text, /1 tile\(s\) fell back to OPTION_CLOSEST_SYNC/);
  assert.match(text, /1 tile\(s\) are pixel-identical to the previous tile/);
  assert.match(text, /#1 \[r0,c1\] @ 500ms \[sync-fallback\]/);
  assert.match(text, /#2 \[r1,c0\] @ 1000ms \[dup\]/);

  // Nullable fps accepted; invalid fps rejected
  slicePayload = JSON.stringify({
    status: 'ok', videoDurationMs: 904, fps: null, frameCount: 4, gridCols: 2, gridRows: 2,
    sheetWidth: 448, sheetHeight: 448, tileWidth: 224, tileHeight: 224,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 32, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 2, row: 1, col: 0, requestedMs: 65, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 3, row: 1, col: 1, requestedMs: 97, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  const nullFpsRes = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 4 });
  assert.ok(nullFpsRes);
  const nullFpsSc = nullFpsRes.structuredContent as Record<string, unknown>;
  assert.equal(nullFpsSc.fps, null);
  assert.equal(nullFpsSc.duplicateFrameCount, 0);
  const nullFpsText = nullFpsRes.content.map(item => item.text ?? '').join('\n');
  assert.doesNotMatch(nullFpsText, /pixel-identical|dropped/);

  slicePayload = JSON.stringify({
    status: 'ok', videoDurationMs: 904, fps: -5, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 448, sheetHeight: 224, tileWidth: 224, tileHeight: 224,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 904, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2 }),
    /invalid numeric\/null field "fps"/
  );

  // Malformed: missing syncFallbackCount
  slicePayload = JSON.stringify({
    status: 'ok', videoDurationMs: 1000, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 448, sheetHeight: 360, tileWidth: 224, tileHeight: 360,
    duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2 }),
    /missing valid numeric field "syncFallbackCount"/
  );

  // Malformed: non-boolean usedSyncFallback
  slicePayload = JSON.stringify({
    status: 'ok', videoDurationMs: 1000, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 448, sheetHeight: 360, tileWidth: 224, tileHeight: 360,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: 'yes', isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2 }),
    /missing valid boolean field "usedSyncFallback"/
  );

  // Malformed: negative duplicateFrameCount
  slicePayload = JSON.stringify({
    status: 'ok', videoDurationMs: 1000, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 448, sheetHeight: 360, tileWidth: 224, tileHeight: 360,
    syncFallbackCount: 0, duplicateFrameCount: -1,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2 }),
    /invalid non-negative integer field "duplicateFrameCount"/
  );
});

test('resolveSliceDisplaySize prefers cur=, Override over Physical, and swaps on ROTATION_90/270', () => {
  assert.deepEqual(
    resolveSliceDisplaySize('mCurrentDisplayRect=... cur=2880x1800 app=...', 'Physical size: 1800x2880', 'mCurrentRotation=ROTATION_0'),
    { width: 2880, height: 1800 }
  );
  assert.deepEqual(
    resolveSliceDisplaySize('', 'Physical size: 1800x2880\nOverride size: 1200x2000', 'mCurrentRotation=ROTATION_90'),
    { width: 2000, height: 1200 }
  );
  assert.deepEqual(
    resolveSliceDisplaySize('', 'Physical size: 1800x2880', 'mRotation=3'),
    { width: 2880, height: 1800 }
  );
  assert.deepEqual(
    resolveSliceDisplaySize('', 'Physical size: 1800x2880', ''),
    { width: 1800, height: 2880 }
  );
  assert.equal(resolveSliceDisplaySize('', 'invalid'), undefined);
});

test('capture_motion_reel mode=high_fps validates clipId/startMs/endMs and reuses cached clip without re-recording', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(300, 200, 20, 140, 190);
  const commands: string[] = [];
  let recordCalls = 0;
  let clipExists = true;
  const invalidated: string[] = [];

  const bridge = {
    resolveActiveSerial: async () => 'clip-reuse-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      commands.push(cmd);
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd.includes('echo EXISTS || echo MISSING')) {
        return clipExists ? 'EXISTS' : 'MISSING';
      }
      if (cmd.includes('dumpsys window displays')) {
        return '    cur=2880x1800 app=2880x1800 rng=1800x1800-2880x2880';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        return JSON.stringify({
          status: 'ok',
          videoDurationMs: 1000,
          frameCount: 4,
          sheetCount: 1,
          gridCols: 2,
          gridRows: 2,
          sheetWidth: 602,
          sheetHeight: 402,
          tileWidth: 300,
          tileHeight: 200,
          effectiveIntervalMs: 40,
          activeWindowStartMs: 200,
          activeWindowEndMs: 320,
          autoTrimApplied: false,
          autoCropApplied: false,
          syncFallbackCount: 0,
          duplicateFrameCount: 0,
          sheets: [
            { index: 0, path: '/data/local/tmp/devgen_reel_zoom.png', gridCols: 2, gridRows: 2, sheetWidth: 602, sheetHeight: 402, frameStart: 0, frameCount: 4 },
          ],
          frames: [
            { index: 0, sheetIndex: 0, row: 0, col: 0, requestedMs: 200, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 1, sheetIndex: 0, row: 0, col: 1, requestedMs: 240, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 2, sheetIndex: 0, row: 1, col: 0, requestedMs: 280, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
            { index: 3, sheetIndex: 0, row: 1, col: 1, requestedMs: 320, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
          ],
        });
      }
      return '';
    },
    startShell: () => {
      recordCalls++;
      throw new Error('screenrecord must not run when clipId is provided');
    },
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = {
    bridge,
    motionTracker: new MotionTracker(bridge),
    invalidateSettledFreshness: (serial: string) => { invalidated.push(serial); },
  } as unknown as ServerContext;

  // Reject unsafe clipIds (shell injection, traversal, too short, too long)
  for (const badId of ['ab', '../foo', 'abc;rm', 'abc def', 'a'.repeat(33)]) {
    await assert.rejects(
      () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { clipId: badId }),
      /Invalid clipId/
    );
  }
  // Reject invalid startMs/endMs windows
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { startMs: -10 }),
    /cannot be negative/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { startMs: 300, endMs: 200 }),
    /must be greater than startMs/
  );

  // Missing cached clip fails closed with clear error
  clipExists = false;
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { clipId: 'deadbeef1234' }),
    /not found on device.*devgen_lite_capture_motion_reel call without clipId/
  );

  // Valid cached-clip surgical zoom-in skips screenrecord & triggerAction, keeps clip on device, and passes zero heuristic flags
  clipExists = true;
  commands.length = 0;
  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    clipId: 'deadbeef1234',
    startMs: 200,
    endMs: 320,
    intervalMs: 16,
    crop: { x: 100, y: 100, width: 300, height: 200 },
    triggerAction: { type: 'tap', x: 50, y: 50 },
  });
  assert.ok(res);
  assert.equal(recordCalls, 0);
  assert.deepEqual(invalidated, [], 'clipId reuse must not trigger input or invalidate settled freshness');
  assert.equal(commands.some((c) => c.startsWith('input ')), false, 'triggerAction must be skipped on clipId reuse');
  const sliceCmd = commands.find((c) => c.includes('devgen.DevGenSlice'));
  assert.ok(sliceCmd);
  assert.match(sliceCmd, /\/data\/local\/tmp\/devgen_clip_deadbeef1234\.mp4/);
  assert.match(sliceCmd, /intervalMs=16 startMs=200 endMs=320 telemetry=false$/);
  assert.doesNotMatch(sliceCmd, /autoTrim|autoCrop|focusPoint/);
  const cleanupCmd = commands.find((c) => c.startsWith('rm -f /data/local/tmp/devgen_reel_'));
  assert.ok(cleanupCmd);
  assert.doesNotMatch(cleanupCmd, /devgen_clip_/, 'Reused cached clip must not be deleted');

  const sc = res.structuredContent as Record<string, unknown>;
  assert.equal(sc.clipId, 'deadbeef1234');
  assert.equal(sc.reusedClip, true);
  assert.equal(sc.activeWindowStartMs, 200);
  assert.equal(sc.activeWindowEndMs, 320);
  const text = res.content.find((item) => item.type === 'text')?.text ?? '';
  assert.match(text, /reused clipId=deadbeef1234/);
});

test('handleMotionTool invalidates settled freshness only for mutating calls and propagates AbortSignal', async () => {
  const invalidated: string[] = [];
  const buf = coloredFrameBuffer(64, 64, 40, 80, 120);
  const bridge = {
    resolveActiveSerial: async () => 'motion-fresh-serial',
    executeShell: async () => '',
  } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => ({
      buffer: buf, base64: '', rawHash: 'mh1', shortCircuited: false,
      width: 64, height: 64, scale: 1, orientation: 'portrait' as const,
      aspectRatio: 1, byteLength: buf.length, latencyMs: 2, timestamp: Date.now(), isBlank: false,
    }),
  } as unknown as ScreenCaptureService;
  const touch = {
    normalizePoint: async (x: number, y: number) => ({ x, y }),
    tap: async () => ({ success: true }),
    swipe: async () => ({ success: true }),
  } as unknown as import('../touch/touch-engine.js').TouchEngine;

  const motionTracker = new MotionTracker(bridge, capture, touch);
  motionTracker.captureHighFpsMotionReel = async () => ({
    mode: 'high_fps',
    clipId: 'freshclip0001',
    recordingSize: { width: 64, height: 64 },
    videoDurationMs: 1000,
    frameCount: 2,
    emittedImageCount: 1,
    gridCols: 2,
    gridRows: 1,
    sheetWidth: 130,
    sheetHeight: 64,
    tileWidth: 64,
    tileHeight: 64,
    syncFallbackCount: 0,
    duplicateFrameCount: 0,
    byteLength: buf.length,
    totalDurationMs: 5,
    base64: buf.toString('base64'),
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  const ctx = {
    bridge,
    motionTracker,
    motionPhysicsEngine: new MotionPhysicsEngine(bridge, capture, touch),
    invalidateSettledFreshness: (serial: string) => { invalidated.push(serial); },
  } as unknown as ServerContext;

  // Non-mutating calls must NOT invalidate settled freshness
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2, durationMs: 1000 });
  await handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', { action: 'none', sampleWindowMs: 250 });
  assert.deepEqual(invalidated, []);

  // Mutating capture_motion_reel triggerAction MUST invalidate
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    frameCount: 2,
    durationMs: 1000,
    triggerAction: { type: 'tap', x: 10, y: 10 },
  });
  assert.deepEqual(invalidated, ['motion-fresh-serial']);

  // Mutating extract_motion_physics (default action = tap) MUST invalidate
  await handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', { x: 10, y: 10, sampleWindowMs: 250 });
  assert.deepEqual(invalidated, ['motion-fresh-serial', 'motion-fresh-serial']);

  // AbortSignal propagation (pre-aborted)
  motionTracker.captureHighFpsMotionReel = MotionTracker.prototype.captureHighFpsMotionReel;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 2, durationMs: 1000 }, controller.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', { action: 'none', sampleWindowMs: 250 }, controller.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

test('ScreenCaptureService retries only on stale-device errors, not timeouts, aborts, or invalid PNGs', async () => {
  const validBuf = frameBuffer();
  for (const [label, firstErr, shouldRetry] of [
    ['stale device', new Error("ADB command failed: device 'old' not found"), true],
    ['timeout', new Error('ADB binary stream timed out after 10000ms'), false],
    ['maxBytes', new Error('ADB binary stream exceeded maximum buffer size (100 bytes)'), false],
    ['empty output', new Error('ADB screencap returned empty output'), false],
    ['abort', Object.assign(new Error('ADB binary stream aborted'), { name: 'AbortError', code: 'ABORT_ERR' }), false],
  ] as const) {
    let calls = 0;
    let invalidations = 0;
    const bridge = {
      resolveActiveSerial: async () => 'retry-test-serial',
      invalidateActiveSerial: () => { invalidations++; },
      captureRawFrame: async () => {
        calls++;
        if (calls === 1) throw firstErr;
        return { buffer: validBuf, latencyMs: 5 };
      },
    } as unknown as AdbBridge;
    const svc = new ScreenCaptureService(bridge);
    if (shouldRetry) {
      const frame = await svc.captureFrame();
      assert.equal(frame.width, 100, label);
      assert.equal(calls, 2, label);
      assert.equal(invalidations, 1, label);
    } else {
      await assert.rejects(() => svc.captureFrame(), label);
      assert.equal(calls, 1, `${label} must not retry`);
      assert.equal(invalidations, 0, `${label} must not invalidate active serial`);
    }
  }
});

test('detectLayoutShift beforeXml and extractMotionPhysics selector lookup pass forceFresh: true', async () => {
  const dumpOptions: Array<{ forceFresh?: boolean } | undefined> = [];
  const xml = `<hierarchy>${node('Play', '[10,10][90,90]')}</hierarchy>`;
  const buf = frameBuffer();
  const bridge = {
    resolveActiveSerial: async () => 'fresh-vision-serial',
    dumpUiHierarchy: async (_serial: string, opts?: { forceFresh?: boolean }) => {
      dumpOptions.push(opts);
      return xml;
    },
  } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => ({
      buffer: buf, base64: '', width: 100, height: 100, scale: 1,
      orientation: 'portrait' as const, aspectRatio: 1, byteLength: buf.length, latencyMs: 2, timestamp: Date.now(),
    }),
  } as unknown as ScreenCaptureService;
  const touch = {
    tap: async () => ({ success: true }),
    swipe: async () => ({ success: true }),
  } as unknown as import('../touch/touch-engine.js').TouchEngine;

  await new MotionTracker(bridge, capture, touch).detectLayoutShift({ sampleWindowMs: 50 });
  assert.equal(dumpOptions.length, 2);
  assert.equal(dumpOptions[0]?.forceFresh, true, 'detectLayoutShift beforeXml must forceFresh');
  assert.equal(dumpOptions[1]?.forceFresh, true, 'detectLayoutShift afterXml must forceFresh');

  dumpOptions.length = 0;
  await new MotionPhysicsEngine(bridge, capture, touch).extractMotionPhysics({
    targetText: 'Play',
    action: 'tap',
    sampleWindowMs: 250,
  });
  assert.equal(dumpOptions.length, 1);
  assert.equal(dumpOptions[0]?.forceFresh, true, 'extractMotionPhysics selector lookup must forceFresh');
});

test('SliceHelper defaults to deterministic 1200ms/12-frame full-screen capture, omits heuristic flags, and clamps frameCount at 30', async () => {
  SliceHelper.clearDeploymentCache();
  const sliceCmds: string[] = [];
  const recCmds: string[] = [];
  const sheetPng = coloredFrameBuffer(240, 240, 10, 20, 30);
  const okJson = JSON.stringify({
    status: 'ok', videoDurationMs: 1200, fps: 60.0, frameCount: 2, gridCols: 2, gridRows: 1,
    sheetWidth: 482, sheetHeight: 240, tileWidth: 240, tileHeight: 240,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1200, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  });
  const bridge = {
    resolveActiveSerial: async () => 'dynamic-grid-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd.includes('dumpsys window displays')) {
        return '    cur=2880x1800 app=2880x1800 rng=1800x1800-2880x2880';
      }
      if (cmd.includes('devgen.DevGenSlice')) {
        sliceCmds.push(cmd);
        return okJson;
      }
      return '';
    },
    startShell: (_serial: string, cmd: string) => {
      recCmds.push(cmd);
      return { promise: Promise.resolve(''), terminate: () => {} };
    },
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  // Step 1 default overview: 1200ms (time-limit 2), 12 frames, 720px, full-screen (none), zero heuristic flags
  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {});
  assert.match(recCmds[0], /--time-limit 2 --size 1920x1200 --bit-rate 12000000/);
  assert.match(sliceCmds[0], / 12 720 none$/);
  assert.doesNotMatch(sliceCmds[0], /autoTrim|autoCrop|focusPoint|maxPerSheet=/);

  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 30 });
  assert.match(sliceCmds[1], / 30 720 none$/);

  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { frameCount: 99 });
  assert.match(sliceCmds[2], / 30 720 none$/);

  await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { crop: { x: 10, y: 20, width: 300, height: 300 } });
  assert.doesNotMatch(sliceCmds[3], /autoTrim|autoCrop|focusPoint/);
});

test('DevGenSlice deterministic slicer contracts: zero heuristics, multi-sheet spill, absolute badges, and fps', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const javaSrc = fs.readFileSync(path.resolve('android-helpers/src/devgen/DevGenSlice.java'), 'utf8');

  assert.match(javaSrc, /DEFAULT_FRAME_COUNT = 12;/);
  assert.match(javaSrc, /MAX_FRAME_COUNT = 30;/);
  assert.match(javaSrc, /MIN_CRISP_TILE_LONG_EDGE = 240;/);
  assert.match(javaSrc, /FALLBACK_CRISP_TILE_LONG_EDGE = 180;/);
  assert.match(javaSrc, /MAX_SHEET_DIM_PX = 4096;/);
  assert.match(javaSrc, /MAX_SHEET_PIXELS = 12_000_000L;/);
  assert.match(javaSrc, /METADATA_KEY_CAPTURE_FRAMERATE/);
  assert.match(javaSrc, /solveBestGrid\(/);
  assert.match(javaSrc, /findMaxSingleSheetCapacity\(/);
  assert.match(javaSrc, /drawTimestampBadge\(canvas, dstLeft, dstTop, tileWidth, tileHeight, badgeMs, badgeTypeface\);/);
  assert.doesNotMatch(javaSrc, /selectMotionEnergyIndices|analyzeMotion|refineCandidatesAndCrop|computeClusterDiff|diffTouchesFocusEdge|unionCropSpecs|focusPoint|autoTrim|autoCrop|dropSettledDuplicates|droppedDuplicateCount|SHORT_ANIM_WINDOW_MS|ADAPTIVE_SHORT_MAX_FRAMES/);
});

test('normalizeTimestampsMs validates, sorts, dedups, and enforces 1..30 bounds', () => {
  assert.deepEqual(normalizeTimestampsMs([208, 64, 64, 192, 0]), {
    timestampsMs: [0, 64, 192, 208],
    dedupedInputCount: 1,
  });
  assert.deepEqual(normalizeTimestampsMs([120]), {
    timestampsMs: [120],
    dedupedInputCount: 0,
  });
  assert.equal(normalizeTimestampsMs(Array.from({ length: 30 }, (_, i) => i * 16)).timestampsMs.length, 30);
  assert.throws(() => normalizeTimestampsMs([]), /between 1 and 30/);
  assert.throws(() => normalizeTimestampsMs(Array.from({ length: 31 }, (_, i) => i * 16)), /between 1 and 30/);
  assert.throws(() => normalizeTimestampsMs([-1]), /non-negative finite integer/);
  assert.throws(() => normalizeTimestampsMs([12.5]), /non-negative finite integer/);
  assert.throws(() => normalizeTimestampsMs(['12']), /non-negative finite integer/);
  assert.throws(() => normalizeTimestampsMs(120), /must be an array/);
});

test('scaleTelemetryToPhysicalSize scales bounds and union box from recording to physical px', () => {
  const scaled = scaleTelemetryToPhysicalSize(
    [
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [153, -4, 4, 2, 1, 0, 120, 300, 600, 150],
    ],
    { x: 120, y: 300, width: 600, height: 150 },
    { cols: 16, rows: 16, coordSpace: 'recording', boundsMinBlockDelta: 2, planes: 'YUV' },
    { width: 1920, height: 1200 },
    { width: 2880, height: 1800 }
  );
  assert.equal(scaled.telemetryGrid?.coordSpace, 'physical');
  assert.deepEqual(scaled.telemetry?.[0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(scaled.telemetry?.[1], [153, -4, 4, 2, 1, 0, 180, 450, 900, 225]);
  assert.deepEqual(scaled.telemetryUnionBounds, { x: 180, y: 450, width: 900, height: 225 });
});

test('capture_motion_reel enforces timestampsMs mutual exclusion, forwards maxPerSheet, scales telemetry, and omits telemetry on reuse', async () => {
  SliceHelper.clearDeploymentCache();
  const sheetPng = coloredFrameBuffer(300, 200, 30, 90, 150);
  const commands: string[] = [];
  let payload: Record<string, unknown> = {};

  const bridge = {
    resolveActiveSerial: async () => 'adaptive-ts-fixture',
    executeShell: async (_serial: string, cmd: string) => {
      commands.push(cmd);
      if (cmd.includes('sha256sum ') && !cmd.includes('command -v')) {
        return '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960  /data/local/tmp/devgen-lite-slice-cleanroom-3d03654da1a8.dex';
      }
      if (cmd.includes('echo EXISTS || echo MISSING')) return 'EXISTS';
      if (cmd.includes('dumpsys window displays')) {
        return '    cur=2880x1800 app=2880x1800 rng=1800x1800-2880x2880';
      }
      if (cmd.includes('devgen.DevGenSlice')) return JSON.stringify(payload);
      return '';
    },
    startShell: () => ({ promise: Promise.resolve(''), terminate: () => {} }),
    readBinaryStream: async () => sheetPng,
  } as unknown as AdbBridge;
  const ctx = { bridge, motionTracker: new MotionTracker(bridge) } as unknown as ServerContext;

  // Mutual exclusion checks
  for (const combo of [
    { timestampsMs: [0, 100], startMs: 0 },
    { timestampsMs: [0, 100], endMs: 200 },
    { timestampsMs: [0, 100], intervalMs: 16 },
    { timestampsMs: [0, 100], frameCount: 4 },
  ]) {
    await assert.rejects(
      () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', combo),
      /cannot be combined/
    );
  }
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { maxPerSheet: 0 }),
    /between 1 and 30/
  );
  await assert.rejects(
    () => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', { maxPerSheet: 31 }),
    /between 1 and 30/
  );

  // Step 1: emits scaled physical telemetry
  payload = {
    status: 'ok',
    decodeEngine: 'mediacodec',
    videoDurationMs: 1200,
    fps: 60.0,
    frameCount: 2,
    gridCols: 2,
    gridRows: 1,
    sheetWidth: 602,
    sheetHeight: 200,
    tileWidth: 300,
    tileHeight: 200,
    syncFallbackCount: 0,
    duplicateFrameCount: 0,
    telemetrySchema: ['tMs', 'pkDelta', 'blk1', 'blk2', 'blk4', 'blk10', 'x', 'y', 'w', 'h'],
    telemetryGrid: { cols: 16, rows: 16, coordSpace: 'recording', boundsMinBlockDelta: 2, planes: 'YUV' },
    telemetryUnionBounds: { x: 800, y: 900, width: 200, height: 200 },
    telemetry: [
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [166, -5, 4, 2, 1, 0, 800, 900, 200, 200],
    ],
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, actualPtsMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false, exactDuplicateOf: null },
      { index: 1, row: 0, col: 1, requestedMs: 1200, actualPtsMs: 1198, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false, exactDuplicateOf: null },
    ],
  };
  const step1 = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {});
  assert.ok(step1);
  const sc1 = step1.structuredContent as Record<string, unknown>;
  assert.equal(sc1.decodeEngine, 'mediacodec');
  assert.deepEqual((sc1.telemetryGrid as { coordSpace: string }).coordSpace, 'physical');
  assert.deepEqual(sc1.telemetryUnionBounds, { x: 1200, y: 1350, width: 300, height: 300 });
  assert.deepEqual((sc1.telemetry as number[][])[1].slice(6), [1200, 1350, 300, 300]);
  const text1 = step1.content.map((item) => item.text ?? '').join('\n');
  assert.match(text1, /engine=mediacodec/);
  assert.match(text1, /raw YUV 16x16, 2 frame\(s\), coordSpace=physical/);
  assert.match(text1, /physicalSize=2880x1800/);
  assert.match(text1, /recordingSize=1920x1200/);
  assert.match(text1, /telemetryUnionBounds=300x300@\(1200,1350\)/);
  assert.match(text1, /schema=\["tMs","pkDelta","blk1","blk2","blk4","blk10","x","y","w","h"\]/);
  assert.match(text1, /telemetry=\[\[0,0,0,0,0,0,0,0,0,0\],\[166,-5,4,2,1,0,1200,1350,300,300\]\]/);
  assert.match(text1, /Next \(Step 2\): re-call with clipId="[0-9a-f]{12}", unclipped physical crop from telemetryUnionBounds, and timestampsMs\[\] picked from active tMs rows/);
  assert.match(text1, /\(pts=1198ms\)/);

  // Step 2: adaptive timestampsMs[] + maxPerSheet on reused clipId omits telemetry
  commands.length = 0;
  payload = {
    status: 'ok',
    decodeEngine: 'mediacodec',
    videoDurationMs: 1200,
    fps: 60.0,
    frameCount: 3,
    gridCols: 2,
    gridRows: 2,
    sheetWidth: 602,
    sheetHeight: 402,
    tileWidth: 300,
    tileHeight: 200,
    syncFallbackCount: 0,
    duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 64, actualPtsMs: 66, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false, exactDuplicateOf: null },
      { index: 1, row: 0, col: 1, requestedMs: 192, actualPtsMs: 190, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false, exactDuplicateOf: null },
      { index: 2, row: 1, col: 0, requestedMs: 256, actualPtsMs: 256, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false, exactDuplicateOf: 0 },
    ],
  };
  const step2 = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {
    clipId: 'cafebabe0001',
    timestampsMs: [256, 64, 64, 192],
    maxPerSheet: 2,
  });
  assert.ok(step2);
  const sliceCmd2 = commands.find((c) => c.includes('devgen.DevGenSlice')) ?? '';
  assert.match(sliceCmd2, / 3 720 none timestampsMs=64,192,256 maxPerSheet=2 telemetry=false$/);
  const sc2 = step2.structuredContent as Record<string, unknown>;
  assert.equal(sc2.telemetry, undefined);
  assert.equal(sc2.telemetryUnionBounds, undefined);
  assert.equal(sc2.reusedClip, true);
  const text2 = step2.content.map((item) => item.text ?? '').join('\n');
  assert.doesNotMatch(text2, /\btelemetry=\[/);
  assert.doesNotMatch(text2, /telemetryUnionBounds=/);
  assert.doesNotMatch(text2, /Next \(Step 2\):/);
  assert.match(text2, /\[exactDupOf=#0\]/);

  // Reject malformed telemetry tuple length and invalid decodeEngine
  payload = {
    status: 'ok', decodeEngine: 'bogus_engine', videoDurationMs: 1000, frameCount: 2,
    gridCols: 2, gridRows: 1, sheetWidth: 600, sheetHeight: 200, tileWidth: 300, tileHeight: 200,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  };
  await assert.rejects(() => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {}), /invalid field "decodeEngine"/);

  payload = {
    status: 'ok', decodeEngine: 'mediacodec', videoDurationMs: 1000, frameCount: 2,
    gridCols: 2, gridRows: 1, sheetWidth: 600, sheetHeight: 200, tileWidth: 300, tileHeight: 200,
    syncFallbackCount: 0, duplicateFrameCount: 0,
    telemetry: [[0, 0, 0]],
    frames: [
      { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
      { index: 1, row: 0, col: 1, requestedMs: 1000, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
    ],
  };
  await assert.rejects(() => handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {}), /10-element finite numeric tuple/);
});

test('capture_motion_reel schema guidance prioritizes uncropped Step 1, timestampsMs[] Step 2, and VFR intervalMs caveat', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const serverSrc = fs.readFileSync(path.resolve('src/mcp/server.ts'), 'utf8');
  assert.match(serverSrc, /2-step: Step 1 uncropped full-frame \+ telemetry -> Step 2 clipId \+ crop \+ timestampsMs\[\]/);
  assert.match(serverSrc, /always call WITHOUT crop \(durationMs: 1200, frameCount: 12, optional triggerAction\)/);
  assert.match(serverSrc, /Step 2 only \(pass with clipId, derived from Step 1 telemetryUnionBounds\): do NOT pass on Step 1/);
  assert.doesNotMatch(serverSrc, /Optional re-record mode:.*<=640px/);
  assert.match(serverSrc, /timestampsMs:\s*\{[\s\S]{0,200}Primary Step 2 precision path:/);
  assert.match(serverSrc, /VFR caveat:.*same encoded PTS.*duplicate tiles/);
  assert.match(serverSrc, /startMs:\s*\{[\s\S]{0,160}prefer timestampsMs\[\] on Step 2 to avoid VFR duplicate snaps/);
  assert.match(serverSrc, /endMs:\s*\{[\s\S]{0,160}prefer timestampsMs\[\] on Step 2 to avoid VFR duplicate snaps/);
});

test('capture_motion_reel emits sub-threshold Step 2 cue when telemetryUnionBounds is null', async () => {
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'null-bounds-dev' },
    motionTracker: {
      captureHighFpsMotionReel: async () => ({
        mode: 'high_fps' as const,
        decodeEngine: 'mediacodec' as const,
        clipId: '0123456789ab',
        physicalSize: { width: 2880, height: 1800 },
        recordingSize: { width: 1920, height: 1200 },
        videoDurationMs: 1200,
        fps: 60,
        frameCount: 2,
        emittedImageCount: 1,
        effectiveIntervalMs: 1200,
        gridCols: 2,
        gridRows: 1,
        sheetWidth: 602,
        sheetHeight: 200,
        tileWidth: 300,
        tileHeight: 200,
        syncFallbackCount: 0,
        duplicateFrameCount: 0,
        byteLength: 100,
        totalDurationMs: 2500,
        telemetrySchema: ['tMs', 'pkDelta', 'blk1', 'blk2', 'blk4', 'blk10', 'x', 'y', 'w', 'h'],
        telemetryGrid: { cols: 16, rows: 16, coordSpace: 'physical' as const, boundsMinBlockDelta: 2, planes: 'YUV' as const },
        telemetryUnionBounds: null,
        telemetry: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [16, 1, 2, 0, 0, 0, 0, 0, 0, 0]],
        base64: 'AAAA',
        frames: [
          { index: 0, row: 0, col: 0, requestedMs: 0, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
          { index: 1, row: 0, col: 1, requestedMs: 1200, isBlank: false, usedSyncFallback: false, isDuplicateOfPrevious: false },
        ],
      }),
    },
    invalidateSettledFreshness: () => {},
  } as unknown as ServerContext;
  const res = await handleMotionTool(ctx, 'devgen_lite_capture_motion_reel', {});
  assert.ok(res);
  const text = res.content.map((item) => item.text ?? '').join('\n');
  assert.match(text, /~1200ms avg requested gap/);
  assert.match(text, /telemetryUnionBounds=none/);
  assert.match(text, /Next \(Step 2\): telemetryUnionBounds is none \(sub-threshold\); inspect the Step 1 overview image directly, or re-call with clipId="0123456789ab" and explicit crop\/timestampsMs\[\] only if subtle motion is visible\./);
  assert.doesNotMatch(text, /unclipped physical crop from telemetryUnionBounds/);
});


