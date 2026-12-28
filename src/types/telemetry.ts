export type GfxFrameStatsStatus = 'OK' | 'NO_HWUI_FRAMES_OBSERVED' | 'UNAVAILABLE';

export interface GfxFrameStats {
  /** Parse outcome: OK when frame data exists, NO_HWUI_FRAMES_OBSERVED on 0/empty HWUI frames, UNAVAILABLE when no process/output */
  status: GfxFrameStatsStatus;
  /** Frames rendered since process start (or last reset) */
  totalFrames?: number;
  /** Janky frames reported by gfxinfo summary */
  jankyFrames?: number;
  /** Janky-to-total ratio in percent; omitted when totalFrames is 0 or either counter is absent */
  jankyPercent?: number;
  p50Ms?: number;
  p90Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  missedVsync?: number;
  highInputLatency?: number;
  slowUiThread?: number;
  slowBitmapUploads?: number;
  slowIssueDrawCommands?: number;
  frameDeadlineMissed?: number;
  /** Valid zero-flag rows parsed from ---PROFILEDATA--- */
  profiledFrames?: number;
  /** Profiled rows whose (FrameCompleted - IntendedVsync) / 1e6 exceeded frameBudgetMs */
  framesOverBudget?: number;
  /** Display refresh rate in Hz used for the frame budget */
  refreshRateHz: number;
  /** 1000 / refreshRateHz rounded to 2 decimal places */
  frameBudgetMs: number;
  /** True when the refresh rate came from the 60 Hz fallback instead of a live device probe */
  refreshRateIsFallback: boolean;
  /** True when multiple "** Graphics info for pid ... **" blocks appeared in the dump */
  multiPidDetected: boolean;
  /** True when `dumpsys gfxinfo <pkg> reset` succeeded after reading; false if it failed */
  resetPerformed?: boolean;
}

export interface AppTelemetry {
  packageName: string;
  activityName: string;
  /** Resident memory in MB; absent when dumpsys meminfo could not be read or parsed */
  ramMb?: number;
  /** CPU usage percentage; absent when dumpsys cpuinfo could not be read or parsed */
  cpuPercent?: number;
  /** Frames rendered since process start; absent when dumpsys gfxinfo could not be read or parsed */
  totalFrames?: number;
  /** Janky frames reported by gfxinfo; absent when the counter could not be read or parsed */
  jankyFrames?: number;
  /** Janky-to-total ratio in percent; only present when both frame counters were measured */
  jankPercent?: number;
  /** Optional detailed HWUI frame smoothness metrics when includeGfxStats or resetGfxStats is requested */
  gfxStats?: GfxFrameStats;
  /** Device model name; absent when the device did not report one */
  deviceModel?: string;
  /** Metrics that could not be measured on this run, each with the reason the probe failed */
  warnings: string[];
  timestamp: number;
}
