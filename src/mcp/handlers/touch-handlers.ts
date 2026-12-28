import type { ServerContext, ToolResult } from './handler-context.js';
import { collectContactEvidence, parseNumeric, describePostObservation, formatActionEvidence, describeBaselineProvenance, formatRadarAlert, jsonCard, formatTouchEvidence, settlePayloadFields } from './handler-context.js';
import { sleepAbortable } from '../../device/runtime-constants.js';
import { UiNodeFinder } from '../../touch/ui-node-finder.js';
import {
  TextInputError,
  TAP_DWELL_BOUNDS_MS,
  LONG_PRESS_BOUNDS_MS,
  MAX_CLEAR_COUNT,
  assertShellOutputSucceeded,
} from '../../touch/touch-engine.js';
import { FrictionLogger } from '../friction-logger.js';
import type { Point } from '../../types/gesture.js';
import type { ScreenContext } from '../../types/device.js';

const ALLOWED_GESTURE_ACTIONS = new Set([
  'tap',
  'press_and_hold',
  'press',
  'long_press',
  'swipe',
  'scroll',
  'scroll_up',
  'scroll_down',
  'scroll_left',
  'scroll_right',
  'fling',
  'pinch',
]);

const INPUT_OBSERVATION_FALLBACKS: Record<string, { status: string; note: string }> = {
  VERIFIED_EXACT: {
    status: 'EXACT_MATCH',
    note: 'observed field text equals the requested text; this does not independently establish input delivery',
  },
  VERIFIED_NORMALIZED: {
    status: 'NORMALIZED_MATCH',
    note: 'full-field NFC/trimmed/case-folded equality only; exact fidelity and input delivery are unconfirmed',
  },
  FAST_PATH_NOT_VERIFIED: {
    status: 'FAST_PATH_DISPATCHED',
    note: 'delivery verification dump bypassed',
  },
  MISMATCHED: {
    status: 'UNVERIFIABLE',
    note: 'field content did not match',
  },
};

function normalizeInputObservation(
  details: string,
  pasteVerification: string | undefined,
  verifyDelivery: boolean
): { status: string; note: string } {
  if (!verifyDelivery) {
    return { status: 'FAST_PATH_DISPATCHED', note: 'delivery verification dump bypassed' };
  }
  const match = /Input (?:observation|delivery): ([A-Z_]+)(?:\s*—\s*([^\]]+))?/.exec(details);
  const rawStatus = match?.[1];
  const rawNote = match?.[2]?.trim();
  if (rawStatus) {
    const status = INPUT_OBSERVATION_FALLBACKS[rawStatus]?.status ?? rawStatus;
    return { status, note: rawNote ?? '' };
  }
  return (pasteVerification && INPUT_OBSERVATION_FALLBACKS[pasteVerification])
    || { status: 'UNVERIFIABLE', note: 'no focused input field was observed' };
}

