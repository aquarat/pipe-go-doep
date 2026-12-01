# DSP modules

`internal/dsp` implements a small, deterministic synthesis palette using only
the Go standard library. The pulse, wavetable and noise voices are inspired by
handheld chip music. **This is not a hardware emulator:** there are no emulated
registers, hardware clock dividers, sweep units, or cycle-accurate audio channels.

## Calling convention

```go
type Port struct { Name string; Default float64 }
type Module interface {
    Inputs() []Port
    Outputs() []string
    Tick(inputs, outputs []float64)
}
func New(kind string, params map[string]float64, sampleRate int, seed uint64) (Module, error)

type Row struct { Transpose int; Level float64 }
type Options struct { SampleRate int; Seed uint64; BPM float64; Rows []Row }
func NewWithOptions(kind string, params map[string]float64, o Options) (Module, error)
```

`New` is `NewWithOptions` without a tempo or rows. The engine builds every node
with `NewWithOptions`, passing the document `bpm` and, for `table`, the node's
`rows`. Only tempo-synced params (`table.step_beats`, `lfo.sync_beats`) need a
tempo; asking for them with `BPM` 0 is an error. `Rows` on any type other than
`table` is an error.

- Sample rates are integer **8000–96000 Hz**. Names are case-sensitive.
- Every input name is also an optional constructor parameter that sets its
  unconnected default. Additional static parameters are listed below. Omitted
  parameters use the documented defaults; explicit zero is not treated as absent.
- Constructors reject unknown names, NaN, infinities, out-of-range values, and
  fractional values for parameters marked integer. Validation does not mutate
  the caller's parameter map.
- Allocate input/output buffers once, in exactly the order listed below.
  Initialize inputs from `Inputs()[i].Default`, then overwrite connected inputs
  each sample. `Tick` does not allocate, retain buffers, or restore defaults.
- Metadata slices belong to the module and must be treated as read-only.
  A module instance is stateful and must have a single ticking owner. Make a
  new instance for an independent voice/render; new instances have cleared state.
- All controls can be modulated at audio rate except explicitly static parameters.
  Real-time values are clamped to their ranges; nonfinite values become zero
  before clamping. Ordinary signal inputs/outputs have a generous ±1,000,000
  numerical guard, not a musical limiter. Typical audio amplitude is ±1.
- Outputs are mono `out`, except `pan` (`left`, `right`) and `table`
  (`freq`, `ratio`, `level`).
- Sequencing is an engine responsibility, not a DSP module. Oscillators do not
  track notes or gates; connect `freq`, `reset`, and an ADSR/VCA as desired.

In the tables, `SR` means sample rate in Hz. Times are seconds. Ranges include
both endpoints. `in`, mixer `a`–`d`, and `value` accept ±1,000,000.

## Module reference

| Type | Ordered inputs with defaults | Static parameters | Operation |
| --- | --- | --- | --- |
| `constant` | `value=0` | — | Emit a constant or pass through a connected value. |
| `sine` | `freq=440`, `reset=0` | — | Unit-amplitude sine. |
| `pulse` | `freq=440`, `duty=0.5`, `reset=0` | — | PolyBLEP pulse; duty controls positive portion. |
| `triangle` | `freq=440`, `reset=0` | — | Continuous, piecewise-linear triangle. |
| `saw` | `freq=440`, `reset=0` | — | Rising saw with polyBLEP edge correction. |
| `wavetable` | `freq=440`, `reset=0` | `bits=4` | 32-step quantized triangle-like table. |
| `noise` | `freq=8000`, `reset=0` | `short=0` | Clocked, bipolar LFSR noise. |
| `adsr` | `gate=0`, `trigger=0` | `attack=0.01`, `decay=0.1`, `sustain=0.7`, `release=0.2` | Linear gate-controlled envelope. |
| `vca` | `in=0`, `gain=1` | — | Multiply input by gain. |
| `mixer` | `a=0`, `b=0`, `c=0`, `d=0` | `gain_a=1`, `gain_b=1`, `gain_c=1`, `gain_d=1` | Weighted sum, with no automatic normalization. |
| `pan` | `in=0`, `pan=0` | — | Equal-power stereo pan. |
| `lowpass` | `in=0`, `cutoff=2000` | — | Two-pole Butterworth low-pass. |
| `delay` | `in=0`, `time=0.25`, `feedback=0.3`, `mix=0.25` | — | Fractional delay with internal feedback. |
| `drive` | `in=0`, `amount=2` | — | Normalized hyperbolic-tangent saturation. |
| `bitcrush` | `in=0`, `bits=8`, `rate=8000` | — | Quantization followed by sample-and-hold. |
| `table` | `freq=440`, `trigger=0` | `step=0.05`, `step_beats=0`, `loop=0`, `length=0`, plus node `rows` | Steps through rows of transpose/level after each trigger. |
| `lfo` | `rate=1`, `trigger=0`, `depth=1`, `offset=0` | `shape=0`, `sync_beats=0`, `mode=0` | Low-frequency modulator, free, retriggered or one-shot, optionally tempo-synced. |
| `ahd` | `trigger=0` | `attack=0.005`, `hold=0`, `decay=0.2`, `curve=0` | One-shot attack-hold-decay envelope. |

