# 2026-12-01T14:00Z — Score format v2: knob + cable summing, continuous controls as inputs

Status: accepted. Supersedes the "a cable replaces the knob" rule of
[2026-11-21T18:21:13Z](2026-11-21T182113Z-modular-offline-core.md) and builds on
cable trims ([2026-12-01T11:55Z](2026-12-01T1155Z-rack-patching-aids-and-midi-map.md))
and the automation node ([2026-12-01T13:22Z](2026-12-01T1322Z-automation-lanes-node.md)).

## Context

The owner wants the rack to behave like a Doepfer-style Eurorack, where almost
everything physically turned in a studio can be automated by cabling an
automation device into it: every control keeps its knob, patchable controls get
a jack beside it, and knob and cable **sum**. Version 1 had the opposite rule (a
cable replaced the knob), several continuous controls (envelope times, mixer
gains, table step, wavetable bits) were static constructor params that could not
be patched at all, and oscillators had no pitch-offset input.

## Decision

- **Version 2 sums.** A patched input receives `knob + source × scale + offset`,
  clamped to the input's range; the knob is the node's explicit param for that
  input, 0 when absent. Unpatched inputs are unchanged. The knob of a patched input is an
  offset validated against ±(max − min) of the input's range, widened to the
  range itself so no knob valid unpatched becomes invalid when a cable is
  patched in (`dsp.PatchedKnobRange`, mirrored by `knobBounds` in
  `rack-model.js`; review fix); the engine builds the module with the
  port default and keeps the knob in the cable. New documents and every
  save are version 2.
- **Migration on parse, in Go and JS.** `score.Parse` accepts 1 and 2 and calls
  `score.Migrate`, which deletes explicit params on patched inputs (dead in v1)
  and sets version 2, so the CLI, WASM worker and native server agree. The
  workbench does the same in `migrateProject` on every load, before
  materialising defaults (which now skips patched inputs: their absent knob
  means 0, not the default). `score.Downgrade` folds knobs into cable offsets for
  anyone needing v1. A v1 document with automation nodes is migrated, not
  rejected: v1 never had them, but the migration rule is the same and rejecting
  would only make users hand-edit a version number.
- **Byte-identical v1 renders.** Checked by building the CLI at 88ecdb4 in a
  temporary worktree and comparing WAVs for every bundled example, before and
  after converting the examples to v2: all identical (`cmp`). In Go,
  `TestExampleRendersMatchItsV1Form` compares neon-dojo's v1 and v2 forms, and
  `TestV1KnobAndCableMigrates` a v1 knob + cable document.
- **Continuous params become inputs** with their names, defaults and ranges:
  adsr `attack decay sustain release`, mixer `gain_a..gain_d`, ahd
  `attack hold decay`, table `step`, wavetable `bits` (integer knob, rounded at
  runtime). Discrete switches stay static, and so do the tempo divisions
  `step_beats` and `sync_beats`: CV on them would jump the beat grid, and LFO
  `rate` / table `step` already give continuous control.
- **Envelope times mid-segment:** the running segment keeps the fraction done
  and runs the rest at the new rate (ADSR scales its remaining samples, kept
  fractional so audio-rate CV cannot stall it; AHD scales its position in attack
  and decay; hold keeps its elapsed time). Levels never jump unless a time
  becomes 0. Constant controls follow exactly the old code path.
- **Oscillator `tune`** (sine, pulse, triangle, saw, wavetable): −48..48
  semitones, `freq × 2^(tune/12)`, clamped after scaling. The engine does not
  clamp a summed `freq` first (`dsp.Port.Late`), so a knob equals a cable
  offset, as `Downgrade` assumes (review fix). With summing this is a
  1V/oct-like pitch CV.
- **Engine:** each cable precomputes its knob and the input's range (`dsp.Port`
  gained `Min`/`Max`). Only a summed value (knob ≠ 0) is clamped by the engine;
  otherwise the module's identical clamp applies, so unsummed cables cost
  nothing extra and render exactly as in v1. Knob edits on patched inputs are
  parameter edits: no rebuild, an 8 ms ramp of the knob part. Input orders:
  oscillators `freq, tune, [duty|bits], reset`; mixer `a..d, gain_a..gain_d`.
- **Rack model:** patching a cable into an input whose knob still holds the port
  default centres it (deletes the param); a moved knob stays and sums. Macros
  centre the target knob because their trim carries the whole base value.
  `materializeDefaults` skips patched inputs. The knob + jack UI is autoui's;
  its `migrateToV2` delegates to `migrateProject` (one JS copy of the Go rule,
  run by `prepareProject` on every load) rather than a Go round trip, because
  loading must work synchronously before the WASM worker starts.

## Performance headroom

`scripts/headroom.mjs` renders every example through the live `Stream` in
2048-frame blocks, natively and as WASM under node (the browser's engine), best
of three, and prints × real time (`--min N` fails below N× in WASM). Profiling
showed `dsp.bound` (math.Max/Min, not inlined) at ~38% of render time. A strictly
in-range fast path returns `x` exactly as the full clamp would, so output is
bit-identical, and it inlines. On this host (arm64, node 22-class V8):

| Example (nodes) | WASM before (88ecdb4) | WASM after | native before | native after |
| --- | --- | --- | --- | --- |
| lantern-duel (49) | 4.2× | 7.3× | 17.4× | 34.3× |
| neon-dojo (75) | 2.6× | 4.7× | 10.9× | 22.1× |
| tidepool-chains (35) | 5.7× | 9.9× | 22.2× | 44.4× |

Before the fast path, summing and the new inputs cost about 12% (WASM 3.6×,
2.3×, 5.0×). **Budget:** every bundled example must render at least **3×** real
time as WASM on a development machine (`node scripts/headroom.mjs --min 3`),
leaving room for the main thread, the audio worklet and slower devices; a new
example or module that breaks this needs optimising or a recorded exception.

## Consequences

- Hand-written v2 documents must not give a patched input a knob unless they
  mean to offset it (`"freq": 440` plus a sequence cable is 440 Hz too high).
- `score.Version` is 2; older builds reject v2 files. `Downgrade` helps only when
  no new ports are used.
