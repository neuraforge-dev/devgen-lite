import { AdbBridge, assertSafePackageName, createAbortError, isAbortError, runCheckedShell } from './adb-bridge.js';
import { parseGfxInfo, parseGfxSummaryCounters } from './gfxinfo-parser.js';
import type { AppTelemetry, GfxFrameStats } from '../types/telemetry.js';

export interface TelemetryCollectionOptions {
  includeGfxStats?: boolean;
  resetGfxStats?: boolean;
}

export class TelemetryService {
  private bridge: AdbBridge;

  constructor(bridge?: AdbBridge) {
    this.bridge = bridge || new AdbBridge();
  }

  /**
   * Collects real-time memory, CPU, and gfxinfo frame stats
   */
  async collectTelemetry(
    targetPackage?: string,
    targetSerial?: string,
    signal?: AbortSignal,
    options?: TelemetryCollectionOptions
  ): Promise<AppTelemetry | null> {
    // Reject unsafe package names before any shell interpolation (throws to the caller)
    if (targetPackage) {
      assertSafePackageName(targetPackage);
    }
    if (signal?.aborted) {
      throw createAbortError('Telemetry collection aborted');
    }
    const includeGfxStats = options?.includeGfxStats === true;
    const resetGfxStats = options?.resetGfxStats === true;
    const needGfxSection = includeGfxStats || resetGfxStats;
    try {
      let serial: string;
      try {
        serial = await this.bridge.resolveActiveSerial(targetSerial);
      } catch {
        return null;
      }
      const focused = targetPackage
        ? { packageName: targetPackage, activityName: '', pid: undefined }
        : await this.bridge.getFocusedApp(serial, signal);

      const packageName = focused.packageName;
      // Every probe below is scoped by package or pid, so without a resolved app the dumps would measure
      // unrelated processes; the reading is reported as unavailable rather than as someone else's numbers.
      if (!packageName) {
        return null;
      }
      const activityName = focused.activityName;
      const warnings: string[] = [];
      let pid = focused.pid;

      // If pid not resolved yet, discover it via pidof (`; true` prevents non-zero exit when no process runs)
      if (!pid) {
        try {
          const pidOut = await this.bridge.executeShell(serial, `pidof ${packageName}; true`, undefined, false, signal);
          const pids = pidOut.trim().split(/\s+/).filter((token) => /^\d+$/.test(token));
          if (pids.length > 0) {
            pid = parseInt(pids[0], 10);
          } else {
            warnings.push(`pidof returned no process id for ${packageName}; PID-scoped probes were skipped`);
          }
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            throw error;
          }
          warnings.push(`pidof failed (${describeError(error)}); PID-scoped probes were skipped`);
        }
      }

      // Execute independent OS probes concurrently to eliminate serial dumpsys latency overhead
      const [ramMb, cpuPercent, frames, deviceModel] = await Promise.all([
        this.readMemoryMb(serial, packageName, pid, warnings, signal),
        this.readCpuPercent(serial, packageName, pid, warnings, signal),
        needGfxSection
          ? this.readGfxFrameStats(serial, packageName, pid, warnings, includeGfxStats, signal)
          : this.readFrameStats(serial, packageName, pid, warnings, signal),
        this.readDeviceModel(serial, warnings),
      ]);

      let gfxStats = frames.gfxStats;
      if (resetGfxStats) {
        assertSafePackageName(packageName);
        if (signal?.aborted) {
          throw createAbortError('Telemetry reset aborted');
        }
        try {
          const resetOut = await runCheckedShell(
            this.bridge,
            serial,
            `dumpsys gfxinfo ${packageName} reset`,
            'gfxinfo reset',
            undefined,
            false,
            signal
          );
          if (/\b(?:No process found|Can't find service:)/i.test(resetOut)) {
            throw new Error(`gfxinfo reset failed: ${describeError(resetOut)}`);
          }
          if (gfxStats) {
            gfxStats = { ...gfxStats, resetPerformed: true };
          }
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            throw error;
          }
          warnings.push(`gfxinfo reset failed (${describeError(error)})`);
          if (gfxStats) {
            gfxStats = { ...gfxStats, resetPerformed: false };
          }
        }
      }

      return {
        packageName,
        activityName,
        ramMb,
        cpuPercent,
        totalFrames: frames.totalFrames,
        jankyFrames: frames.jankyFrames,
        jankPercent: frames.jankPercent,
        ...(gfxStats ? { gfxStats } : {}),
        deviceModel,
        warnings,
        timestamp: Date.now(),
      };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      return null;
    }
  }

  /** Reads total PSS across the package's processes; undefined when meminfo cannot be read or parsed. */
  private async readMemoryMb(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[],
    signal?: AbortSignal
  ): Promise<number | undefined> {
    let lastError: unknown;
    try {
      const memOut = await this.bridge.executeShell(
        serial,
        `dumpsys meminfo --package ${packageName}`,
        undefined,
        false,
        signal
      );
      const matches = [...memOut.matchAll(/TOTAL PSS:\s+(\d+)/g)];
      if (matches.length > 0) {
        const totalKb = matches.reduce((sum, m) => sum + parseInt(m[1], 10), 0);
        return Math.round(totalKb / 1024);
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      lastError = error;
    }

    if (pid) {
      try {
        const pidMemOut = await this.bridge.executeShell(
          serial,
          `dumpsys meminfo ${pid}`,
          undefined,
          false,
          signal
        );
        const pidMatch = pidMemOut.match(/TOTAL PSS:\s+(\d+)/);
        if (pidMatch) {
          return Math.round(parseInt(pidMatch[1], 10) / 1024);
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw error;
        }
        lastError = error;
      }
    }

    if (lastError) {
      warnings.push(`meminfo failed (${describeError(lastError)})`);
    } else {
      warnings.push('meminfo reported no TOTAL PSS value for this package');
    }

    return undefined;
  }

  /**
   * Reads the package CPU share from one cpuinfo dump; undefined when the dump holds no line for it.
   * The dump is filtered in memory rather than through the device's `grep`, because grep exits
   * non-zero the moment the sampled process is absent from the window, which would abort the probe
   * before the pid-scoped lookup that exists exactly for that case.
   */
  private async readCpuPercent(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[],
    signal?: AbortSignal
  ): Promise<number | undefined> {
    try {
      const cpuOut = await this.bridge.executeShell(serial, 'dumpsys cpuinfo', undefined, false, signal);
      const cpuPercent = findProcessCpuPercent(cpuOut, packageName, pid);
      if (cpuPercent !== undefined) {
        return cpuPercent;
      }

      warnings.push('cpuinfo reported no CPU line for this package');
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      warnings.push(`cpuinfo failed (${describeError(error)})`);
    }

    return undefined;
  }

  /**
   * Reads gfxinfo frame counters; a counter is only reported when its own line was parsed, and the
   * jank ratio only exists when both counters were measured.
   */
  private async readFrameStats(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[],
    signal?: AbortSignal
  ): Promise<{ totalFrames?: number; jankyFrames?: number; jankPercent?: number; gfxStats?: GfxFrameStats }> {
    const { gfxOut, lastError } = await this.fetchGfxDump(serial, packageName, pid, '', signal);
    const { totalFrames, jankyFrames, jankPercent } = parseGfxSummaryCounters(gfxOut);
    if (totalFrames === undefined && jankyFrames === undefined) {
      if (lastError) {
        warnings.push(`gfxinfo failed (${describeError(lastError)})`);
      } else {
        warnings.push('gfxinfo reported no frame counters for this package');
      }
      return {};
    }

    if (totalFrames === 0) {
      warnings.push('gfxinfo reported 0 total frames rendered; jank percentage is not measured');
    }

    return { totalFrames, jankyFrames, jankPercent };
  }

  /**
   * Reads detailed HWUI frame smoothness metrics (`framestats` when `includeFramestats` is true,
   * falling back to plain `dumpsys gfxinfo` only when summary lines are absent on usable output).
   */
  private async readGfxFrameStats(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[],
    includeFramestats: boolean,
    signal?: AbortSignal
  ): Promise<{ totalFrames?: number; jankyFrames?: number; jankPercent?: number; gfxStats: GfxFrameStats }> {
    const refreshPromise = this.readRefreshRate(serial, warnings, signal);
    const dumpPromise = this.fetchGfxDump(
      serial,
      packageName,
      pid,
      includeFramestats ? ' framestats' : '',
      signal
    );
    const [refreshInfo, primary] = await Promise.all([refreshPromise, dumpPromise]);

    let parsed = parseGfxInfo(primary.gfxOut, {
      targetPackage: packageName,
      targetPid: pid,
      refreshRateHz: refreshInfo.rate,
      refreshRateIsFallback: refreshInfo.isFallback,
    });
    let lastError = primary.lastError;

    // Fallback to plain summary dump when framestats returned non-empty usable output without summary
    // lines (including `Unknown command: framestats` on older Android), but skip fatal errors.
    const isFatalGfxError = /\b(?:No process found|Permission denied)\b|\bCan't find service:/i.test(primary.gfxOut);
    if (
      includeFramestats &&
      !parsed.hasSummaryLines &&
      primary.gfxOut.trim().length > 0 &&
      !isFatalGfxError
    ) {
      const summaryDump = await this.fetchGfxDump(serial, packageName, pid, '', signal);
      if (summaryDump.lastError) lastError = summaryDump.lastError;
      const summaryParsed = parseGfxInfo(summaryDump.gfxOut, {
        targetPackage: packageName,
        targetPid: pid,
        refreshRateHz: refreshInfo.rate,
        refreshRateIsFallback: refreshInfo.isFallback,
      });
      if (summaryParsed.hasSummaryLines) {
        const merged: GfxFrameStats = {
          ...summaryParsed.stats,
          ...(parsed.stats.profiledFrames !== undefined ? { profiledFrames: parsed.stats.profiledFrames } : {}),
          ...(parsed.stats.framesOverBudget !== undefined ? { framesOverBudget: parsed.stats.framesOverBudget } : {}),
          multiPidDetected: summaryParsed.stats.multiPidDetected || parsed.stats.multiPidDetected,
        };
        if (merged.status === 'NO_HWUI_FRAMES_OBSERVED' && merged.totalFrames !== 0 && (merged.profiledFrames ?? 0) > 0) {
          merged.status = 'OK';
        }
        parsed = { stats: merged, hasSummaryLines: true };
      } else if (summaryParsed.failureReason && !parsed.failureReason) {
        parsed = { ...parsed, failureReason: summaryParsed.failureReason };
      }
    }

    const { stats } = parsed;
    if (stats.status === 'UNAVAILABLE') {
      if (parsed.failureReason) {
        warnings.push(`gfxinfo failed (${parsed.failureReason})`);
      } else if (lastError) {
        warnings.push(`gfxinfo failed (${describeError(lastError)})`);
      } else {
        warnings.push('gfxinfo reported no frame counters for this package');
      }
    } else if (stats.status === 'NO_HWUI_FRAMES_OBSERVED') {
      if (stats.totalFrames === 0) {
        warnings.push('gfxinfo reported 0 total frames rendered; jank percentage is not measured');
      } else {
        warnings.push('gfxinfo observed no HWUI frames for this package');
      }
    }

    return {
      totalFrames: stats.totalFrames,
      jankyFrames: stats.jankyFrames,
      jankPercent: stats.jankyPercent,
      gfxStats: stats,
    };
  }

  private async fetchGfxDump(
    serial: string,
    packageName: string,
    pid: number | undefined,
    suffix: string,
    signal?: AbortSignal
  ): Promise<{ gfxOut: string; lastError: unknown }> {
    let lastError: unknown;
    let gfxOut = '';
    try {
      gfxOut = await this.bridge.executeShell(
        serial,
        `dumpsys gfxinfo ${packageName}${suffix}`,
        undefined,
        false,
        signal
      );
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      lastError = error;
    }

    if ((!gfxOut || /\bNo process found\b/i.test(gfxOut)) && pid) {
      try {
        gfxOut = await this.bridge.executeShell(
          serial,
          `dumpsys gfxinfo ${pid}${suffix}`,
          undefined,
          false,
          signal
        );
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw error;
        }
        lastError = error;
      }
    }

    return { gfxOut, lastError };
  }

  private async readRefreshRate(
    serial: string,
    warnings: string[],
    signal?: AbortSignal
  ): Promise<{ rate: number; isFallback: boolean }> {
    try {
      return await this.bridge.getDisplayRefreshRateInfo(serial, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      warnings.push(`display refresh rate could not be read (${describeError(error)}); using 60Hz fallback`);
      return { rate: 60, isFallback: true };
    }
  }

  /** Reads the hardware model name; undefined when the device does not report one. */
  private async readDeviceModel(serial: string, warnings: string[]): Promise<string | undefined> {
    try {
      return (await this.bridge.getDeviceName(serial)) || undefined;
    } catch (error) {
      warnings.push(`device model could not be read (${describeError(error)})`);
      return undefined;
    }
  }
}

/**
 * Extracts the CPU percentage sampled for one process from a raw cpuinfo dump. The resolved pid wins
 * because it is authoritative, and an exact process-name match is the fallback for a process that was
 * restarted between the pid lookup and this dump. A process the dump never sampled stays unmatched
 * instead of borrowing a neighbouring line's percentage.
 */
function findProcessCpuPercent(dump: string, packageName: string, pid?: number): number | undefined {
  let byName: number | undefined;

  for (const line of dump.split('\n')) {
    const match = line.match(/^\s*\+?\s*([\d.]+)%\s+(\d+)\/([^:]+):/);
    if (!match) continue;

    const percent = parseFloat(match[1]);
    if (!Number.isFinite(percent)) continue;

    if (pid !== undefined && Number(match[2]) === pid) {
      return percent;
    }

    // Thread rows reuse the parent pid but carry a thread name, so only a full package name counts.
    if (byName === undefined && match[3].trim() === packageName) {
      byName = percent;
    }
  }

  return byName;
}

/** Normalizes an unknown thrown value into a short, reportable reason. */
function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const line = raw.split('\n').find((part) => part.trim().length > 0)?.trim() ?? 'unknown failure';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}