### Oscillators

- `freq`: **0–0.45 × SR** Hz. Negative/reverse frequency is not supported.
  Zero holds the current phase. Each sample is evaluated at the current phase
  before the frequency increment is applied.
- `reset`: **0–1**. A crossing from ≤0.5 to >0.5 resets phase to zero on that
  sample. Holding reset high does not freeze or continuously restart a voice.
- `pulse.duty`: **0.01–0.99**. At runtime this is narrowed further to
  `[max(0.01, freq/SR), min(0.99, 1-freq/SR)]`, keeping corrected edges separated.
  Thus narrow-duty pulses become less narrow at high pitches.
- `wavetable.bits`: integer **1–16**. Its 32 values are sampled from the
  triangle `1 - 4*abs(phase-0.5)`, then quantized to `2^bits` uniformly spaced
  levels including ±1. Playback uses nearest lower table index, with no
  interpolation, to retain the stepped character.
- New sine voices start at zero. Triangle and wavetable start at −1. PolyBLEP
  pulse and saw start at the midpoint of the corrected edge when frequency is
  positive. Pulse and saw have reduced aliasing, not perfect band limitation.
  Triangle corners, table steps, hard resets, and abrupt modulation can alias.
  There is no oversampling or automatic frequency/duty smoothing.

### Noise and reproducibility

- `freq`: **0–SR** Hz, the register clock rate rather than a pitch in musical
  notation. The output holds between clock updates; zero freezes the register.
- `reset`: **0–1**, rising-edge behavior as above. It restores both the original
  seeded register and clock phase, so a reset reproduces the initial sequence.
- `short`: integer **0 or 1**. Zero selects a 15-bit register; one selects a
  7-bit register. XOR taps are bit 0 and bit 1, shifted into the top bit. The
  maximal periods are 32767 and 127 register clocks respectively. Output is
  `1 - 2*(register & 1)`, evaluated before that sample's clock update.
- The supplied 64-bit seed is mixed once using SplitMix64's integer mixer,
  masked to the selected register width, and replaced by 1 if the result is
  zero. Seed zero is valid. Different seeds can map to the same finite register
  state; identical seeds/configurations produce identical noise. Independent
  streams require different seeds supplied by the caller.
- `lfo` random shapes also use the seed (see below). Other modules ignore the
  seed and have deterministic initial state. Integer
  noise is bit-reproducible; floating-point transcendental results should not be
  assumed bit-identical across every Go platform/toolchain.

### ADSR

- `gate`, `trigger`: **0–1**, high above 0.5.
- `attack`, `decay`, `release`: static **0–60 seconds**. Each nonzero duration
  is rounded up to `ceil(seconds × SR)` samples. `sustain`: static **0–1**.
