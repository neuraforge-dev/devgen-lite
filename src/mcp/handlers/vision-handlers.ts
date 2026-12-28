import crypto from 'node:crypto';
import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric, BLANK_FRAME_NOTICE } from './handler-context.js';
import { formatWindowTelemetry, describeScreenRead } from '../../device/adb-bridge.js';
import { isAbortError } from '../../device/runtime-constants.js';
import type { ScreenContext, HierarchySnapshot } from '../../types/device.js';
import { UiNodeFinder } from '../../touch/ui-node-finder.js';
import { createInspectionEvidence, formatInspectionEvidence, type InspectionMeasurement } from './inspection-evidence.js';

/**
 * Long-edge cap applied when a caller states no resolution. A full-resolution still of a high-density screen is a
 * multi-megabyte payload, so the default stays reviewable while an explicit scale or maxDimension overrides it.
 */
const DEFAULT_CAPTURE_MAX_DIMENSION = 1440;

export async function handleVisionTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'devgen_capture_screen':
    case 'devgen_lite_capture_screen': {
            if (args.crop && typeof args.crop === 'object') {
              const c = args.crop as Record<string, unknown>;
              args.x ??= c.x;
              args.y ??= c.y;
              args.width ??= c.width;
              args.height ??= c.height;
            }
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            const cropFields = ['x', 'y', 'width', 'height'] as const;
            const suppliedCropFields = [
              ...(args.x !== undefined ? ['x'] : []),
              ...(args.y !== undefined ? ['y'] : []),
              ...(args.width !== undefined ? ['width'] : []),
              ...(args.height !== undefined ? ['height'] : []),
            ];

            if (suppliedCropFields.length > 0 && suppliedCropFields.length < cropFields.length) {
              throw new Error(
                `Incomplete crop region: received ${suppliedCropFields.join(', ')}. Supply all four of x, y, width and height, or none of them for a full-screen capture.`
              );
            }

            if (suppliedCropFields.length === cropFields.length) {
              const x = parseNumeric(args.x, 'x');
              const y = parseNumeric(args.y, 'y');
              const width = parseNumeric(args.width, 'width');
              const height = parseNumeric(args.height, 'height');
              if (width <= 0 || height <= 0) {
                throw new Error(`Crop dimensions must be positive (received width=${width}, height=${height}).`);
              }
              if (x < 0 || y < 0) {
                throw new Error(`Crop coordinates cannot be negative (received x=${x}, y=${y}).`);
              }

              const [cropped, focused] = await Promise.all([
                ctx.captureService.captureRegion({
                  x,
                  y,
                  width,
                  height,
                  serial,
                  ...(signal ? { signal } : {}),
                }),
                ctx.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' })),
              ]);

              const telemetry = formatWindowTelemetry(focused, targetPackage);
              const headerText = telemetry.driftNotice
                ? `${telemetry.header}\n${telemetry.driftNotice}`
                : telemetry.header;

              const actualCrop = cropped.region;
              const isBlank = Boolean(cropped.isBlank);
              const payload = {
                isRegionalCrop: true,
                crop: actualCrop,
                requestedCrop: { x, y, width, height },
                width: cropped.width,
                height: cropped.height,
                screenWidth: cropped.screenWidth,
                screenHeight: cropped.screenHeight,
                dimensions: `${cropped.width}x${cropped.height}`,
                byteLength: cropped.byteLength,
                latencyMs: cropped.latencyMs,
                capturedAt: cropped.timestamp,
                isBlank,
                activeWindow: focused,
                isDrift: telemetry.isDrift,
                targetPackage,
                header: headerText,
              };

              const cropTextLines = [
                headerText,
                `📸 **Regional Screen Crop:** [${actualCrop.x},${actualCrop.y}][${actualCrop.x + actualCrop.width},${actualCrop.y + actualCrop.height}] (${cropped.width}x${cropped.height} px, ${cropped.latencyMs}ms)`,
              ];
              if (isBlank) {
                cropTextLines.push(BLANK_FRAME_NOTICE);
              }

              return {
                structuredContent: payload,
                content: [
                  {
                    type: 'image',
                    data: cropped.base64,
                    mimeType: 'image/png',
                  },
                  {
                    type: 'text',
                    text: cropTextLines.join('\n'),
                  },
                ],
              };
            }

            const scale = args.scale !== undefined ? parseNumeric(args.scale, 'scale') : undefined;
            const maxDimension = args.maxDimension !== undefined ? parseNumeric(args.maxDimension, 'maxDimension') : undefined;
            // An explicit scale (including 1 for native resolution) or maxDimension is the caller's own resolution
            // decision and is never capped here; only a call that states no resolution gets the default cap.
            const effectiveMaxDimension = maxDimension ?? (scale === undefined ? DEFAULT_CAPTURE_MAX_DIMENSION : undefined);
            const force = args.force === true;

            if (scale !== undefined && (scale < 0.05 || scale > 1.0)) {
              throw new Error(`Scale parameter must be between 0.05 and 1.0 (received ${scale}).`);
            }
            if (maxDimension !== undefined && maxDimension <= 0) {
              throw new Error(`maxDimension parameter must be positive (received ${maxDimension}).`);
            }

            const scaleKey = `scale:${scale ?? 'none'}|max:${effectiveMaxDimension ?? 'none'}`;
            const cachedVisual = ctx.lastScreenVisualHash.get(serial);
            const rawHashMatch = !force && cachedVisual?.rawHash && cachedVisual.scaleKey === scaleKey
              ? cachedVisual.rawHash
              : undefined;

            const [frame, focused] = await Promise.all([
              ctx.captureService.captureFrame({
                serial,
                scale,
                maxDimension: effectiveMaxDimension,
                checkBlank: true,
                ...(rawHashMatch !== undefined ? { rawHashMatch } : {}),
                ...(signal ? { signal } : {}),
              }),
              ctx.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' })),
            ]);

            const telemetry = formatWindowTelemetry(focused, targetPackage);
            const headerText = telemetry.driftNotice
              ? `${telemetry.header}\n${telemetry.driftNotice}`
              : telemetry.header;

            // 🛡️ Server-Side Visual Deduplication & Pre-Decode Raw-Hash Short-Circuit
            const preDecodedMatch = frame.shortCircuited === true && cachedVisual !== undefined;
            const frameHash = preDecodedMatch
              ? cachedVisual.hash
              : crypto.createHash('sha256').update(frame.buffer).digest('hex').slice(0, 16);
            const isBlank = preDecodedMatch
              ? Boolean(cachedVisual.isBlank)
              : Boolean(frame.isBlank);
            const byteLength = preDecodedMatch && cachedVisual.byteLength !== undefined
              ? cachedVisual.byteLength
              : frame.byteLength;
            const isIdentical = preDecodedMatch || (cachedVisual !== undefined && cachedVisual.hash === frameHash);

            if (isIdentical && !force) {
              if (!preDecodedMatch && frame.rawHash) {
                ctx.lastScreenVisualHash.set(serial, {
                  hash: frameHash,
                  timestamp: Date.now(),
                  rawHash: frame.rawHash,
                  scaleKey,
                  isBlank,
                  width: frame.width,
                  height: frame.height,
                  byteLength: frame.byteLength,
                });
              }
              const payload = {
                isIdentical: true,
                visualHash: frameHash,
                latencyMs: frame.latencyMs,
                capturedAt: frame.timestamp,
                byteLength,
                isBlank,
                activeWindow: focused,
                isDrift: telemetry.isDrift,
                targetPackage,
                header: headerText,
                message: 'Full Base64 payload omitted (identical visual hash).',
              };
              const dedupTextLines = [
                headerText,
                `📸 **Screen Capture (Identical):** Visual hash \`${frameHash}\``,
                `ℹ️ Full Base64 payload omitted (identical visual hash).`,
              ];
              if (isBlank) {
                dedupTextLines.push(BLANK_FRAME_NOTICE);
              }
              return {
                structuredContent: payload,
                content: [
                  {
                    type: 'text',
                    text: dedupTextLines.join('\n'),
                  },
                ],
              };
            }

            ctx.lastScreenVisualHash.set(serial, {
              hash: frameHash,
              timestamp: Date.now(),
              rawHash: frame.rawHash,
              scaleKey,
              isBlank,
              width: frame.width,
              height: frame.height,
              byteLength: frame.byteLength,
            });

            let downscaleNotice = '';
            if (frame.scale < 1.0 && frame.originalWidth !== undefined && frame.originalHeight !== undefined) {
              downscaleNotice = `\nScaled from ${frame.originalWidth}x${frame.originalHeight} to ${frame.width}x${frame.height} px (scale: ${frame.scale}). Token cost and savings depend on the client and model and are not measured here.`;
            }

            const fullPayload = {
              isIdentical: false,
              visualHash: frameHash,
              width: frame.width,
              height: frame.height,
              dimensions: `${frame.width}x${frame.height}`,
              orientation: frame.orientation,
              scale: frame.scale,
              originalWidth: frame.originalWidth,
              originalHeight: frame.originalHeight,
              byteLength: frame.byteLength,
              latencyMs: frame.latencyMs,
              capturedAt: frame.timestamp,
              isBlank,
              activeWindow: focused,
              isDrift: telemetry.isDrift,
              targetPackage,
              header: headerText,
              downscaleNotice: downscaleNotice || undefined,
            };

            const captureTextLines = [
              headerText,
              `📸 **Screen Capture:** ${frame.width}x${frame.height} px (${frame.orientation}) | Hash: \`${frameHash}\` | Latency: ${frame.latencyMs}ms`,
            ];
            if (downscaleNotice) {
              captureTextLines.push(downscaleNotice.trim());
            }
            if (isBlank) {
              captureTextLines.push(BLANK_FRAME_NOTICE);
            }

            return {
              structuredContent: fullPayload,
              content: [
                {
                  type: 'image',
                  data: frame.base64,
                  mimeType: 'image/png',
                },
                {
                  type: 'text',
                  text: captureTextLines.join('\n'),
                },
              ],
            };
          }

    case 'devgen_inspect_screen':
    case 'devgen_lite_inspect_screen': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const requestedTarget = ctx.resolveTargetPackage(args.targetPackage);
            // Overlap independent device reads without changing hierarchy identity checks.
            const keyboardState = ctx.bridge.getKeyboardState(serial, undefined, true)
              .then(data => ({ status: 'AVAILABLE', data, reason: null }) satisfies InspectionMeasurement)
              .catch((e: Error) => ({ status: 'UNAVAILABLE', data: null, reason: e.message }) satisfies InspectionMeasurement);
            // A settled hierarchy read that a recent contact already paid for is reused instead of dumping the
            // same screen a second time, unless fresh: true is explicitly requested to force a live dump.
            // The reused tree declares its provenance, so a cached read is never
            // presented as a fresh dump; a cold cache keeps the single live read this tool has always taken.
            const forceFresh = args.fresh === true || args.forceFresh === true;
            const reusedRead = forceFresh ? undefined : ctx.getSettledFreshness(serial, requestedTarget);
            const screenContext: ScreenContext = reusedRead
              ? { ...reusedRead, readProvenance: 'REUSED_SETTLED_READ' }
              : await ctx.bridge.readScreenContext(serial, { settle: forceFresh });
            const xml = screenContext.xml;
            const focused = {
              packageName: screenContext.consistent ? screenContext.foregroundPackage : '',
              activityName: screenContext.foregroundActivity,
            };
            const targetPkg = requestedTarget || focused.packageName;
            const isVerbose = args.verbose === true;
            const showAllTexts = args.allTexts === true || isVerbose;
            const inspection = UiNodeFinder.getCompactInspection(xml, targetPkg || undefined, {
              allTexts: showAllTexts,
              verbose: isVerbose,
            });

            const lines: string[] = [];
            const notRequested: InspectionMeasurement = { status: 'NOT_REQUESTED', data: null, reason: 'Not requested' };
            let icons: InspectionMeasurement = notRequested;
            let layoutShift: InspectionMeasurement = notRequested;
            const readProblem = describeScreenRead(screenContext);
            if (readProblem) {
              lines.push(`⚠️ Screen identity unconfirmed: ${readProblem}.`);
            }

            const complexity = UiNodeFinder.computeTreeComplexity(xml, targetPkg || undefined);
            const redundantText = complexity.redundantContainers > 0 ? `, ${complexity.redundantContainers} single-child wrapper(s)` : '';
            lines.push(
              `🏗️ Tree Architecture: ${complexity.totalNodes} nodes, max depth ${complexity.maxDepth}${redundantText}`
            );

            // 📐 Touch Target Ergonomics & Human Finger Comfort
            if (inspection.smallTargetWarnings && inspection.smallTargetWarnings.length > 0) {
              lines.push(
                `📐 Target Bounds Observation (<80px width or height):\n` +
                `Found ${inspection.smallTargetWarnings.length} element(s) meeting the pixel-size heuristic. Density conversion is unavailable; dp compliance is not verified:\n` +
                inspection.smallTargetWarnings.slice(0, 5).map((w) => `  ⚠️ ${w}`).join('\n')
              );
            }

            // ⚡ Tight Spacing / Accidental Tap Risk
            if (inspection.tightSpacingAlerts && inspection.tightSpacingAlerts.length > 0) {
              lines.push(
                `⚡ Center Proximity Observation (<45px; first 40 clickable candidates, up to 5 pairs):\n` +
                `Accidental-tap risk is not verified by center distance alone.\n` +
                inspection.tightSpacingAlerts.slice(0, 3).map((a) => `  ⚠️ Closely clustered: ${a}`).join('\n')
              );
            }

            // ✂️ Text Truncation & Ellipsis Detection
            if (inspection.truncatedTexts && inspection.truncatedTexts.length > 0) {
              lines.push(
                `✂️ Literal Trailing Ellipsis Observed (truncation/clipping is not verified):\n` +
                inspection.truncatedTexts.slice(0, 4).map((t) => `  • "${t}"`).join('\n')
              );
            }

            if (inspection.unlabeledCount > 0) {
              lines.push(`• Unlabeled Icons: Found ${inspection.unlabeledCount} clickable icon button(s) without text.`);
            }
            if (inspection.scrollAreas.length > 0) {
              lines.push(
                `📜 Scrollable Horizon: Found ${inspection.scrollAreas.length} scrollable container(s):\n` +
                  inspection.scrollAreas
                    .map((s) => `  • ${s.orientation.toUpperCase()} container at ${s.bounds} (${s.suggestedAction})`)
                    .join('\n')
              );
            }

            const keyboard = await keyboardState;
            const kb = keyboard.data as { isKeyboardOpen?: boolean; keyboardVisible?: boolean; keyboardHeight?: number; occludedY?: number | null; probeSucceeded?: boolean; probeError?: string } | null;
            const keyboardProbeFailed = keyboard.status === 'AVAILABLE' && kb?.probeSucceeded === false;
            const effectiveKeyboard: InspectionMeasurement = keyboardProbeFailed
              ? { status: 'UNAVAILABLE', data: null, reason: kb?.probeError || 'Keyboard visibility probe failed.' }
              : keyboard;
            if (effectiveKeyboard.status === 'UNAVAILABLE') {
              lines.push(`Measurement keyboard: UNAVAILABLE${effectiveKeyboard.reason ? ` (${effectiveKeyboard.reason})` : ''}`);
            }
            const keyboardVisible = effectiveKeyboard.status === 'AVAILABLE' && kb ? Boolean(kb.keyboardVisible ?? kb.isKeyboardOpen) : false;
            if (effectiveKeyboard.status === 'AVAILABLE' && kb) {
              if (keyboardVisible) {
                lines.push(kb.occludedY === null
                  ? `⌨️ Active Keyboard: Open (keyboardVisible: true); occlusion boundary is unavailable.`
                  : `⌨️ Active Keyboard: Open (keyboardVisible: true). Reported boundary Y=${kb.occludedY} (${kb.keyboardHeight}px tall); individual element occlusion is not verified.`);
              } else {
                lines.push(`⌨️ Keyboard: Closed (keyboardVisible: false).`);
              }
            }
            const activeKeyboard: InspectionMeasurement = effectiveKeyboard.status === 'AVAILABLE' && kb
              ? {
                  status: 'AVAILABLE',
                  data: {
                    ...kb,
                    keyboardVisible,
                    ...(!keyboardVisible ? { occludedY: undefined } : {}),
                  },
                  reason: null,
                }
              : effectiveKeyboard;

            if (args.includeIcons === true) {
              try {
                const iconRes = await ctx.motionTracker.inspectVisualIcons({
                  serial,
                });
                icons = { status: 'AVAILABLE', data: iconRes, reason: null };
                if (iconRes.icons.length > 0) {
                  lines.push(
                    `🎨 Visual Icon Recognition (${iconRes.totalFound} found):\n` +
                    iconRes.icons.slice(0, 10).map((ic) => `  • [${ic.className}] at (${ic.center.x}, ${ic.center.y}) [${ic.width}x${ic.height}px]${ic.resourceId ? ` id=${ic.resourceId}` : ''}`).join('\n')
                  );
                }
              } catch (e) {
                icons = { status: 'UNAVAILABLE', data: null, reason: (e as Error).message };
                lines.push(`🎨 Visual Icon Recognition: ⚠️ Could not run icon inspection: ${(e as Error).message}`);
              }
            }

            if (args.trackLayoutShift === true) {
              try {
                const sampleWindowMs = typeof args.sampleWindowMs === 'number' ? args.sampleWindowMs : 600;
                const shiftRes = await ctx.motionTracker.detectLayoutShift({
                  sampleWindowMs,
                  serial,
                  ...(signal ? { signal } : {}),
                });
                layoutShift = { status: 'AVAILABLE', data: shiftRes, reason: null };
                lines.push(
                  shiftRes.hasLayoutShift
                    ? `⚠️ Layout Shift Radar: Layout displacement detected (Max: ${shiftRes.maxShiftPx}px, Risk: ${shiftRes.risk})`
                    : `Layout Shift Radar: No displacement meeting the detection thresholds was detected between sampled observations (requested pause: ${shiftRes.sampleWindowMs}ms). Stability between observations is not verified.`
                );
              } catch (e) {
                layoutShift = { status: 'UNAVAILABLE', data: null, reason: (e as Error).message };
                lines.push(`⚠️ Layout Shift Radar: Could not measure layout shift: ${(e as Error).message}`);
              }
            }

            const evidence = createInspectionEvidence(serial, screenContext, targetPkg, {
              hierarchyDerived: { status: 'AVAILABLE', data: { inspection, complexity }, reason: null },
              contactHistory: { status: 'UNAVAILABLE', data: null, reason: 'Stateless bridge does not record contact history.' },
              sourceTextMatches: { status: 'UNAVAILABLE', data: null, reason: 'Source text matching is disabled in DevGen Lite.' },
              keyboard: activeKeyboard, icons, layoutShift,
            }, lines);
            return {
              structuredContent: evidence,
              content: [
                {
                  type: 'text',
                  text: formatInspectionEvidence(evidence),
                },
              ],
            };
          }

    case 'devgen_wait_for_change':
    case 'devgen_lite_wait_for_change': {
            const hasMaxWait = args.maxWaitMs !== undefined;
            const rawWait = hasMaxWait ? args.maxWaitMs : args.timeoutMs;
            const requestedWaitMs =
              rawWait !== undefined ? parseNumeric(rawWait, hasMaxWait ? 'maxWaitMs' : 'timeoutMs') : 1500;
            const maxWaitMs = Math.max(100, Math.min(requestedWaitMs, 10000));
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const startTime = Date.now();
            const deadlineAt = startTime + maxWaitMs;
            let baselineSnapshot: HierarchySnapshot | undefined;
            let initialXml = '';
            try {
              initialXml = await ctx.bridge.dumpUiHierarchy(serial, {
                forceFresh: true,
                signal,
                deadlineAt,
                onSnapshot: (snap) => { baselineSnapshot = snap; },
              });
            } catch (err) {
              ctx.invalidateSettledFreshness(serial);
              if (signal?.aborted || !isAbortError(err)) {
                throw err;
              }
              initialXml = '';
            }

            if (!initialXml || !initialXml.trim()) {
              ctx.invalidateSettledFreshness(serial);
              const reason = 'EMPTY_BASELINE_DUMP';
              const text = '❌ Baseline UI hierarchy dump was empty or unavailable (DevGenInspect and uiautomator returned no complete hierarchy XML); cannot watch for changes.';
              return {
                isError: true,
                structuredContent: {
                  unavailable: true,
                  reason,
                  transitionOccurred: false,
                  settled: false,
                  maxWaitMs,
                  ...(requestedWaitMs !== maxWaitMs ? { requestedMaxWaitMs: requestedWaitMs } : {}),
                },
                content: [{ type: 'text', text }],
              };
            }

            const settled = await ctx.bridge
              .waitForScreenSettled(
                serial,
                initialXml,
                maxWaitMs,
                undefined,
                undefined,
                {
                  initialDumpSource: baselineSnapshot?.dumpSource,
                  signal,
                  deadlineAt,
                }
              )
              .finally(() => {
                ctx.invalidateSettledFreshness(serial);
              });

            const delta = UiNodeFinder.computeHierarchyDelta(initialXml, settled.settledXml);
            const inspection = UiNodeFinder.getCompactInspection(settled.settledXml);
            const effectiveDumpSource = settled.dumpSource ?? baselineSnapshot?.dumpSource;
            const effectiveFallbackReason = settled.fallbackReason ?? baselineSnapshot?.fallbackReason;
            const allPollsFailed = settled.validPostBaselineReads === 0 && (settled.failedPollCount ?? 0) > 0;
            const noPostPollCompleted = settled.validPostBaselineReads === 0 && !settled.settled;

            const lines: string[] = [];
            if (allPollsFailed) {
              lines.push(
                `⚠️ No valid post-baseline hierarchy reads (${settled.failedPollCount} failed poll(s) in ${settled.settleLatencyMs}ms); screen state could not be verified.`
              );
            } else if (settled.transitionOccurred) {
              const singleChangeCaveat = settled.settleEvidence === 'SINGLE_CHANGE_AFTER_400MS'
                ? ', single change after 400ms, stability not proven'
                : '';
              lines.push(`🔄 Screen Transition Detected (${settled.settleLatencyMs}ms${singleChangeCaveat})`);
            } else if (noPostPollCompleted) {
              lines.push(
                `⏳ Wait budget exhausted before a confirming post-baseline dump completed (${settled.settleLatencyMs}ms); screen state not verified.`
              );
            } else {
              lines.push(
                `⏹️ Screen Static (${settled.settleLatencyMs}ms — hierarchy XML unchanged; visual-only/WebView changes are not detected)`
              );
            }

            if (requestedWaitMs !== maxWaitMs) {
              lines.push(`ℹ️ Effective wait budget clamped to ${maxWaitMs}ms (requested ${requestedWaitMs}ms; allowed 100-10000ms).`);
            }
            if (effectiveDumpSource && effectiveDumpSource !== 'devgen_inspect') {
              const reasonSuffix = effectiveFallbackReason ? ` (${effectiveFallbackReason})` : '';
              lines.push(`ℹ️ Hierarchy fallback: ${effectiveDumpSource}${reasonSuffix}`);
            }
            if (!settled.settled && !allPollsFailed && !noPostPollCompleted) {
              lines.push(
                '⚠️ The hierarchy was still changing when the wait budget ended; the newest dump is what the device shows now, not a confirmed stable state.'
              );
            }

            const hasReportedDelta =
              delta.addedClickables.length > 0 ||
              delta.removedClickables.length > 0 ||
              delta.addedInputs.length > 0 ||
              delta.removedInputs.length > 0 ||
              delta.addedTexts.length > 0 ||
              delta.removedTexts.length > 0;

            if (delta.addedClickables.length > 0) {
              lines.push(`➕ Added Actions: ${delta.addedClickables.map((a) => `"${a}"`).join(', ')}`);
            }
            if (delta.removedClickables.length > 0) {
              lines.push(`➖ Removed Actions: ${delta.removedClickables.map((a) => `"${a}"`).join(', ')}`);
            }
            if (delta.addedInputs.length > 0) {
              lines.push(`➕ Added Inputs: ${delta.addedInputs.map((i) => `"${i}"`).join(', ')}`);
            }
            if (delta.removedInputs.length > 0) {
              lines.push(`➖ Removed Inputs: ${delta.removedInputs.map((i) => `"${i}"`).join(', ')}`);
            }
            if (delta.addedTexts.length > 0) {
              lines.push(`➕ New Content: ${delta.addedTexts.map((t) => `"${t}"`).join(', ')}`);
            }
            if (delta.removedTexts.length > 0) {
              lines.push(`➖ Removed Content: ${delta.removedTexts.map((t) => `"${t}"`).join(', ')}`);
            }
            if (settled.transitionOccurred && !hasReportedDelta) {
              lines.push('ℹ️ Hierarchy XML changed outside top-25 visible elements (attributes/bounds or items beyond cap).');
            }

            lines.push(`🔘 Current Clickables: ${inspection.clickables.map((c) => `"${c.label}"`).join(', ') || 'None'}`);

            const waitPayload = {
              transitionOccurred: settled.transitionOccurred,
              settled: settled.settled,
              settleLatencyMs: settled.settleLatencyMs,
              settleEvidence: settled.settleEvidence,
              maxWaitMs,
              ...(requestedWaitMs !== maxWaitMs ? { requestedMaxWaitMs: requestedWaitMs } : {}),
              ...(effectiveDumpSource ? { dumpSource: effectiveDumpSource } : {}),
              ...(effectiveDumpSource && effectiveDumpSource !== 'devgen_inspect' && effectiveFallbackReason
                ? { fallbackReason: effectiveFallbackReason }
                : {}),
              ...(settled.failedPollCount ? { failedPollCount: settled.failedPollCount } : {}),
              ...(settled.validPostBaselineReads !== undefined
                ? { validPostBaselineReads: settled.validPostBaselineReads }
                : {}),
              addedClickables: delta.addedClickables,
              removedClickables: delta.removedClickables,
              addedInputs: delta.addedInputs,
              removedInputs: delta.removedInputs,
              addedTexts: delta.addedTexts,
              removedTexts: delta.removedTexts,
              currentClickables: inspection.clickables.map((c) => c.label),
              reportSections: lines,
            };

            return {
              structuredContent: waitPayload,
              content: [
                {
                  type: 'text',
                  text: lines.join('\n'),
                },
              ],
            };
          }

    default:
      return undefined;
  }
}
