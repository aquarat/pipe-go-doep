# ADR: step effects, chain transposes and grooves compile into score events

- Date: 2026-12-01T11:50Z
- Status: accepted
- Scope: `internal/score`, the engine `sequence` node, version-1 score JSON,
  `internal/workbench/static/score-model.js`

## Context

The score could only say "this pitch, this long, this loud". Trackers such as
the Dirtywave M8 get much of their character from per-step commands (ARP, PSL,
PVB, RET, DEL, KIL, CHA, NTH), chain transposes that reuse one phrase over a
progression, and grooves that bend step timing. The engine must keep three
properties: offline render, live block playback and seek from a checkpoint are
sample-identical; the per-sample loop does not allocate; untrusted JSON is
bounded before any work.

## Decision

Add three optional, backward-compatible fields; `version` stays 1.

- `fx` on a step, `groove` on a track, and order entries that may be
  `{"pattern", "transpose"}` objects as well as names. Go: `StepFX` with
  pointer fields so defaults apply only on omission, `Groove`, and
  `OrderEntry{Pattern, Transpose}` with custom JSON that reads both forms and
  writes a plain name when the transpose is zero. Unknown keys are rejected,
  including inside order-entry objects (which decode with their own strict
  decoder because a custom `UnmarshalJSON` does not inherit
  `DisallowUnknownFields`).
- **Everything is decided at compile time.** `CompileTrack` resolves every
  (chance, every), timing (delay, cut, retrigger, groove) and chain transpose,
  and attaches pitch effects as an immutable `*PitchFX` on each `Event`.
  `Event.PitchAt(sample)` is a pure function of the absolute sample. The
  sequence node calls it per sample; it holds two plain cursors and a flag, so
  the existing value-copy clone of a sequence remains an exact checkpoint and
  events can still be shared between clones.
- **Chance is a hash, not a random stream**: FNV-1a of the track id mixed with
  the document seed, the order-entry index and the step index, finalised with
  SplitMix64. Editing one step never reshuffles another step's outcome, and
  seeking needs no RNG state.
- **Groove warps beats, then rounds**: each step's start, gate end and every
  delay/cut/retrigger boundary is mapped through the piecewise-linear warp
  before the existing absolute-beat rounding. The last slot start is pinned to
  the exact cycle length so cycle boundaries map to themselves.
- **Pitch effects share one origin per step** (the delayed onset), so arp and
  vibrato phase continue across retrigger hits. A slide starts from the
  previous emitted event's `PitchAt(onset − 1)`: exactly what `freq` was before
  the note. After gate-off the last started event keeps animating `freq` until
  the next onset, so vibrato and arp carry into the release. Events without
  pitch effects have `FX == nil` and behave bit-for-bit as before. A live note
  takes `freq`; the score's animated pitch does not take it back until the next
  score note, so a live release is never yanked to another pitch.
- **Limits count expansion**: a step with `retrigger: n` counts as `n`
  potential events against `MaxEvents`; chain transposes are checked against
  each pattern's precomputed written-pitch range, so validation stays linear.
  The two-sample onset rule applies after retrigger/delay expansion, with an
  error that names the pattern and step and suggests reducing retrigger/delay.
- Browser code reads order entries only through `score-model.js`
  (`orderPattern`, `orderTranspose`, `orderLabel`, `orderEntry`), which also
  provides `grooveWarp` (the same formula, for playback highlighting) and
  `fxSummary` (an M8-style label for display).

## Consequences

- Scores, renders and examples written before this change are unchanged; the
  Go `Track.Order` type changed from `[]string` to `[]OrderEntry`, so Go
  callers building tracks use `score.Order("a", "b")` or entry literals.
- The browser gets validation for free through the WASM bridge.
- Slide and arp durations are straight beats converted at the document tempo;
  the groove moves step boundaries only. Effects are compiled per step, so they
  cannot respond to live input or other modules (a later modulation-matrix or
  table module would cover that).
- Retrigger hits are adjacent events: they retrigger envelopes through the
  trigger output while the gate stays high. A patch that listens only to gate
  hears one long note; this matches the existing legato rule.
- The score view shows fx and transposes but still draws straight beats.
