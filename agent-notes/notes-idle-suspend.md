2026-12-12: `RuntimeOptions.idleSuspendMs`, requested by ctoth for the Mongoose web client (MongooseMoo/react-client#99).

Goal: a page left open with nothing playing must not keep a running AudioContext (open OS audio stream; on Windows a 1 ms system timer). Suspend after a quiet period, wake before anything plays, and never confuse that with a user `pause()`.

Design: `suspendState` gains `"idle"`; `isUserPaused()` stays `=== "suspended"`, so only an explicit `pause()` blocks recovery and gestures. `src/idleSuspend.ts` holds an `IdleTracker` (playing voices via `BasePlayback.markPlaying/markPaused/markStopped/cleanup`, holds, and a busy-until context time) and a per-context automation registry that fades, effect/filter/send ramps, band gains, playback-rate glides and spatial/listener smoothing report their end time to (`noteAutomation`). Every `play()` (buffer, media, PCM, media stream, synth) calls `noteActivity()` first, which runs the shared single-flight `wake()`. `wake()` calls `context.resume()` synchronously, so a buffer source started straight after is scheduled on the frozen clock; a media element waits for the wake before `element.play()`. Session recovery and the gesture handler skip an idle suspension; gesture listeners stay armed, so a refused wake (suspendState back to "unknown") falls back to the gesture unlock. An observed external resume ends the idle state. A never-run context is never idle-suspended.

Why not reuse `pause()`: it marks user intent, which blocks recovery and gestures; a wake-on-play over it would undo a user's pause (react-client PR #106 did this).

Tests: `src/idleSuspend.test.ts` (21, fake timers, mock context). All fail on master (no API / option ignored). Full suite: unrelated failures in CLI exit/render-core (need `dist`), diffuse/FDN reverb and timestretch timeouts; same set fails on master in isolation.

Not verified: real browsers (Chromium resume latency, Safari resume() outside a gesture after an idle suspend), Playwright suite.

Next step: review, release, then MongooseMoo/react-client feat/audio-idle-suspend bumps to it.
