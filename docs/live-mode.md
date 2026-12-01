# Live mode (clip launching)

Live mode is a performance mode for the live synth, modelled on the Dirtywave
M8's live mode (and on an Ableton-style session grid). While it is on, each
track plays a **clip** instead of following the song order, and **cues** switch
clips at a chosen point of the shared beat clock. Tracks run independently, so
patterns of different lengths loop side by side, but they stay in time because
every clip is scheduled on the one global beat clock. Nothing about a cue is
saved in the score: live mode is a way of playing a project, not of editing it.

## In the workbench

The clip launcher sits in the output monitor pane under live keyboard input.

- **Live mode** turns the mode on or off. It needs the *Live synth* source.
  Turning it on changes nothing you hear: every track carries on with its song
  order. Turning it off returns every track to the song at the current
  position (past the song's end, playback stops).
- **Launch** chooses when cues fire: *Pattern end* (default, as on the M8),
  *Immediately*, or the next 1, 2, 4 (a bar), 8 or 16-beat boundary of the
  global clock, counted from beat 0.
- The grid has a column per track and a row per pattern (patterns in the order
  the track first uses them, then unused ones). Clicking a cell cues that
  pattern to loop on that track. The playing cell is lit, a cued one blinks.
  Each column header shows the current clip ("▶ a1 · loop 3", "▶ row 5 · b", "■
  stopped"), any pending cue ("→ a2") and a bar for the position in the pattern.
- **■** on a track cues a stop; **Stop all** stops every track.
- **Rows** are scenes, like M8 song rows: row *n* cues every track to play its
  order from entry *n* to the end of its order (tracks whose order is shorter
  stop). Use a beat quantise (e.g. a bar) to start all tracks together.

Cues made while the transport is stopped are sent when it plays; only the
latest cue per track is kept. Pausing and resuming keep the clips and carry on
from where the engine is, also past the song's end and with Loop ticked (the
loop region applies to song playback only). Seeking (the slider, waveform or ruler) restarts every
track on the song at the new position and drops pending cues. Editing the
score keeps each track's clip and its loop phase, with the edited notes; a
pattern or order entry that no longer exists (or a loop now too short) stops its
track. Pending cues are rescheduled on the edited score from the current
position, so a tempo or sample-rate change moves their beat boundaries, and a
pattern-end cue on a track the edit stopped waits for the next bar.

## Clips and cues

A clip is one of:

| Clip | Plays |
| --- | --- |
| pattern | One pattern looping forever, with an optional transpose (−48..48). |
| order | The track's order from an entry to its end, then the track stops. Entering live mode puts every track on an order clip from entry 0 at beat 0, i.e. the song. |
| stopped | Nothing; the gate is low. A sounding note is cut at the stop point and keeps its release. |

A cue names a track and one of `pattern` (with `transpose`), `entry` or `stop`,
plus `quantize`:

- `pattern` (default): at the end of the current pattern pass (for an order clip,
  the end of the current order entry). On a stopped track, which has no pattern
  to finish, it waits for the next 4-beat bar instead.
- `now`: on the first frame of the next block.
- `1`, `2`, `4`, `8`, `16`: the next multiple of that many beats from beat 0; a
  boundary exactly at the current position fires at once. On a grooved track
  the boundary is taken on the track's grooved clock (where a note written on
  that beat would sound), so the old clip is cut exactly where the new one
  starts; a `now` cue starts the clip at the beat the groove puts on the
  current sample.

A new cue for a track replaces its pending one. A clip started by a beat or
pattern-end cue begins exactly on that beat, so its steps fall where the song
would have put them; one started with `now` begins at the current sample. A note
already sounding when a beat or `now` cue fires is cut there (its pitch effects
carry on in the release); if the new clip's first onset would land within two
samples of the previous onset, it moves two samples later so both triggers are
distinct.

## Effects in clips

Clips are compiled one pattern pass at a time by the same scheduler as the song,
so everything in [score-format.md](score-format.md) works:

- **Groove** warps the global beat clock from beat 0, as in the song, so a
  grooved clip stays in its groove wherever it starts.
- **Chain transposes** apply in order clips; a pattern clip uses the cue's
  `transpose` instead.
- **every / every_offset**: in a pattern clip the pass number is the loop count
  since the clip started (0 for the first loop); in an order clip it is the
  pattern's pass count over the whole order, exactly as in the song.
- **chance** rolls with the loop count as the order-entry index in a pattern
  clip (so successive loops differ, deterministically) and with the real entry
  index in an order clip (so an order clip repeats the song's choices).
- **slide** glides from whatever the track played before, across clip changes.

The same cues at the same sample positions always give the same audio.

## Engine and bridge

`engine.Stream` gains `SetPerformance(on)`, `Performing()`, `Cue([]Cue)`,
`ValidateCues` and `Clips()`; see [live-engine.md](live-engine.md#live-mode). The
bridge's `read` payload accepts `"perform": true|false` and `"cues": [...]`;
results carry `"performing"` and, while performing, `"clips"`, one per track with
a sequence node:

```json
{"track": "lead", "mode": "pattern", "pattern": "a1", "transpose": 0, "entry": -1,
 "loop": 2, "start": 96000, "end": 144000,
 "pending": {"mode": "stopped", "pattern": "", "transpose": 0, "entry": -1,
             "quantize": "pattern", "frame": 144000}}
```

`start`/`end` are the current pattern pass in frames, `entry` the order entry of
an order clip (−1 otherwise), `loop` the pass number since the clip started, and
`pending.frame` the frame the cue fires on. The state describes the engine after
the block, which runs ahead of the speakers; the browser client holds each
report back until the speakers reach that frame.

## Limits

- Live mode is monophonic per track, as the score is; live keyboard input still
  overrides a track's voice and mutes its score.
- Live mode is non-canonical (like live input): no seek checkpoints are taken.
  It plays on past the song's end (the position keeps counting); offline WAV
  rendering never uses it.
- Automation lanes ([automation module](modules.md#automation)) are not clips:
  they follow the global clock, so a cut-off sweep written over the song keeps
  sweeping whatever the tracks play, and past the song end every lane holds its
  last value (add points beyond `beats` to automate there).
- A pattern clip must last at least 64 frames (`engine.MinLoopFrames`), so a
  loop's per-pass work stays far below real time; shorter patterns are
  rejected with "too short to loop". Order clips play each entry once and are
  not limited, but advance at most 16 entries per sample.
- Clip events are compiled when a pass starts, which allocates a little memory
  once per pattern pass (never per sample).