- A rising gate starts attack from the current level toward 1. A rising trigger
  while gate is high restarts attack from the current level, allowing adjacent
  notes to retrigger without a gate gap or a discontinuous drop to zero.
  Holding trigger high does not repeatedly restart attack; trigger with gate
  low does nothing.
- Attack is followed by decay to sustain, which holds while the gate is high.
  A falling gate starts release from the current level, even during attack or
  decay. A new gate during release attacks from that release level.
- A nonzero segment takes its first step on the initiating sample and reaches
  its target on step N. Its target is emitted before a following segment starts
  on the next sample. Zero-length segments are skipped when reached; an all-zero
  attack/decay reaches sustain immediately, and zero release silences immediately.
- Retriggers take the full configured attack duration from the current level.
  The output is always 0–1. This is a gate envelope, not a one-shot percussion
  envelope; short gate notes or low/zero sustain can produce percussive sounds.

### Gain, mixing, and panning

- `vca.gain` and static mixer gains: **−16–16**; negative gains invert polarity.
  Mixer defaults sum all four inputs directly, so set gains or output gain to
  preserve headroom.
- `pan.pan`: **−1–1**, left to right. Gains are
  `cos((pan+1)*pi/4)` and `sin((pan+1)*pi/4)`. Center sends approximately 0.7071
  to each channel; the sum of their squared gains is 1.

### Low-pass filter

- `cutoff`: **1–0.45 × SR** Hz. The filter is a topology-preserving-transform
  state-variable filter with fixed Butterworth damping (`sqrt(2)`), approximately
  −3 dB at cutoff and 12 dB/octave attenuation above it.
- Coefficients update on cutoff changes, including audio-rate modulation. States
  start at zero. There is no resonance control, key tracking, or cutoff smoothing.
  Extreme signal levels encounter the shared numerical guard.

### Delay

- `time`: **0–2 seconds**, clamped during processing to at least **one sample**.
  Zero therefore means a one-sample wet delay, not an instantaneous feedback loop.
- `feedback`: **−0.99–0.99**. `mix`: **0–1**, linear dry/wet blend.
  `out = in*(1-mix) + wet*mix`; the ring stores `in + wet*feedback`.
- Reads use linear interpolation. An impulse at sample 0 with a delay of 2.5
  samples appears half-amplitude at samples 2 and 3. Feedback recirculates the
  wet value, including interpolation. Negative feedback alternates echo polarity.
- Storage is allocated once: `2*SR + 2` float64 values, at most **1,536,016 bytes**
  (about 1.47 MiB) per instance at 96 kHz, excluding object/metadata overhead.
  It never grows from a control signal. The buffer begins silent.
- Feedback magnitude below one and convex interpolation bound the feedback
  loop; the shared signal guard also caps extreme inputs/state. The maximum
  feedback can still produce a very long tail, so choose render tail accordingly.
- There is no time smoothing or crossfade: rapid changes can click or produce
  Doppler-like pitch shifts. Linear interpolation attenuates high frequencies
  during fractional-delay feedback. This is a mono delay, not a reverb.

### Drive and bitcrush

- `drive.amount`: **0–100**. Transfer is `tanh(amount*in)/tanh(amount)`;
  amounts below `1e-8` use identity to avoid division by zero. Unit inputs map to
  unit outputs. Small positive amounts can output above ±1 for inputs above ±1;
  this is saturation, not a final-output limiter. No oversampling is performed.
- `bitcrush.bits`: **1–16**, rounded to the nearest integer during processing.
  `rate`: **0–SR** Hz. Input is clipped to ±1 and rounded to `2^bits` uniformly
  spaced levels including ±1. Those even level counts have no exact zero level;
  silence quantizes to a small positive DC offset (particularly large at 1 bit).
- Bitcrush captures on its first sample, then on a phase-accumulator clock;
  noninteger rate ratios alternate hold lengths. Zero rate holds the last sample
  indefinitely (a clock update already due when rate changes is still consumed).
  Depth and input changes take effect at the next capture. Sample-rate reduction
  has no anti-alias prefilter; its aliasing and stair steps are intentional.

