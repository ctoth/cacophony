# feat/media-region-end-fade

## Goal
Streamed voices fade out into their end, and can end early or repeat a window, so the Mongoose client can drop its own timers (MongooseMoo/react-client#348).

## State
Done. Unit tests and a browser test, run here in installed Chrome only.

## Decisions and why
- `fadeOut` on a media element ran after `ended`, in silence. It now uses the same `_endGain` as decoded voices, scheduled from the element's cursor.
- `setMediaRegion` is separate from `setLoopRegion`, whose contract is sample accurate and rejects media.
- The cursor is checked every 250 ms near the end, and the fade is rescheduled only when it is more than 100 ms out. Cursors are reported coarsely, so correcting smaller errors would make steps.
- The fade is scheduled up to 1 s ahead, so a late timer does not delay it.

## Surprises
- Playwright's own browsers were not installed here, so the browser tests ran with `channel: "chrome"`.

## Next step
Release, then bump cacophony in react-client#348.
