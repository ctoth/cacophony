<!-- codex-stop: 01a2a03e-bcae-79d3-878a-1a7e13d5f6bb -->
- [x] Review Cacophony PR 314 and fix defects | Evidence: Three new regressions failed before the fixes. All 13 tests in src/mediaRegion.test.ts passed after them.
- [ ] Push fixes to PR 314 and verify CI
- [ ] Merge PR 314 when green and verify the merge

# feat/media-region-end-fade

## Goal
Streamed voices fade out into their end, and can end early or repeat a window, so the Mongoose client can drop its own timers (MongooseMoo/react-client#348).

## State
Review fixes tested locally. The original author ran unit tests and a browser test in installed Chrome.

## Decisions and why
- `fadeOut` on a media element ran after `ended`, in silence. It now uses the same `_endGain` as decoded voices, scheduled from the element's cursor.
- `setMediaRegion` is separate from `setLoopRegion`, whose contract is sample accurate and rejects media.
- The cursor is checked every 250 ms near the end, and the fade is rescheduled only when it is more than 100 ms out. Cursors are reported coarsely, so correcting smaller errors would make steps.
- The fade is scheduled up to 1 s ahead, so a late timer does not delay it.

## Surprises
- Review found that src/playback.ts:1007 consumed a pass with up to 10 ms still to play. Require the cursor to reach the end so a short infinite region cannot spin on play promises.
- At src/playback.ts:1031 a matching deadline hid changes to fade duration or type. Reset the old ramp on reconfiguration and when leaving playback.
- At src/playback.ts:1459 a loop query in a loopEnd listener could spend another pass. Only the timer or native end should dispatch completion.
- Playwright's own browsers were not installed here, so the browser tests ran with `channel: "chrome"`.

## Next step
Push to the contributor branch, watch CI and merge when green. A release and the client update are separate work.