export async function handleTouchTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'devgen_lite_dispatch_gesture': {
            if (args.action !== undefined && typeof args.action !== 'string') {
              throw new Error('Invalid argument "action" for devgen_lite_dispatch_gesture: must be a string.');
            }
            const rawAction = typeof args.action === 'string' ? args.action.toLowerCase().trim() : undefined;
            const hasEndCoords = args.x2 !== undefined || args.y2 !== undefined;

            if (rawAction === 'text' || rawAction === 'input' || rawAction === 'key' || rawAction === 'dismiss_keyboard') {
              throw new Error(`Action "${rawAction}" belongs to devgen_lite_input_keyboard, not devgen_lite_dispatch_gesture.`);
            }

            if (rawAction === 'scroll' || rawAction === 'scroll_down' || rawAction === 'scroll_up' || rawAction === 'scroll_left' || rawAction === 'scroll_right') {
              if (args.direction === undefined && !hasEndCoords) {
                if (rawAction === 'scroll_up') {
                  args.direction = 'up';
                } else if (rawAction === 'scroll_left') {
                  args.direction = 'left';
                } else if (rawAction === 'scroll_right') {
                  args.direction = 'right';
                } else {
                  args.direction = 'down';
                }
              }
              return handleTouchTool(ctx, 'devgen_lite_swipe', args, signal);
            }

            const action = rawAction ?? (
              args.direction === 'in' || args.direction === 'out' ? 'pinch'
                : (args.direction || hasEndCoords) ? 'swipe'
                : 'tap'
            );

            if (!ALLOWED_GESTURE_ACTIONS.has(action)) {
              throw new Error(
                `Invalid action "${action}" for devgen_lite_dispatch_gesture. Allowed: "tap", "press_and_hold", "swipe", "scroll", "scroll_up", "scroll_down", "scroll_left", "scroll_right", "fling", "pinch".`
              );
            }

            if (action === 'swipe' || action === 'fling') {
              return handleTouchTool(ctx, 'devgen_lite_swipe', args, signal);
            }
            if (action === 'press_and_hold' || action === 'press' || action === 'long_press') {
              return handleTouchTool(ctx, 'devgen_lite_press_and_hold', args, signal);
            }
            if (action === 'pinch') {
              return handleTouchTool(ctx, 'devgen_lite_pinch', args, signal);
            }
            return handleTouchTool(ctx, 'devgen_lite_tap', args, signal);
          }

    case 'devgen_lite_input_keyboard': {
            if (args.action !== undefined && typeof args.action !== 'string') {
              throw new Error('Invalid argument "action" for devgen_lite_input_keyboard: must be a string.');
            }
            const rawAction = typeof args.action === 'string' ? args.action.toLowerCase().trim() : undefined;
            const action = rawAction ?? (args.keyCode !== undefined ? 'key' : 'text');

            if (action === 'text' || action === 'input') {
              if (args.text === undefined || args.text === null || typeof args.text !== 'string') {
                throw new Error('Parameter "text" must be a string for devgen_lite_input_text.');
              }
              const hasTargetSelector = Boolean(args.targetLabel || args.targetTag || args.desc || args.resourceId || args.className);
              const willClearFirst = args.clearFirst !== false && (args.clearFirst === true || (args.autoFocus !== false && hasTargetSelector));
              if (args.clearCount !== undefined) {
                if (!willClearFirst) {
                  throw new Error('Parameter "clearCount" requires "clearFirst: true".');
                }
                const parsedClearCount = parseNumeric(args.clearCount, 'clearCount');
                if (!Number.isSafeInteger(parsedClearCount) || parsedClearCount < 0) {
                  throw new Error('clearCount must be a finite non-negative safe integer.');
                }
                if (parsedClearCount > MAX_CLEAR_COUNT) {
                  throw new Error(`clearCount must be between 0 and ${MAX_CLEAR_COUNT} (received ${parsedClearCount}).`);
                }
              }
              if (args.autoFocus !== false && hasTargetSelector) {
                await handleTouchTool(ctx, 'devgen_lite_tap', {
                  ...args,
                  text: undefined,
                  settle: false,
                }, signal);
                await sleepAbortable(300, signal);
              }
              if (willClearFirst) {
                args.clearFirst = true;
              }
              return handleTouchTool(ctx, 'devgen_lite_input_text', args, signal);
            }
            if (action === 'dismiss_keyboard') {
              const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
              // The cached hierarchy was read with the keyboard possibly occluding the viewport, so it is
              // dropped before the contact instead of being reused as a later baseline.
              ctx.invalidateSettledFreshness(serial);
              const result = await ctx.bridge.dismissKeyboard(serial, signal);
              const statusDetail = {
                already_hidden: 'Keyboard was observed hidden before dispatch; no Back key was sent.',
                dismissed: 'Keyboard was observed open before Back and hidden afterward; full viewport accessibility is not established.',
                still_open: 'Keyboard remains open after Back; dismissal was not observed.',
                unknown: 'Keyboard dismissal could not be determined; do not assume the keyboard is hidden.',
              }[result.status];
              const dispatchLabel = result.status === 'already_hidden'
                ? 'SKIPPED'
                : result.backKeyDispatched
                  ? 'DISPATCHED'
                  : 'NOT_CONFIRMED';
              const observationLabel = result.status === 'unknown' ? 'UNAVAILABLE' : 'READ (keyboard state)';
              const actionEvidence = `> 🛡️ Action Dispatch: ${dispatchLabel} | Post-action Observation: ${observationLabel} | Intended User Outcome: NOT_VERIFIED`;
              const details = `Keyboard dismissal: ${result.status}. ${statusDetail} Back key dispatch confirmed: ${result.backKeyDispatched}.`;
              const cardLines = [
                `⌨️ **Input Dismiss Keyboard:** \`${result.status}\``,
                `- ⌨️ Status: ${statusDetail}`,
                `- 🔙 Back key dispatch confirmed: \`${result.backKeyDispatched}\``,
              ];
              const payload = {
                action: 'dismiss_keyboard',
                status: result.status,
                backKeyDispatched: result.backKeyDispatched,
                actionEvidence,
                details,
                summary: cardLines.join('\n'),
              };
              return jsonCard(payload);
            }
            if (action === 'key') {
              const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
              const keyCode = parseNumeric(args.keyCode ?? 4, 'keyCode');
              if (!Number.isSafeInteger(keyCode) || keyCode < 0) {
                throw new Error(`Parameter 'keyCode' must be a non-negative safe integer (received ${keyCode}).`);
              }
              const keyOut = await ctx.bridge.executeShell(serial, `input keyevent ${keyCode}`, undefined, false, signal);
              assertShellOutputSucceeded(keyOut, `Keyevent ${keyCode}`);
              ctx.invalidateSettledFreshness(serial);
              const cardLines = [
                `⌨️ **Input Key:** \`keyevent ${keyCode}\``,
                `- ⌨️ Keycode: \`${keyCode}\` dispatched`,
              ];
              const payload = {
                action: 'key',
                keyCode,
                dispatched: true,
                actionEvidence: formatActionEvidence(true, 'NOT_REQUESTED'),
                details: `Keyevent ${keyCode} dispatched.`,
                summary: cardLines.join('\n'),
              };
              return jsonCard(payload);
            }
            throw new Error(`Invalid action "${action}" for devgen_lite_input_keyboard. Allowed: "text", "key", "dismiss_keyboard".`);
          }

    case 'devgen_tap':
    case 'devgen_lite_tap': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            const targetLabel = typeof args.targetLabel === 'string' ? args.targetLabel.trim() : undefined;
            const desc = typeof args.desc === 'string' ? args.desc.trim() : undefined;
            const resourceId = typeof args.resourceId === 'string' ? args.resourceId.trim() : undefined;
            const className = typeof args.className === 'string' ? args.className.trim() : undefined;
            const targetTag = typeof args.targetTag === 'string' ? args.targetTag.trim() : undefined;

            let x: number;
            let y: number;
            let resolvedLabel = targetLabel ?? targetTag;
            let baselineSource: ScreenContext | undefined;
            const targetStateWarnings: Array<'disabled' | 'hidden'> = [];

            if (args.x !== undefined && args.y !== undefined) {
              x = parseNumeric(args.x, 'x');
              y = parseNumeric(args.y, 'y');
            } else if (targetLabel || desc || resourceId || className || targetTag) {
              baselineSource = (await ctx.readInteractionSource(serial, targetPackage)) ?? (await ctx.bridge.readScreenContext(serial));
              const element = UiNodeFinder.resolveTapTarget(
                baselineSource.xml,
                { desc, resourceId, className, targetTag, packageName: targetPackage || baselineSource.foregroundPackage },
                targetLabel
              );
              if (!element) {
                const available = UiNodeFinder.getScreenSummary(baselineSource.xml, 6, targetPackage);
                const hint = UiNodeFinder.getDiagnosticHint(baselineSource.xml, undefined, targetPackage || baselineSource.foregroundPackage || undefined);
                throw new Error(`UI element matching the provided selector was not found on screen. Visible elements: [${available}]${hint}`);
              }
              x = element.center.x;
              y = element.center.y;
              resolvedLabel = UiNodeFinder.getSafeDisplayLabel(element);
              if (element.enabled === false) targetStateWarnings.push('disabled');
              if (element.visibleToUser === false) targetStateWarnings.push('hidden');
            } else {
              throw new Error('Either "x" and "y" coordinates or "targetLabel"/"desc"/"resourceId"/"targetTag" must be provided for devgen_lite_tap.');
            }

            const targetStateNotice = targetStateWarnings.length > 0
              ? `- ℹ️ Target state: flagged ${targetStateWarnings.map((w) => `[${w}]`).join('')} (tap still dispatched)`
              : undefined;

            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            const clampedDwellMs = Math.max(
              TAP_DWELL_BOUNDS_MS.min,
              Math.min(durationMs ?? TAP_DWELL_BOUNDS_MS.default, TAP_DWELL_BOUNDS_MS.max)
            );
            // Coordinates need a change baseline, not a settled selector lookup or learning source.
            baselineSource ??= await ctx.readInteractionSource(serial, targetPackage, false);
            const baselineNote = describeBaselineProvenance(baselineSource);

            if (args.inspectFeedback === true) {
              const radius = args.radius !== undefined ? parseNumeric(args.radius, 'radius') : undefined;
              ctx.invalidateSettledFreshness(serial);
              const feedback = await ctx.motionTracker.tapWithFeedback({
                x,
                y,
                radius,
                durationMs,
                serial,
                ...(signal ? { signal } : {}),
              });
              let healthAlert = '';
              let anomalyWarning = '';
              let postObservation = 'UNAVAILABLE';
              try {
                const outcome = await ctx.observeContactOutcome(serial, {
                  baselineXml: baselineSource?.xml,
                  initialDumpSource: baselineSource?.dumpSource,
                  targetPackage,
                  signal,
                });
                postObservation = describePostObservation(outcome, targetPackage);
                healthAlert = outcome.driftAlert || '';
                anomalyWarning = outcome.anomaly ? formatRadarAlert(outcome.anomaly) : '';
              } catch {
                // Observation failure must not turn a delivered contact into a tool failure.
                healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
              }
              const statusDesc = feedback.feedbackDetected
                ? 'Regional pixel difference exceeded the 1% detection threshold'
                : 'Regional pixel difference did not exceed the 1% detection threshold';
              const cardLines = [
                `🎯 **Tap (Regional Pixel Observation):**${resolvedLabel ? ` "${resolvedLabel}"` : ''} @ (${feedback.coordinate.x}, ${feedback.coordinate.y}) · ${feedback.latencyMs}ms`,
                `- ⏱️ Contact dwell: ${clampedDwellMs}ms`,
                `- 👁️ Visual status: ${statusDesc}`,
                `- 📊 Optical Delta: ${feedback.diffPercent}% regional pixel difference`,
                '- ℹ️ Evidence limits: Sequential regional samples do not establish a ripple, pressed state, responsiveness or intended action outcome. Other visual changes can affect the difference; a below-threshold result does not establish failure.',
              ];
              const payload = {
                action: 'tap',
                inspectFeedback: true,
                feedbackDetected: feedback.feedbackDetected,
                diffPercent: feedback.diffPercent,
                coordinate: feedback.coordinate,
                targetLabel: resolvedLabel,
                dwellMs: clampedDwellMs,
                latencyMs: feedback.latencyMs,
                actionDispatch: 'DISPATCHED',
                postObservation,
                actionEvidence: formatActionEvidence(true, postObservation),
                visualStatus: statusDesc,
                summary: cardLines.join('\n'),
                ...(targetStateWarnings.length > 0 ? { targetStateWarnings, targetStateNotice } : {}),
                healthAlert: healthAlert || undefined,
                anomalyWarning: anomalyWarning || undefined,
                baselineNote: baselineNote || undefined,
              };
              return {
                structuredContent: payload,
                content: [
                  {
                    type: 'image',
                    data: feedback.postBase64,
                    mimeType: 'image/png',
                  },
                  {
                    type: 'text',
                    text: formatTouchEvidence(payload),
                  },
                ],
              };
            }

            ctx.invalidateSettledFreshness(serial);
            const result = await ctx.touchEngine.tap(x, y, durationMs, serial, signal);
            const target = (result.target as Point | undefined) ?? { x, y };

            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              initialDumpSource: baselineSource?.dumpSource,
              settle: args.settle !== false,
              settleTimeoutMs,
              signal,
              healthCheckWhenSkipped: true,
              reportPostObservation: true,
              announceAnomalyOnlyOnContactSuccess: true,
              contactSucceeded: result.success,
            });

            const tapHeader = `👆 **Tap:**${resolvedLabel ? ` "${resolvedLabel}"` : ''} @ (${target.x}, ${target.y}) · ${result.durationMs}ms`;
            const payload = {
              action: 'tap',
              success: result.success,
              target,
              targetLabel: resolvedLabel,
              durationMs: result.durationMs,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              postObservation: evidence.postObservation,
              actionEvidence: formatActionEvidence(result.success, evidence.postObservation),
              summary: tapHeader,
              ...(targetStateWarnings.length > 0 ? { targetStateWarnings, targetStateNotice } : {}),
              baselineNote: baselineNote || undefined,
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
            };

            return jsonCard(payload);
          }

    case 'devgen_lite_press_and_hold': {
            const x = parseNumeric(args.x, 'x');
            const y = parseNumeric(args.y, 'y');
            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            ctx.invalidateSettledFreshness(serial);
            const result = await ctx.touchEngine.pressAndHold(x, y, durationMs, serial, signal);
            const healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
            const target = (result.target as Point | undefined) ?? { x, y };
            const holdMs = Math.max(
              LONG_PRESS_BOUNDS_MS.min,
              Math.min(durationMs || LONG_PRESS_BOUNDS_MS.default, LONG_PRESS_BOUNDS_MS.max)
            );
            const cardLines = [
              `⏱️ **Press & Hold:** @ (${target.x}, ${target.y}) · ${result.durationMs}ms`,
              `- ⏱️ Hold duration: ${holdMs}ms`,
              '- ⚙️ Physics: Natural fingertip micro-drift within Android touch-slop boundary',
            ];
            const payload = {
              action: 'press_and_hold',
              success: result.success,
              target,
              holdDurationMs: holdMs,
              durationMs: result.durationMs,
              actionEvidence: formatActionEvidence(result.success, 'NOT_REQUESTED'),
              healthAlert: healthAlert || undefined,
              summary: cardLines.join('\n'),
            };
            return jsonCard(payload);
          }

    case 'devgen_swipe':
    case 'devgen_lite_swipe': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            // The baseline only answers "did the screen change?", so a plain read is enough; a settled read would
            // repeat the settle watch the post-contact observation already pays for.
            const baselineSource = await ctx.readInteractionSource(serial, targetPackage, false);
            ctx.invalidateSettledFreshness(serial);

            const direction = args.direction as 'up' | 'down' | 'left' | 'right' | undefined;
            const velocity = args.velocity as 'normal' | 'fast' | undefined;

            // Cardinal direction flick / fast swipe delegation
            if (direction && ['up', 'down', 'left', 'right'].includes(direction)) {
              const startX = args.startX !== undefined ? parseNumeric(args.startX, 'startX') : (args.x !== undefined ? parseNumeric(args.x, 'x') : undefined);
              const startY = args.startY !== undefined ? parseNumeric(args.startY, 'startY') : (args.y !== undefined ? parseNumeric(args.y, 'y') : undefined);
              const distanceFactor =
                args.distanceFactor !== undefined ? parseNumeric(args.distanceFactor, 'distanceFactor') : undefined;
              const refreshRateHz =
                args.refreshRateHz !== undefined ? parseNumeric(args.refreshRateHz, 'refreshRateHz') : undefined;

              const result = await ctx.touchEngine.flick(
                direction,
                { startX, startY, distanceFactor, refreshRateHz, ...(signal ? { signal } : {}) },
                serial
              );
              const targetObj = result.target as { from: Point; to: Point } | undefined;
              const trajectoryLine = targetObj
                ? `- 🧭 Trajectory: (${targetObj.from.x}, ${targetObj.from.y}) → (${targetObj.to.x}, ${targetObj.to.y})`
                : `- 🧭 Trajectory: Anchored flick ${direction}`;

              const ignoredFlickParams: string[] = [];
              if (args.durationMs !== undefined) ignoredFlickParams.push('durationMs');
              if (args.velocity !== undefined) ignoredFlickParams.push('velocity');
              if (args.curved !== undefined) ignoredFlickParams.push('curved');
              if (args.arcFactor !== undefined) ignoredFlickParams.push('arcFactor');
              const ignoredNote = ignoredFlickParams.length > 0
                ? `- ⚠️ Ignored params: cardinal flick/scroll ignores ${ignoredFlickParams.join(', ')}; pass explicit x1/y1/x2/y2 for timed/curved drags.`
                : undefined;

              const shouldSettle = args.settle !== false;
              const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
              const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
                baselineXml: baselineSource?.xml,
                initialDumpSource: baselineSource?.dumpSource,
                settle: shouldSettle,
                settleTimeoutMs,
                signal,
                healthCheckWhenSkipped: false,
                reportPostObservation: true,
                announceAnomalyOnlyOnContactSuccess: false,
              });

              const revealsContentMap = {
                up: 'below',
                down: 'above',
                left: 'right',
                right: 'left',
              } as const;
              const revealsContent = shouldSettle ? revealsContentMap[direction] : undefined;
              const cardLines = [
                revealsContent !== undefined
                  ? `⚡ **Flick:** \`${direction.toUpperCase()}\` — finger ${direction}, reveals content ${revealsContent === 'below' || revealsContent === 'above' ? revealsContent : `to the ${revealsContent}`} · ${result.durationMs}ms`
                  : `⚡ **Flick:** \`${direction.toUpperCase()}\` — finger ${direction}; settle skipped · ${result.durationMs}ms`,
                trajectoryLine,
                '- ⚙️ Physics: Refresh-calibrated flick decay',
              ];

              const payload = {
                action: 'flick',
                direction,
                ...(revealsContent !== undefined ? { revealsContent } : {}),
                trajectory: targetObj,
                durationMs: result.durationMs,
                success: result.success,
                actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
                postObservation: evidence.postObservation,
                actionEvidence: formatActionEvidence(result.success, evidence.postObservation),
                ...(ignoredNote ? { ignoredNote } : {}),
                ...settlePayloadFields(evidence),
                driftAlert: evidence.driftAlert || undefined,
                anomalyWarning: evidence.anomalyWarning || undefined,
                nextElementsSummary: evidence.nextStateSummary || undefined,
                summary: cardLines.join('\n'),
              };
              return jsonCard(payload);
            }

            const rawX1 = args.x1 ?? args.x ?? args.startX;
            const rawY1 = args.y1 ?? args.y ?? args.startY;
            const rawX2 = args.x2;
            const rawY2 = args.y2;
            const x1 = parseNumeric(rawX1, 'x1');
            const y1 = parseNumeric(rawY1, 'y1');
            const x2 = parseNumeric(rawX2, 'x2');
            const y2 = parseNumeric(rawY2, 'y2');
            let durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            if (velocity === 'fast' && durationMs === undefined) {
              durationMs = 120;
            }

            const curved = args.curved === true || args.arcFactor !== undefined;
            const arcFactor = args.arcFactor !== undefined ? parseNumeric(args.arcFactor, 'arcFactor') : undefined;

            const result = curved
              ? await ctx.touchEngine.swipeCurve(x1, y1, x2, y2, { arcFactor, durationMs, ...(signal ? { signal } : {}) }, serial)
              : await ctx.touchEngine.swipe(x1, y1, x2, y2, durationMs, serial, signal);

            const targetObj = result.target as { from: Point; to: Point } | undefined;
            const from = targetObj?.from ?? { x: x1, y: y1 };
            const to = targetObj?.to ?? { x: x2, y: y2 };
            const distancePx = Math.round(Math.hypot(to.x - from.x, to.y - from.y));
            const motionType = curved ? 'Curved Bezier Swipe' : (velocity === 'fast' ? 'Fast Inertial Swipe' : 'Linear Swipe / Drag');
            const dynamics = curved
              ? `Cubic Bezier curve (arc factor: ${arcFactor ?? 0.15})`
              : (velocity === 'fast' ? 'Rapid fling velocity with high terminal momentum' : 'Natural velocity decay with ergonomic ease-out');

            const shouldSettle = args.settle !== false;
            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              initialDumpSource: baselineSource?.dumpSource,
              settle: shouldSettle,
              settleTimeoutMs,
              signal,
              healthCheckWhenSkipped: false,
              reportPostObservation: true,
              announceAnomalyOnlyOnContactSuccess: false,
            });

            const cardLines = [
              `👆 **${motionType}:** (${from.x}, ${from.y}) → (${to.x}, ${to.y}) · ${result.durationMs}ms`,
              `- 📏 Distance: ${distancePx}px`,
              `- ⚙️ Dynamics: ${dynamics}`,
            ];

            const payload = {
              action: 'swipe',
              motionType,
              from,
              to,
              distancePx,
              durationMs: result.durationMs,
              success: result.success,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              postObservation: evidence.postObservation,
              actionEvidence: formatActionEvidence(result.success, evidence.postObservation),
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

    case 'devgen_pinch':
    case 'devgen_lite_pinch': {
            const direction = args.direction as 'in' | 'out';
            if (direction !== 'in' && direction !== 'out') {
              throw new Error(`Invalid pinch direction: '${direction}'. Must be 'in' or 'out'.`);
            }
            const centerX = args.centerX !== undefined ? parseNumeric(args.centerX, 'centerX') : undefined;
            const centerY = args.centerY !== undefined ? parseNumeric(args.centerY, 'centerY') : undefined;
            const distance = args.distance !== undefined ? parseNumeric(args.distance, 'distance') : undefined;
            const angleDegrees = args.angleDegrees !== undefined ? parseNumeric(args.angleDegrees, 'angleDegrees') : undefined;
            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);

            ctx.invalidateSettledFreshness(serial);
            const result = await ctx.touchEngine.pinch(
              direction,
              {
                centerX,
                centerY,
                distance,
                angleDegrees,
                durationMs,
                ...(signal ? { signal } : {}),
              },
              serial
            ).finally(() => {
              ctx.invalidateSettledFreshness(serial);
            });
            const healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
            const gestureLabel = direction === 'out' ? 'Pinch-Out (Zoom In)' : 'Pinch-In (Zoom Out)';
            const cardLines = [
              `🤏 **${gestureLabel}:** \`${direction}\` · ${result.durationMs}ms`,
              `- 👆 Finger 1: (${result.finger1.from.x}, ${result.finger1.from.y}) → (${result.finger1.to.x}, ${result.finger1.to.y})`,
              `- 👆 Finger 2: (${result.finger2.from.x}, ${result.finger2.from.y}) → (${result.finger2.to.x}, ${result.finger2.to.y})`,
              `- ⚙️ Dispatch Mode: ${result.dispatchMode}`,
              result.dispatchMode === 'dual_pointer_helper'
                ? '- ℹ️ Evidence limits: Dual-pointer helper reported completion; app reception and intended zoom outcome are unverified.'
                : '- ℹ️ Evidence limits: Parallel swipe fallback was used; synchronized dual-pointer reception and intended zoom outcome are unverified.',
            ];

            const payload = {
              action: 'pinch',
              direction,
              dispatchMode: result.dispatchMode,
              durationMs: result.durationMs,
              finger1: result.finger1,
              finger2: result.finger2,
              success: result.success,
              actionEvidence: formatActionEvidence(result.success, 'NOT_REQUESTED'),
              healthAlert: healthAlert || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

    case 'devgen_input_text':
    case 'devgen_lite_input_text': {
            if (args.text === undefined || args.text === null) {
              throw new Error('Parameter "text" is required for devgen_lite_input_text.');
            }
            const text = String(args.text);
            const isAutoSubmit = args.submit === true;
            const dismissOverriddenBySubmit = isAutoSubmit && args.dismissKeyboard === true;
            const dismissKeyboard = isAutoSubmit ? false : args.dismissKeyboard !== false;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            if (args.clearFirst === true) {
              const clearCount = args.clearCount !== undefined ? parseNumeric(args.clearCount, 'clearCount') : undefined;
              ctx.invalidateSettledFreshness(serial);
              await ctx.touchEngine.clearFocusedInput(clearCount, serial, targetPackage, signal);
            } else if (args.clearCount !== undefined) {
              throw new Error('Parameter "clearCount" requires "clearFirst: true".');
            }
            // The baseline only answers "did the field change?", so it needs a read, not a settled read: a settle
            // watch here would repeat the work the post-input observation already pays for.
            const baselineSource = await ctx.readInteractionSource(serial, targetPackage, false);
            ctx.invalidateSettledFreshness(serial);
            const verifyDelivery = args.verifyDelivery !== false;
            const shouldSettle = args.settle !== false;
            let result;
            try {
              result = await ctx.touchEngine.inputText(text, {
                dismissKeyboard,
                serial,
                packageName: targetPackage,
                verifyDelivery,
                ...(signal ? { signal } : {}),
              });
            } catch (err) {
              if (err instanceof TextInputError) {
                const safeError = FrictionLogger.sanitizeError(err.message, args);
                FrictionLogger.record({
                  timestamp: new Date().toISOString(),
                  toolName: name,
                  errorMessage: safeError,
                  type: 'ERROR',
                  targetPackage,
                  serial: typeof args.serial === 'string' ? args.serial : undefined,
                  argsSummary: FrictionLogger.sanitizeArgs(args),
                });
                const errLines = [
                  `❌ **Input Text Failed:** \`${err.code}\``,
                  `- Error: ${safeError}`,
                  `- Payload: ${Array.from(text).length} char${Array.from(text).length === 1 ? '' : 's'}`,
                  ...(err.clipboardCleanup ? [`- 🧹 Clipboard cleanup: \`${err.clipboardCleanup}\``] : []),
                ];
                const errPayload = {
                  action: 'input_text',
                  success: false,
                  code: err.code,
                  error: safeError,
                  payloadLength: Array.from(text).length,
                  characterCount: Array.from(text).length,
                  verificationPerformed: verifyDelivery,
                  ...(err.pasteVerification ? { pasteVerification: err.pasteVerification } : {}),
                  ...(err.clipboardCleanup ? { clipboardCleanup: err.clipboardCleanup } : {}),
                  ...(err.clipboardCleanupDetail ? { clipboardCleanupDetail: err.clipboardCleanupDetail } : {}),
                  summary: errLines.join('\n'),
                };
                return { ...jsonCard(errPayload), isError: true };
              }
              throw err;
            }

            let autoSubmitNote = '';
            if (isAutoSubmit) {
              const submitOut = await ctx.bridge.executeShell(serial, 'input keyevent 66', undefined, false, signal);
              assertShellOutputSucceeded(submitOut, 'Auto-submit keyevent 66');
              autoSubmitNote = '- ↩️ Auto-Submit: Dispatched ENTER (keyevent 66)';
              if (dismissOverriddenBySubmit) {
                autoSubmitNote += ' (dismissKeyboard: true ignored while submit is true)';
              }
            }

            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : 800;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              initialDumpSource: baselineSource?.dumpSource,
              initialSnapshot: dismissKeyboard ? undefined : result.verificationSnapshot,
              redactValues: dismissKeyboard ? undefined : [text],
              settle: shouldSettle,
              settleTimeoutMs,
              signal,
              healthCheckWhenSkipped: false,
              reportPostObservation: true,
              announceAnomalyOnlyOnContactSuccess: true,
              contactSucceeded: result.success,
            });

            const targetMeta =
              result.target && typeof result.target === 'object' && 'method' in result.target
                ? result.target
                : undefined;
            const dispatchMethod = targetMeta?.method ?? 'unknown';
            const rawDetails = typeof result.details === 'string' ? result.details : '';
            const observation = normalizeInputObservation(rawDetails, result.pasteVerification, verifyDelivery);
            const clearPerformed = args.clearFirst === true;
            const codePointCount = Array.from(text).length;
            const charLabel = `${codePointCount} char${codePointCount === 1 ? '' : 's'}`;
            const cleanupMatch = /\[Clipboard cleanup:\s*([^\]]+)\]/.exec(rawDetails);
            const clipboardCleanupStatus = result.clipboardCleanup ?? cleanupMatch?.[1]?.trim();
            const dismissMatch = /\[Keyboard dismissal:\s*([^;\]]+)(?:;\s*Back key dispatch confirmed:\s*([^\]]+))?\]/.exec(rawDetails);

            const cardLines = [
              `⌨️ **Input Text:** \`${dispatchMethod}\` · ${charLabel} · ${result.durationMs}ms`,
              `- 👁️ Observation: \`${observation.status}\`${observation.note ? ` — ${observation.note}` : ''}`,
              ...(clearPerformed ? ['- 🧹 Clear first: `true`'] : []),
              ...(autoSubmitNote ? [autoSubmitNote] : []),
              ...(clipboardCleanupStatus ? [`- 🧹 Clipboard cleanup: \`${clipboardCleanupStatus}\``] : []),
              ...(dismissMatch
                ? [`- ⌨️ Keyboard dismissal: \`${dismissMatch[1].trim()}\`${dismissMatch[2] ? ` (Back key dispatch confirmed: \`${dismissMatch[2].trim()}\`)` : ''}`]
                : []),
            ];

            const payload = {
              action: 'input_text',
              success: result.success,
              payloadLength: codePointCount,
              characterCount: codePointCount,
              dispatchMethod,
              verificationPerformed: verifyDelivery,
              verificationStatus: observation.status,
              ...(result.pasteVerification ? { pasteVerification: result.pasteVerification } : {}),
              isAutoSubmit,
              dismissKeyboard,
              durationMs: result.durationMs,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              postObservation: evidence.postObservation,
              actionEvidence: formatActionEvidence(result.success, evidence.postObservation),
              details: result.details,
              ...(result.clipboardCleanup ? { clipboardCleanup: result.clipboardCleanup } : {}),
              ...(result.clipboardCleanupDetail ? { clipboardCleanupDetail: result.clipboardCleanupDetail } : {}),
              autoSubmit: autoSubmitNote || undefined,
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

          default:
      return undefined;
  }
}