### Table

An instrument table in the spirit of the Dirtywave M8's: a short list of rows
played at a fixed rate after each note, for arpeggios, octave chirps and
stepped level shapes. Rows are not params: they are the node's `rows` field
(1–16 rows, each `{"transpose": int −48..48, default 0, "level": 0..1, default 1}`).
A table with no `rows` has one identity row `{transpose 0, level 1}`.

- Outputs: `freq = in × ratio`, `ratio = 2^(transpose/12)` and `level`, all for
  the current row. `freq` input: **0–1,000,000** Hz (no oscillator limit: the
  oscillator it feeds clamps). Patch `level` into a VCA gain for level steps,
  or `ratio` into anything that should follow the row's pitch.
- `trigger`: **0–1**. A crossing from ≤0.5 to >0.5 restarts at row 0 on that
  sample. Before the first trigger the table sits on row 0 and does not move.
- `step`: static **0.001–10 seconds** per row. `step_beats`: static
  **0–64 beats**; above 0 it replaces `step` with `step_beats × 60 / bpm`.
  Row k starts on sample `round(k × step × SR)` after the trigger (half up),
  computed from a sample count so long tables never drift from the tempo.
  At least one sample per row.
- `length`: static integer **0–16**, rows used; 0 means all rows. It must not
  exceed the number of rows.
- `loop`: static integer **−1–15**, the row to jump to after the last used row;
  **−1 holds the last row**. It must be below `length`. Default 0 loops the whole
  table, as in the M8.
- Rows are edited in the workbench's JSON pane; the rack shows and edits the
  static params and keeps `rows` intact.
- Unlike the M8, a table row has no per-row effect commands; transpose and level
  are the only columns.

### LFO

- Output `out = offset + depth × wave`, where `wave` is −1..1. `depth`, `offset`:
  **±1,000,000**, so an LFO can drive a frequency or cutoff directly
  (for example `depth=900, offset=1400` on `lowpass.cutoff`).
- `rate`: **0–1000 Hz**, modulatable. 0 holds the phase.
- `sync_beats`: static **0–1024 beats**. Above 0 one cycle lasts that many beats
  and `rate` is ignored. The synced phase is computed from a sample count since
  the render start (or the last retrigger), so cycle edges stay exactly on the
  beat grid: a 1-beat square at 120 BPM and 48 kHz flips every 12000 samples.
- `shape`: static integer **0–6**, at phase `p` in [0, 1):
  0 sine `sin(2πp)`; 1 triangle (0 → 1 → −1 → 0, in phase with the sine);
  2 saw down `1 − 2p`; 3 saw up `2p − 1`; 4 square (+1 for `p < 0.5`, else −1);
  5 random step (a new uniform value in [−1, 1) each cycle, held);
  6 drunk (each cycle walks up to ±0.25 from the previous point, reflecting at
  ±1, and glides linearly to it over the cycle: continuous, never jumps).
- `mode`: static integer **0–2**. 0 free: runs from sample 0, ignores `trigger`.
  1 retrigger: a rising `trigger` resets the phase to 0 on that sample.
  2 once: waits at phase 0 until a trigger, runs one cycle, then holds the value
  at the end of the cycle (`wave(1)`: saw up holds +1, saw down −1, sine 0); each
  new trigger runs another cycle.
- Each sample is evaluated at the current phase before advancing, like the
  oscillators. A new random value is drawn at every cycle start, including a
  retrigger. Random values come from a SplitMix64 stream seeded by the node seed
  (the engine derives it from the document `seed` and node index): identical
  scores render identically, and different LFO nodes are decorrelated.

### AHD

- `trigger`: **0–1**, rising edge (re)starts the envelope from its current
  level. Holding trigger high does not restart it.
- `attack`, `hold`, `decay`: static **0–60 seconds**, rounded up to whole
  samples. Attack lasts at least one sample, so with `attack=0` the trigger
  sample emits the peak 1. Attack rises linearly to 1, hold stays at 1, decay
  falls to 0 and the envelope idles at 0.
