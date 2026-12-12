<!-- codex-stop: 01a26c45-c187-77e2-9e97-fd491c9737df -->
- [x] Check the open PR and fix verified defects before merging. | Evidence: Six regressions failed on the original PR. All 31 tests in src/idleSuspend.test.ts passed after the fixes.
- [ ] Verify checks on the corrected PR and merge #277.

# Goal
Land Cacophony #277 with idle suspension, wake and user pause working together.

# State
The original ten PR checks passed. The contributor enabled maintainer edits. The changes also validate idleSuspendMs before allocating a context or connecting nodes.

# Decisions and why
Keep the existing voice tracker and context lifecycle. Test delayed media playback and state changes with recovery disabled in the PR's mock suite.

# Surprises
src/playback.ts:793 checks only for a pending play after wake. Cancel the specific request on pause, stop or cleanup and wait for a running context before starting the element.
src/playback.ts:738 leaves slow media starts out of the active voices until play resolves. Track pending starts through acceptance or cancellation.
src/cacophony.ts:626 ties context observation to browser auto-recovery. Observe resume and close for idle tracking even with recovery disabled.

# Next step
Verify CI and merge the updated PR.
