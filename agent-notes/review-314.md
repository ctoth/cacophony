src/playback.ts:1007 Require the cursor to reach the region end before consuming a pass, so short or fast repeats cannot restart indefinitely at the same position.
src/playback.ts:1031 Invalidate scheduled media gain automation on fade reconfiguration and teardown so the same deadline cannot keep the previous ramp.
src/playback.ts:1459 Do not dispatch an end from inside a loop query or playback change while the previous end is being handled.
