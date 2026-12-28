import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric } from './handler-context.js';
import { assertSafePackageName } from '../../device/adb-bridge.js';
import type { LaunchBenchmarkResult } from '../../types/benchmark.js';
import type { GfxFrameStats } from '../../types/telemetry.js';

function formatGfxStatsSection(
  packageName: string,
  gfxStats: GfxFrameStats,
  resetRequested: boolean
): string[] {
  const fallbackNote = gfxStats.refreshRateIsFallback ? ' (fallback)' : '';
  const multiPidNote = gfxStats.multiPidDetected ? ' | multi-PID detected (single block selected)' : '';
  const out: string[] = [
    '',
    '🎞️ **Frame Smoothness (`dumpsys gfxinfo`):**',
    `• Package: \`${packageName}\` | Display: ${gfxStats.refreshRateHz}Hz (${gfxStats.frameBudgetMs}ms budget)${fallbackNote}${multiPidNote}`,
  ];

  if (gfxStats.status === 'NO_HWUI_FRAMES_OBSERVED') {
    const totalNote = gfxStats.totalFrames === 0 ? ' (Total frames rendered: 0)' : '';
    out.push(`• Status: \`NO_HWUI_FRAMES_OBSERVED\`${totalNote}`);
  } else if (gfxStats.status === 'UNAVAILABLE') {
    out.push('• Status: `UNAVAILABLE`');
  } else {
    if (gfxStats.jankyPercent !== undefined && gfxStats.jankyFrames !== undefined && gfxStats.totalFrames !== undefined) {
      out.push(`• Status: \`OK\` — ${gfxStats.jankyPercent}% jank (${gfxStats.jankyFrames}/${gfxStats.totalFrames} frames)`);
    } else if (gfxStats.totalFrames !== undefined || gfxStats.jankyFrames !== undefined) {
      const jankyText = gfxStats.jankyFrames !== undefined ? String(gfxStats.jankyFrames) : 'not measured';
      const totalText = gfxStats.totalFrames !== undefined ? String(gfxStats.totalFrames) : 'not measured';
      out.push(`• Status: \`OK\` — janky frames: ${jankyText}, total frames: ${totalText}`);
    } else {
      out.push('• Status: `OK`');
    }

    const percentiles: string[] = [];
    if (gfxStats.p50Ms !== undefined) percentiles.push(`p50 ${gfxStats.p50Ms}ms`);
    if (gfxStats.p90Ms !== undefined) percentiles.push(`p90 ${gfxStats.p90Ms}ms`);
    if (gfxStats.p95Ms !== undefined) percentiles.push(`p95 ${gfxStats.p95Ms}ms`);
    if (gfxStats.p99Ms !== undefined) percentiles.push(`p99 ${gfxStats.p99Ms}ms`);
    if (percentiles.length > 0) {
      out.push(`• Percentiles: ${percentiles.join(', ')}`);
    }

    if (gfxStats.profiledFrames !== undefined) {
      const overText =
        gfxStats.framesOverBudget !== undefined
          ? `, ${gfxStats.framesOverBudget} over ${gfxStats.frameBudgetMs}ms budget`
          : '';
      out.push(`• Profiled (` + '`PROFILEDATA`' + `): ${gfxStats.profiledFrames} frames${overText}`);
    }

    const bottlenecks: string[] = [];
    if (gfxStats.missedVsync) bottlenecks.push(`missedVsync=${gfxStats.missedVsync}`);
    if (gfxStats.highInputLatency) bottlenecks.push(`highInputLatency=${gfxStats.highInputLatency}`);
    if (gfxStats.slowUiThread) bottlenecks.push(`slowUiThread=${gfxStats.slowUiThread}`);
    if (gfxStats.slowBitmapUploads) bottlenecks.push(`slowBitmapUploads=${gfxStats.slowBitmapUploads}`);
    if (gfxStats.slowIssueDrawCommands) bottlenecks.push(`slowIssueDrawCommands=${gfxStats.slowIssueDrawCommands}`);
    if (gfxStats.frameDeadlineMissed) bottlenecks.push(`frameDeadlineMissed=${gfxStats.frameDeadlineMissed}`);
    if (bottlenecks.length > 0) {
      out.push(`• Bottlenecks: ${bottlenecks.join(', ')}`);
    }
  }

  if (resetRequested) {
    out.push(
      gfxStats.resetPerformed === true
        ? `• Counter Reset: performed (\`dumpsys gfxinfo ${packageName} reset\` after read)`
        : '• Counter Reset: failed (see warnings)'
    );
  }

  out.push(
    'ℹ️ Evidence limits: HWUI/Compose RenderThread frames only (excludes `SurfaceView`, ExoPlayer, WebGL, and compositor-only animations); adaptive/VRR panels may vary from the cached display refresh rate.'
  );
  return out;
}

