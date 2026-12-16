<!-- codex-stop: 01a280fa-74f6-77e0-830c-40100a80ab57 -->
- [x] Avoid redundant filters on flat paths and preserve routing and glides | Evidence: 23 tests passed in bandGainStage.test.ts, reflections.test.ts and reflections.offline.test.ts, including a native impulse render and an HRTF send transition.
- [x] Verify browser playback in Chrome | Evidence: 454 to 366 biquad creations in matched sequential replays. All 14 sounds and 35 reflections remained, with zero underruns in the longer 63.45 s context run.

# Goal
Reduce Web Audio cost while preserving the sound of the existing graph.

# State
Implemented in bandGainStage.ts and playback.ts. Eleven of the 35 reflected paths had equal gains across every band. A local Vite alias in the browser test used this build with the client branch fix/audio-playback. Background CPU load was limited for both versions.

# Decisions and why
Allocate the eight filters only when the band design first has nonzero sections. Keep the existing level ramp and retain filters after allocation to preserve transitions and history.

# Surprises
An HRTF send taps the band stage tail, so a change of tail must also move that feed.

# Next step
After merge, release the minor version and update the client dependency.
