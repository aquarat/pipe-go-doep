# ADR: live cue mode compiles clips pass by pass on the global beat clock

- Date: 2026-12-01T12:10Z
- Status: accepted
- Scope: `internal/engine` (performance mode), `internal/score` (pass
  compiler), `cmd/pipe-go-doep-wasm` read payload, `clip-launcher.js`,
  `live-client.js`/`transport-ui.js` hooks

## Context

The M8's live mode lets each track play, cue or stop independently while the
song clock runs on; Ableton's session view does the same with a clip grid. The
workbench already streams the engine block by block and sends live keyboard
state on each read. We wanted the same for clips, with three properties the
engine already has elsewhere: sample-accurate, deterministic (same cues at the
same positions give the same audio), and no per-sample allocation.

## Decision

- **One global beat clock, independent tracks.** A clip starts on a beat of the
  stream's clock: the end of the current pattern pass, the next 1/2/4/8/16-beat
  boundary from beat 0, or the current sample. Each track then loops its own
  pattern (or walks its order) from there, so patterns of different lengths
  drift against each other musically but never in time.
- **Compile one pattern pass at a time** with the song's own scheduler, which is
  refactored into a pass compiler (`score.Document.CompilePass`) that carries
  compensated summation across entries. The song in live mode is just an order
  clip from entry 0 at beat 0, so entering live mode is sample-identical to song
  playback, and groove, chain transposes, chance and every keep working. Passes
  are compiled when the previous one ends (one small allocation per pass, none
  per sample). Live passes never fail: a crowded onset is moved two samples later.
- **Fx counters in clips**: a pattern clip's loop count serves as both the
  chance order-entry index and the every pass number, so loops vary
  deterministically and `every` counts loops of the clip. Order clips use the
  real entry index and the pattern's pass count over the whole order, so they
  repeat the song exactly.
- **Cues ride on the read payload** (`perform`, `cues`), like live voices, and
  are validated together with voices before anything applies. Grid and `now`
  cues fix their firing sample when queued; pattern-end cues fire at the pass
  boundary. Each read reports every track's clip, current pass in frames and
  pending cue; the client holds those reports back until the worklet reports
  that the speakers reached that frame, so the grid flips when you hear it.
- **Non-canonical and unbounded.** Like live input, live mode takes no
  checkpoints. It plays on past the song's end. Leaving it puts each sequence
  back on its compiled song at the current sample. A seek restarts tracks on the
  song; a structural edit keeps clips and loop phase (recompiled from the new
  score) with fresh module state; the browser client skips its usual
  re-seek on pause/resume/edit while performing so clips survive those.
- **UI** is a separate module, `clip-launcher.js`, in the output monitor pane
  (tracks × patterns grid, quantise selector, row/scene buttons, stops), with
  small hooks in `live-client.js`, `transport-ui.js`, `app.js` and `index.html`.

## Consequences

- No score format change; nothing about a performance is saved. Recording a
  performance into the score (an arrangement take) would be a later feature.
- Scenes are song rows (order entries). They only line up across tracks when
  the orders do (as in the bundled examples, one bar per entry); a beat-grid
  quantise starts all tracks on the same beat regardless.
- Pausing keeps clips but resumes from the engine position, up to the ~0.1 s of
  queued audio later than the pause point; seeking restarts the song.
- A track's pattern-end cue on a stopped track waits for the next bar, since
  there is no pattern to finish.

## Review amendment

An independent review found these issues, now fixed with regression tests:

- Pausing and resuming past the song's end, or with Loop ticked, re-seeked and
  dropped the clips: the transport now resumes from the engine position in live
  mode, the loop clamp applies to song playback only, client seeks are capped
  at the song's frames, and an edit adopts the engine's (rescaled) position.
- Cues queued while stopped could exceed the 64-cue limit and stop playback;
  the client keeps only the latest cue per track.
- Pending cues are rescheduled after a structural edit (tempo and sample-rate
  changes move beat boundaries; a track the edit stopped waits for a bar).
- Beat-grid and `now` cues are placed on the track's grooved clock, so an
  irregular groove no longer leaves a gap between the cut and the new pass.
- A seek cancelled mid-replay re-enters live mode consistently; cueing a node
  without clip state is ignored rather than crashing.
- Pattern clips shorter than 64 frames are rejected: per-pass compilation of
  a near-zero-length loop could otherwise exceed real time.