export async function handleTelemetryTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolResult | undefined> {
  switch (name) {
          case 'devgen_lite_get_app_telemetry': {
            if (args.includeGfxStats !== undefined && typeof args.includeGfxStats !== 'boolean') {
              return {
                content: [
                  {
                    type: 'text',
                    text: '⚠️ Invalid argument "includeGfxStats": must be a boolean.',
                  },
                ],
                isError: true,
              };
            }
            if (args.resetGfxStats !== undefined && typeof args.resetGfxStats !== 'boolean') {
              return {
                content: [
                  {
                    type: 'text',
                    text: '⚠️ Invalid argument "resetGfxStats": must be a boolean.',
                  },
                ],
                isError: true,
              };
            }
            const includeGfxStats = args.includeGfxStats === true;
            const resetGfxStats = args.resetGfxStats === true;

            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const aliasEntries: Array<[string, unknown]> = [
              ['targetPackage', args.targetPackage],
              ['packageName', args.packageName],
              ['package', args.package],
            ];
            let explicitPackage: string | undefined;
            for (const [aliasName, aliasVal] of aliasEntries) {
              if (aliasVal === undefined) continue;
              if (typeof aliasVal !== 'string') {
                return {
                  content: [
                    {
                      type: 'text',
                      text: `⚠️ Invalid argument "${aliasName}": must be a non-empty string.`,
                    },
                  ],
                  isError: true,
                };
              }
              const trimmed = aliasVal.trim();
              if (trimmed.length === 0) {
                return {
                  content: [
                    {
                      type: 'text',
                      text: `⚠️ Invalid argument "${aliasName}": must be a non-empty string.`,
                    },
                  ],
                  isError: true,
                };
              }
              assertSafePackageName(trimmed);
              if (explicitPackage !== undefined && explicitPackage !== trimmed) {
                return {
                  content: [
                    {
                      type: 'text',
                      text: `⚠️ Conflicting package arguments: "${explicitPackage}" and "${trimmed}" (${aliasName}) do not match.`,
                    },
                  ],
                  isError: true,
                };
              }
              explicitPackage = trimmed;
            }
            const targetPackage = explicitPackage !== undefined
              ? ctx.resolveTargetPackage(explicitPackage)
              : undefined;
            const telemetry = includeGfxStats || resetGfxStats
              ? await ctx.telemetryService.collectTelemetry(targetPackage, serial, signal, {
                  includeGfxStats,
                  resetGfxStats,
                })
              : await ctx.telemetryService.collectTelemetry(targetPackage, serial, signal);
            if (!telemetry) {
              return {
                content: [
                  {
                    type: 'text',
                    text: '⚠️ Could not collect hardware telemetry for the target package.',
                  },
                ],
                isError: true,
              };
            }
            let launchResult: LaunchBenchmarkResult | undefined;
            if (args.measureLaunchSpeed === true) {
              const iterations = args.iterations !== undefined ? parseNumeric(args.iterations, 'iterations') : undefined;
              try {
                launchResult = await ctx.launchSpeedometer.benchmark({
                  serial,
                  packageName: telemetry.packageName,
                  iterations,
                  ...(signal ? { signal } : {}),
                });
              } finally {
                ctx.invalidateSettledFreshness?.(serial);
              }
            }

            const payload = {
              telemetry,
              ...(launchResult ? { launchSpeed: launchResult } : {}),
            };

            const memoryText = telemetry.ramMb !== undefined ? `${telemetry.ramMb} MB RAM` : 'not measured';
            const cpuText = telemetry.cpuPercent !== undefined ? `${telemetry.cpuPercent}% load` : 'not measured';
            let renderingText: string;
            if (telemetry.jankPercent !== undefined && telemetry.jankyFrames !== undefined && telemetry.totalFrames !== undefined) {
              renderingText = `${telemetry.jankPercent}% jank (${telemetry.jankyFrames}/${telemetry.totalFrames} frames, process lifetime)`;
            } else if (telemetry.totalFrames !== undefined || telemetry.jankyFrames !== undefined) {
              const jankyText = telemetry.jankyFrames !== undefined ? String(telemetry.jankyFrames) : 'not measured';
              const totalText = telemetry.totalFrames !== undefined ? String(telemetry.totalFrames) : 'not measured';
              const jankPctText = telemetry.jankPercent !== undefined ? `${telemetry.jankPercent}%` : 'not measured';
              renderingText = `jank ${jankPctText} (janky frames: ${jankyText}, total frames: ${totalText}, process lifetime)`;
            } else {
              renderingText = 'not measured';
            }

            const lines: string[] = [
              `📊 **Hardware Telemetry:** \`${telemetry.packageName}${telemetry.activityName ? `/${telemetry.activityName}` : ''}\``,
              `• 📱 Device: ${telemetry.deviceModel || 'Unknown Device'}`,
              `• 💾 Memory: ${memoryText}`,
              `• ⚡ CPU: ${cpuText}`,
              `• 🎞️ Rendering: ${renderingText}`,
            ];

            if ((includeGfxStats || resetGfxStats) && telemetry.gfxStats) {
              lines.push(...formatGfxStatsSection(telemetry.packageName, telemetry.gfxStats, resetGfxStats));
            }

            if (telemetry.warnings && telemetry.warnings.length > 0) {
              lines.push(`⚠️ Warnings: ${telemetry.warnings.join('; ')}`);
            }

            if (launchResult) {
              lines.push(
                `🚀 Launch Speed: Cold Start ${launchResult.coldStartMs}ms | Warm Start ${launchResult.warmStartMs}ms (${launchResult.activity})`
              );
            }

            return {
              structuredContent: payload,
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
