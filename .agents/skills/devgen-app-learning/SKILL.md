---
name: devgen-app-learning
description: Guide Android screen discovery, requested workflows, live inspections and kinetic studies through DevGen Lite. Use when interacting with Android apps or evaluating UI capabilities through direct, stateless hardware actuation.
---

# DevGen Lite Mobile App Learning

Use `tools/list` for parameter signatures; never probe local config files for schemas. Track reference/target role, visibility, and editing authority separately (target source is strictly read-only without explicit approval). Observation and comparison are not clone certification.

## Tool Routing Cheat Sheet
- `devgen_lite_inspect_screen`: default first step for structure, selectors, scroll areas, and state tags.
- `devgen_lite_dispatch_gesture`: tap, press_and_hold, swipe/scroll/fling, pinch.
- `devgen_lite_input_keyboard`: text, key, dismiss_keyboard (tap unlabeled fields first + `autoFocus: false`).
- `devgen_lite_wait_for_change`: skip after settled gestures; use after `settle: false`, `key`, or async changes.
- `devgen_lite_capture_screen`: visual checks, WebViews, or crops (treat `isBlank: true` factually).
- `devgen_lite_capture_motion_reel`: deterministic 2-step 60fps MP4 PNG contact sheet (zero heuristics/dropping, `actualPtsMs` badges, multi-sheet spill): Step 1 full-frame (**always omit `crop`**; `durationMs: 1200`, `frameCount: 12`) returns `clipId`, `decodeEngine`, `fps`, `physicalSize`, `recordingSize`, `telemetryUnionBounds`, and verbatim raw YUV `16×16` `telemetry` rows in text + `structuredContent`; Step 2 re-slices `clipId` (`telemetry=false` automatically) with unclipped physical `crop` derived from `telemetryUnionBounds` and primary precision **`timestampsMs[]` picked directly from Step 1 encoded `tMs` values** (dense on active deltas, sparse/omitted on static holds). Prefer `timestampsMs[]` over `intervalMs` (VFR `screenrecord` clips can snap uniform targets to the same PTS, creating duplicate tiles). `<=640px` native `2880px @ 20 Mbps` capture is an optional new re-record only after Step 1 `telemetryUnionBounds` confirms fit.
- `devgen_lite_extract_motion_physics`: numeric pixel-change % timeline without image tokens.
- `devgen_lite_get_app_telemetry`: RAM/CPU/jank and optional cold/warm launch timing.

## Live Evidence & Discovery
1. Target the intended device/app via `serial`/`targetPackage`; never infer live state from stale screenshots.
2. Execute approved contacts on unambiguous live targets; never substitute blind coordinates or automatic ENTER on lookup failure.
3. No heuristic keyboard interlock or semantic safety screening exists. DevGen Lite is stateless: automatic frontier resume is not supported.
4. Separate `Action Dispatch`, `Post-action Observation`, and `Intended User Outcome`. Execution is not transactional: partial effects can remain on failure. Check live effects before retrying failed writes.
5. `NOMINAL` means implemented checks saw no deviations; missing metrics are not health evidence. Do not claim root causes without evidence.

## Adaptive Closed-Loop Chaining
1. **Fast-Path Chaining:** Dispatch directly from unambiguous `Next Screen Elements` without redundant `devgen_lite_inspect_screen` reads.
2. **Safe-Path Fallback:** Call `devgen_lite_inspect_screen` when a target is missing, scroll horizons are needed, or dispatch was unconfirmed.
3. **Keyboard Dismissal Safeguard:** Set `dismissKeyboard: true` on text entry when following controls may be occluded.
4. **Terminal Outcome Verification (no duplicate read):** Treat a settled contact's `postObservation`, `settleEvidence`, and `Next Screen Elements` as terminal when sufficient; request `devgen_lite_capture_screen` only when visual evidence was asked for.
5. **Coordinate-First Chaining:** Reuse observed `x`/`y` from `Next Screen Elements` instead of re-targeting labels.
6. **One Settle Decision Per Step:** Use `settle: false` only when the next action is known and no transition evidence is needed.
7. **Call Budget:** Aim for one contact per step plus one terminal verification; avoiding a repeat call saves an agent round-trip.
8. **Input-First Form Entry:** Disabled `clickable="true"` controls stay in `clickables` with `enabled: false` (`[disabled]`); deliver text first, then re-check enabled state before submitting.

### Evidence Ledger and Self-Check
Record per step: target, settle choice, `durationMs`, `settleNote` latency + `settleEvidence`, `postObservation`, and source. Evaluate silently (omit from user reports): `SELF-CHECK: I1 continuity | I2 dispatch is not outcome | I3 one settle per step | I4 durations not mixed | terminal=live-or-reused | VERDICT=GREEN-or-AMBER-or-RED`. Every cited number must name its source field.

## Boundaries & Session Discipline
Read `evidenceBoundary` and provenance; optical captures and motion traces do not recover source design tokens or original animation parameters. For visual motion behavior, run the 2-step `capture_motion_reel` flow (Step 1 uncropped full-frame raw YUV telemetry + overview → Step 2 `clipId` re-slice with `timestampsMs[]` from Step 1 encoded `tMs` values + unclipped physical `crop`), and read authorized app source code for exact animation alpha, duration, or easing tokens rather than inferring them from H.264 MP4 frames. Finish with a concise findings table (screen, evidence, limits, proposed remediation) separating observations from inferences. Do not create report/progress markdown files or claim live-device validation from unit tests.
