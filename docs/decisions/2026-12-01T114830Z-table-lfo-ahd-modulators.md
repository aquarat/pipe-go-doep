# Table, LFO and AHD modulators

Date: 2026-12-01T11:48:30Z
Status: accepted. Extends
[2026-11-21T18:28:28Z](2026-11-21T182828Z-dsp-numerics-and-voices.md).

## Context

A comparison with the Dirtywave M8 found the palette short of its per-note
movement: instrument tables (rows of transpose/volume played at a rate after
each note), LFO modulators with tempo sync and trigger modes, and a one-shot
AHD envelope. Modulation previously meant an ADSR (gate-shaped, not one-shot)
or an audio oscillator at a low frequency, with no tempo sync and no random
shapes. The feature round's shared spec fixes the module names, ports, params
and the `rows` schema field; this record covers the choices left open.

## Decision

- **Three DSP modules, not engine features.** `table`, `lfo` and `ahd` follow
  the existing calling convention (allocation-free `Tick`, clamped inputs, every
  input also a constructor param, validated static params). They are patched
  like any module, so a table can step a pitch, a VCA gain or anything else.
- **Tempo through construction options.** `dsp.Options{SampleRate, Seed, BPM,
  Rows}` and `NewWithOptions`; `New` stays as the tempo-less form, and asking a
  tempo-less module for `step_beats`/`sync_beats` is an error rather than a
  silent default. A tempo change already rebuilds the patch, so modules never
  see the tempo change under them.
- **Sample counts, not accumulators, for tempo timing.** Table rows start at
  `round(k × step)` samples after the trigger and synced LFO phase is
  `count / period`, so cycle and row edges land on the same samples as the
  score's beats at any length. Free-rate LFOs keep a phase accumulator because
  `rate` is modulatable.
- **Rows are node data, not params.** `rows` is a node field (`[{transpose,
  level}]`, 1–16 rows, defaults 0 and 1) valid only on `table`, so params stay
  a flat number map for the rack's dials. A table without rows is one identity
  row, so a rack-added table is valid at once. `length` 0 means "all rows" (the
  spec's "default all") so the param keeps a numeric default.
- **Rows are edited in the JSON pane.** The rack shows the table's params and
  preserves `rows` through edits (its edits clone the node); a row grid editor
  can come later.
- **Seeded random shapes.** Random step and drunk walk draw from a SplitMix64
  stream seeded with the node seed the engine already derives for noise. The
  random state is part of the module, so checkpoints and seeks reproduce it.
  The drunk shape glides between walk points so it stays continuous.
- **AHD attack lasts at least one sample**, so with zero attack the trigger
  sample emits the peak; exponential decay is a −60 dB curve rescaled to reach
  exactly zero, so the envelope ends silent at the stated time.
- **Live edits.** Row data, loop points, shapes and modes switch immediately on
  a parameter-only update; `step` and the AHD times ramp like the ADSR times.
  A table keeps its current row and its start time.

## Consequences

Tables give arpeggios and chirps without writing every step in the score;
synced LFOs and AHDs add movement without extra tracks. Tables have only
transpose and level columns (no per-row effect commands as on the M8), and
there is no per-row pitch for the score's `fx` arpeggio to share: the two are
independent. Rows need the JSON pane until the rack grows a row editor.
