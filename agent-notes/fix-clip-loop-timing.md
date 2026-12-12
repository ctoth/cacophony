<!-- codex-stop: 01a26c45-c187-77e2-9e97-fd491c9737df -->
- [x] Trace and reproduce the Chromium absolute-rate timing failure. | Evidence: Omitting 1024 silent frames in a controlled Chromium capture reproduced the CI error and last index while the actual stop remained at frame 54000.
- [x] Correct its cause and verify the browser regression. | Evidence: Using the endpoint block gave zero error in that capture. Moving the actual stop 1024 frames early still failed the 10 ms assertion. The unchanged clip-loop spec had 17 passes and 10 platform skips on Windows.
- [x] Commit, push and open the PR. | Evidence: https://github.com/ctoth/cacophony/pull/278 targets master from fix/clip-loop-timing.
- [x] Verify CI on the PR. | Evidence: All ten checks passed. Run 49035772400 logged both rate cases passing on Chromium, Firefox and WebKit.

# Goal
Fix the failed master CI run after #277 and open a PR. Leave it open.

# State
Run 49032703933 failed at browser-tests/clip-loop.spec.ts:47. The absolute-rate case measured 0.021333333333333426 seconds of error against the 0.01 second limit. The first and last audible indices were 14056 and 52975.

# Decisions and why
The fixture now uses the render frame of each block containing an audible boundary. It compares that interval with the number of captured samples between the boundaries so missing audio during playback still fails continuity. Real-time rate changes, waveform checks and the 10 ms threshold remain. All fault injection was temporary.

# Surprises
At 48 kHz the error is exactly 1024 frames. Playback.scheduleStop calls the native stop with the absolute deadline and the rate setter updates the existing source. Twelve unmodified timing runs with diagnostics and three with a running context had contiguous timestamps. The original CI log did not record individual block times, so the controlled reproduction identifies a measurement defect without proving which frames CI captured.

# Next step
Leave PR #278 open as requested.
