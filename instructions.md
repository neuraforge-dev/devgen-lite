# DevGen Lite - Native MCP Operating Instructions

Use registered `devgen_lite_*` tools (authoritative contract in `tools/list`) rather than ad-hoc device scripts. DevGen Lite observes facts and dispatches contacts; the connected agent interprets evidence and decides actions.

## Workflow & Tool Routing
1. **Structure (`devgen_lite_inspect_screen`):** Default first step for labels, clickables, inputs, scroll areas, keyboard state, and exception tags (`[disabled]`, `[checked]`, `[selected]`, `[hidden]`). Consumes text tokens; coverage is incomplete.
2. **Act (`devgen_lite_dispatch_gesture` / `devgen_lite_input_keyboard`):** Use `dispatch_gesture` for pointer gestures (tap, hold, swipe, scroll, fling, pinch) and `input_keyboard` for `text`, `key`, and `dismiss_keyboard` (`settle: true` by default; tap unlabeled fields first and pass `autoFocus: false`). `settle: false` skips post-contact observation while running a combined drift and crash health probe. Execution is not transactional: partial effects can remain on failure.
3. **Wait (`devgen_lite_wait_for_change`):** Skip after a settled gesture; use only after `settle: false`, `key`, or external/async UI changes.
4. **Visuals (`devgen_lite_capture_screen` / `devgen_lite_capture_motion_reel`):** Escalate to `capture_screen` for visual layout, WebViews, or crops; use `capture_motion_reel` for deterministic 2-step 60fps MP4 contact sheets (Step 1 full-frame **always without `crop`**, `durationMs: 1200`, `frameCount: 12`, returning `clipId`, `decodeEngine`, `physicalSize`, `recordingSize`, `fps`, `telemetryUnionBounds`, and verbatim raw YUV `16×16` `telemetry` rows in text + `structuredContent`; Step 2 precision `clipId` re-slice with unclipped physical-px `crop` derived from `telemetryUnionBounds` and **`timestampsMs[]` picked directly from Step 1 encoded `tMs` values** — prefer `timestampsMs[]` over `intervalMs`, because uniform targets on VFR `screenrecord` clips can snap to the same PTS and emit duplicate tiles; `<=640px` native `2880px @ 20 Mbps` recording is an optional new re-record only after Step 1 `telemetryUnionBounds` confirms fit). Treat `isBlank: true` factually without speculating about hidden UI.
5. **Numeric Motion (`devgen_lite_extract_motion_physics`):** Raw pixel-change % on `HOST_WALL_CLOCK_MS` without image tokens; no easing/spring/preset recovery.
6. **Telemetry (`devgen_lite_get_app_telemetry`):** `NOMINAL` means implemented checks reported no deviations; coverage is incomplete and missing metrics report as not measured. `measureLaunchSpeed` force-stops the package, so never run it mid-flow.

## Authority & Boundaries
- Stateless bridge without operational modes or persistent topology: automatic frontier resume is not supported. Calls sharing a device serial execute FIFO; distinct serials run in parallel.
- Contacts have no heuristic keyboard interlock. Target app source stays read-only unless explicitly approved; read `evidenceBoundary` and provenance. Observation and comparison are not clone certification.
- Diagnostics emit redacted, pseudonymized JSON to `stderr` only (zero disk writes; raw crash excerpts suppressed by default).
