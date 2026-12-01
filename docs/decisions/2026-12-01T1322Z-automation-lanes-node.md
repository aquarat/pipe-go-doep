# ADR: automation is an engine node of song-time breakpoint lanes

- Date: 2026-12-01T13:22Z
- Status: accepted
- Scope: `internal/score` (`Node.Lanes`, validation), `internal/engine`
  (`automation.go`, hooks in `graph.go`, `live.go`, `render.go`, `voice.go`),
  `rack-model.js` (catalogue entry, `moduleOutputs`), one line in `rack-view.js`

## Context

The owner wants almost everything that would be turned by hand in a studio to
be keyframable, as a rack device whose outputs are cabled to control inputs
(with knob-plus-cable summing in score format v2, built in parallel). Automation
must play identically in offline render, live streaming, seeks, checkpoints,
render ranges/repeats and live cue mode, and edit live without clicks from
rebuilding the patch.

## Decision

- **A node, not a per-parameter property.** An `automation` node holds 1–8
  `lanes`; each lane is an output named by its id. Automating a control is
  ordinary patching: cable the lane, trim it with the cable's scale/offset. No
  new routing concept reaches the engine, probes, MIDI maps or the rack.
- **Engine-built like `sequence`.** It needs the song position, which DSP
  modules do not have, so it lives in `internal/engine` next to the sequence,
  not in `dsp.New`. Its position is the stream sample: offline render, live
  reads and seeks replay the same per-sample evaluation. Points convert to
  samples with `score.BeatSample`, exactly as notes do (no groove: automation
  is on the global clock), so a point on a note's beat changes on its onset.
- **Plain-value state.** Compiled lanes (onset samples, values, curve codes,
  precomputed log ratios) are immutable and shared; the mutable part is the
  position and a fixed `[8]int` array of segment cursors, so a struct copy is
  an exact checkpoint clone. Ticking advances cursors (amortised O(1), no
  allocation); seek, loop rewind, live edits and structural re-seeks
  binary-search them.
- **Curves**: linear (default), step, smooth (cosine ease) and exp (constant
  ratio, linear if either end is ≤ 0). `score.LaneSegment` is the reference
  formula and the engine matches it bit for bit.
- **Holding**: before the first point the first value, after the last the last
  value, no points → `min`. Monitor mode (transport stopped, `ReadFree`) holds
  the value at the playhead; the tail after a range that ends early holds the
  value of the last rendered sample, so a point on the end beat (a bar line)
  does not leak the next section into the tail.
- **Exp in the log domain**: `exp(ln a + f(ln b − ln a))`, so extreme valid
  values (1e-310 → 1e6) cannot overflow to ±Inf/NaN as `b/a` does.
  Render repeats rewind the lanes with the sequences. Live cue mode does not
  give lanes clips: they follow the global clock and hold past the song end.
- **Live edits**: a lanes edit that keeps the lane ids (in order) is a parameter
  edit; every module keeps its state and the lanes jump to the new curve at the
  current position. Changing the set of lanes changes the node's outputs, so it
  is structural (the patch rebuilds at the same time).
- **Limits**: 8 lanes per node, 4096 points per lane, 16,384 per document,
  values and ranges within ±1e6, point beats 0..1e6. The beat cap is our
  addition to the spec: it keeps sample indices far inside int64 for hostile
  input while allowing points well past any song for live mode.
- **Rack**: the catalogue entry has `dynamicOutputs`; `moduleOutputs(node)`
  returns the lane ids and replaces every `spec.outputs || ['out']` lookup
  (route validation, auto-routing, and the rack's per-node spec, which also
  feeds scope probes and the patch picker). The lane editor itself belongs to
  the rack UI work.

## Consequences

- Any input that can take a cable can be automated, and with v2 summing a lane
  can be absolute (knob 0) or relative to the knob. Static params (discrete
  modes, table rows) cannot be automated; they would need to become inputs.
- Live lane edits jump rather than ramp: a point dragged under the playhead
  changes the value at once. Lanes are control signals and the inputs they drive
  are already click-tolerant in practice (filters, gains with envelopes); a
  ramp can be added later in the module if needed.
- A cable from a renamed or deleted lane is invalid (the engine rejects it,
  the rack marks the jack), as for any missing port.
- Automation takes no part in grooves or in clip loops; per-clip automation
  would need lanes attached to patterns, which is a different design.