- `curve`: static integer **0–1**. 0 linear decay; 1 exponential decay
  `(1000^−x − 0.001) / 0.999` for progress x in [0, 1], −60 dB shaped but
  reaching exactly 0 at the end. Attack is always linear.
- Unlike `adsr`, there is no gate: the length is fixed by the times. Use it for
  percussive hits, plucks, or a pitch blip (patch `out` into a VCA gain, or via
  a mixer into a frequency).

### Live edits

Parameter-only edits keep the module state (see `live-engine.md`). For these
modules, `rows`, `length`, `loop`, `shape`, `mode`, `sync_beats` and `curve`
switch immediately; `step` and the AHD times ramp over the usual 8 ms. A table
keeps its current row and its start time (a row beyond the new length clamps to
the last row). A tempo change rebuilds the patch, like any tempo change.

### Demo

A pulse lead arpeggiated by a table (root, octave, fifth, minor third, each a
thirty-second note at 132 BPM, with stepped levels), a triangle LFO synced to two
beats sweeping its duty, and an exponential AHD for the note shape. It renders
with `pipe-go-doep render demo.json` (4.14 s, peak 0.400):

```json
{
  "version": 1, "title": "Table, LFO and AHD demo", "sample_rate": 44100, "bpm": 132, "beats": 8, "tail_seconds": 0.5, "seed": 7,
  "tracks": [{"id": "lead", "patterns": {"a": [{"note": "A3", "beats": 1}, {"note": "C4", "beats": 1}, {"note": "E3", "beats": 1}, {"note": "G3", "beats": 1}]}, "order": ["a", "a"], "transpose": 0}],
  "nodes": [
    {"id": "seq", "type": "sequence", "track": "lead"},
    {"id": "arp", "type": "table", "params": {"step_beats": 0.125, "loop": 0},
     "rows": [{"transpose": 0}, {"transpose": 12, "level": 0.6}, {"transpose": 7, "level": 0.8}, {"transpose": 3, "level": 0.5}]},
    {"id": "osc", "type": "pulse"},
    {"id": "wobble", "type": "lfo", "params": {"shape": 1, "sync_beats": 2, "depth": 0.3, "offset": 0.5}},
    {"id": "env", "type": "ahd", "params": {"attack": 0.002, "hold": 0.05, "decay": 0.35, "curve": 1}},
    {"id": "level", "type": "vca"},
    {"id": "amp", "type": "vca"}
  ],
  "connections": [
    {"from": "seq.freq", "to": "arp.freq"}, {"from": "seq.trigger", "to": "arp.trigger"},
    {"from": "arp.freq", "to": "osc.freq"}, {"from": "wobble.out", "to": "osc.duty"},
    {"from": "osc.out", "to": "level.in"}, {"from": "arp.level", "to": "level.gain"},
    {"from": "level.out", "to": "amp.in"}, {"from": "seq.trigger", "to": "env.trigger"}, {"from": "env.out", "to": "amp.gain"}
  ],
  "output": {"left": "amp.out", "right": "amp.out", "gain": 0.4}
}
```

## Verification

Run `go test ./internal/dsp` using the repository's Go toolchain. Tests cover
constructor/port contracts, invalid and hostile controls, allocation-free ticks,
sine pitch/amplitude, oscillator fundamentals and reset edges, reduced saw alias
energy, table quantization, both LFSR periods and reproducibility, envelope
timing/retrigger/release, integer/fractional/max delay timing, modulated feedback
stability, filter response/stability, sample-and-hold timing, equal-power pan,
gain/mixing, and the saturation transfer. For the modulators they cover table
row timing to the sample (including fractional steps over 1000 rows and
`step_beats` at a tempo), loop/hold/length, retrigger, LFO shapes, exact
tempo-synced cycle edges, the three trigger modes, seeded random/drunk
determinism, AHD timing/curves/retrigger, validation, clones and live ramps.
`internal/engine/modules_test.go` checks live seek equals a straight render for
a patch using all three, and that a rows-only edit keeps module state.
