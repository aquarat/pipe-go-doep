# Score format (version 2)

A score is one JSON object describing tempo, monophonic tracks, a modular audio
graph, and explicit stereo outputs. `internal/score.Parse(io.Reader)` decodes and
validates it; `Document.Validate()` also supports documents constructed in Go.
`Document.CompileTrack(id)` validates the document and returns sample-indexed
note events. These operations use only the Go standard library.

## Example

```json
{
  "version": 2,
  "title": "Two notes",
  "sample_rate": 48000,
  "bpm": 120,
  "beats": 4,
  "tail_seconds": 1,
  "seed": 42,
  "tracks": [{
    "id": "melody",
    "transpose": 0,
    "patterns": {
      "phrase": [
        {"note": "A4", "beats": 1},
        {"note": ".", "beats": 1},
        {"note": "C#5", "beats": 2, "velocity": 0.7, "gate": 0.8}
      ]
    },
    "order": ["phrase"]
  }],
  "nodes": [
    {"id": "seq", "type": "sequence", "track": "melody"},
    {"id": "osc", "type": "sine"},
    {"id": "env", "type": "adsr", "params": {"attack": 0.01, "release": 0.2}},
    {"id": "amp", "type": "vca"},
    {"id": "velocity", "type": "vca"}
  ],
  "connections": [
    {"from": "seq.freq", "to": "osc.freq"},
    {"from": "seq.gate", "to": "env.gate"},
    {"from": "seq.trigger", "to": "env.trigger"},
    {"from": "osc.out", "to": "amp.in"},
    {"from": "env.out", "to": "amp.gain"},
    {"from": "amp.out", "to": "velocity.in"},
    {"from": "seq.velocity", "to": "velocity.gain"}
  ],
  "output": {"left": "velocity.out", "right": "velocity.out", "gain": 0.3}
}
```

## Versions and CV summing

**Version 2** (current) patches like a Eurorack: every module input has a knob
(the node's param of the same name) and a jack. For an input with a cable, the
module sees, every sample,

```
knob + source × scale + offset      clamped to the input's range
```

where `knob` is the node's explicit param for that input, or **0** when it is
absent (a centred knob). A patched input's knob is an offset: it may be anywhere
within ±(max − min) of the input's range, widened to include the range itself
(`dsp.PatchedKnobRange`; a patched lowpass `cutoff` knob may be 0 or −500
although the unpatched range starts at 1, and every knob valid unpatched stays
valid once patched). Unpatched params keep their
normal ranges; a version 1 document's params keep version 1 validation. An input without a cable sees its explicit param, or
the port default, exactly as before. One cable per input; use a mixer to sum
several sources. So `{"cutoff": 800}` plus an LFO cable sweeps around 800 Hz,
and a cable into an input with no knob delivers the cable's value alone.

**Version 1** meant "a cable replaces the knob": an explicit param on a patched
input had no effect. `score.Parse` accepts both and returns version 2:
`score.Migrate` deletes explicit params on patched inputs (they never did
anything) and sets `version` to 2, so a version 1 document renders
byte-identically after migration (checked against the 88ecdb4 build for every
bundled example; see the 2026-12-01 decision record). The CLI, the WASM worker
and the native server all parse through it; the workbench migrates the same way
in JavaScript when it loads a project (`migrateProject` in `project-state.js`),
before filling in default knobs. A version 1 document may contain anything
version 2 can (automation nodes included); it is migrated by the same rule.
`engine.Compile` given an unmigrated version 1 `Document` built in Go applies
the version 1 rule directly.

`score.Downgrade` goes the other way for tools that want version 1: each knob
on a patched input is folded into its cable's `offset` and deleted. The result
means the same, though the additions round in another order, and ports added
since (for example `tune`) are kept, so an older build may still reject it.

The engine clamps a summed value (knob ≠ 0) itself, except an oscillator's
`freq`, which the oscillator clamps only after `tune` scales it (so a knob of k
is exactly a cable offset of k); an unsummed cable's value is
clamped by the module to the same range, so the module sees the same number
either way. A scope probe on a summed input shows the clamped sum.

## Document fields

| Field | Meaning / bounds |
| --- | --- |
| `version` | Integer `2` (current) or `1` (migrated on parse; see [Versions](#versions-and-cv-summing)). Every save writes 2. |
| `id` | Optional project UUID; absent/empty means a legacy document without identity. |
| `_ui` | Optional editor metadata: `tree_expanded`, `scope` and `midi_map`. |
| `title` | Optional display text, at most 1024 UTF-8 bytes. |
| `sample_rate` | Integer, 8000–96000 samples/second inclusive. |
| `bpm` | Finite tempo, 1–1000 beats/minute inclusive. |
| `beats` | Finite musical duration, greater than zero and at most 5000 beats. |
| `tail_seconds` | Optional nonnegative effect/release tail, default 0. |
| `seed` | Optional unsigned 64-bit integer seed, default 0. |
| `tracks` | Track definitions; may be empty for a graph without sequencers. |
| `nodes` | At least one graph node. |
| `connections` | Directed `node.port` connections; may be empty. |
| `output` | Explicit `left`, `right` source references and finite `gain` in 0–16. |

The total duration `beats * 60 / bpm + tail_seconds` must be at most 300 seconds.
Its WAV frame count, `round(totalDuration * sample_rate)`, must be at least one;
`Validate` rejects positive durations that round to zero frames. The tail counts
toward this minimum as well as the maximum.
Timing, sample rate, version, and output references must be supplied. Missing
`output.gain` is Go's zero value (silence), so set it explicitly. Other optional
numeric fields use zero unless otherwise noted below.

Identifiers (tracks, patterns, nodes, ports, types, and parameter names) have at
most 64 ASCII characters: an initial letter or underscore followed by letters,
digits, underscores, or hyphens. Track IDs and node IDs are unique within their
respective namespaces. Pattern names are local to a track.

## Project identity and editor state

`id` and `_ui` are backward-compatible additive fields (since version **1**). Existing
scores without either field still parse. Neither field affects scheduling, DSP,
random seeds, or rendered audio. Go preserves a supplied identity when parsing
and serializing; it does not generate one. The browser assigns a UUID when loading
a legacy project and retains it in saved/exported JSON. The bundled examples each
carry a stable, generated version-4 UUID.

A nonempty `id` must have the canonical UUID shape
`xxxxxxxx-xxxx-Vxxx-Nxxx-xxxxxxxxxxxx`, using hexadecimal digits, version `V` in
1–8 and variant `N` in `8`, `9`, `a`, or `b`. Hex letters are case-insensitive and
their original case is preserved. Braces, URN prefixes, and surrounding whitespace
are rejected. This project identity is independent of track/node identifiers.

```json
{
  "id": "20a08ffd-4fcb-4470-a0e1-17cc5ec3de0c",
  "_ui": {"tree_expanded": ["", "/tracks", "/tracks/0"]}
}
```

This fragment shows only the optional metadata. `_ui.tree_expanded` is an array
of unique JSON Pointer strings describing expanded JSON-tree rows. The empty
string `""` identifies the root; every other pointer starts with `/`. Inside a
path token, `~0` escapes a literal tilde and `~1` escapes a literal slash; other
tilde escapes are invalid. URI-fragment pointers such as `#/tracks` are not
supported. Paths need not currently resolve, so edits can leave harmless stale
view state. At most 4096 paths are allowed, each at most 1024 UTF-8 bytes.
Duplicate paths, including duplicate root entries, are rejected.

Missing `_ui`, missing/empty `tree_expanded`, and paths not listed all default to
collapsed. Tree expansion travels with the project JSON. Pane visibility and
component-specific views live in browser storage keyed by the project UUID.
Unknown `_ui` fields are rejected just like unknown score fields.

### Oscilloscope probes

`_ui.scope` stores the oscilloscope patch. It never affects scheduling, DSP or
rendered audio.

```json
"_ui": {
  "scope": {
    "mode": "yt",
    "inputs": {
      "y1": {"node": "lead", "port": "out", "direction": "output"},
      "x": {"bus": "left"}
    }
  }
}
```

- `mode` is optional: `yt` (Y1-Y4 against time; the default) or `xy` (each Y
  against X).
- `inputs` is optional and maps channel names `x`, `y1`, `y2`, `y3`, `y4` to a
  probe reference: either `{"node", "port", "direction"}` with identifier-shaped
  `node`/`port` and `direction` `input` or `output`, or `{"bus": "left"|"right"}`
  (stereo output after master gain, before clamping). Exactly one form is
  allowed; mixing `bus` with node fields, `null` references and unknown fields
  are rejected.
- A reference to a node or port that does not exist is valid. It is a dangling
  probe shown as unresolved, so deleting a module never invalidates a project.

Display settings (timebase, scales, trigger, persistence) are browser view
state, not `_ui`.

### MIDI CC mappings

`_ui.midi_map` maps MIDI control changes onto node parameters for the
workbench's MIDI learn (see [live-input.md](live-input.md#midi-cc-mapping)). It
never affects rendering.

```json
"_ui": {"midi_map": [{"cc": 74, "channel": 0, "node": "lead_filter", "param": "cutoff", "min": 200, "max": 4000}]}
```

At most 128 entries. `cc` is 0–127; `channel` is 0–15, or omitted for any
channel; `node` and `param` are identifiers; `min` and `max` are finite numbers
in −1e9–1e9 (CC 0 gives `min`, CC 127 gives `max`; `min > max` inverts). A
mapping to a node or parameter that does not exist is valid and ignored.

## Tracks and pitches

Each track has `id`, a nonempty `patterns` map, a nonempty `order` array, an
optional integer `transpose` (semitones, default 0, range −127–127) and an
optional `groove` (see [Grooves](#grooves)). Each pattern is a nonempty step
array. `order` names existing patterns in playback order:
`["verse", "verse", "chorus"]` plays the verse twice. There is no implicit loop.

An order entry is either a pattern name or an object with a per-entry transpose,
like an M8 chain transpose: `{"pattern": "verse", "transpose": 5}`. `transpose`
is an integer −48–48 (default 0) added to the track transpose, so one pattern
can be reused over a chord progression. Unknown keys are rejected. Every written
pitch of the pattern and its final pitch (written + track + entry transpose) must
lie in MIDI 0–127; validation reports the offending order entry. Go represents
entries as `score.OrderEntry{Pattern, Transpose}` and writes a plain string when
the transpose is zero; `score.Order("a", "b")` builds plain entries. Browser code
reads entries through `orderPattern`/`orderTranspose` in
`internal/workbench/static/score-model.js`.
Tracks begin at beat zero; use rests for an initial offset. Playback after the
last ordered pattern is silent at the sequence gate, even if document beats
remain. All tracks share the document tempo and musical end.

Each step has:

- `note`: scientific pitch such as `C4`, `A4`, `F#3`, or `Bb2`; `.` is a rest.
  Letters A–G are case-insensitive, with an optional single ASCII `#` or `b`,
  then an integer octave. Double accidentals and Unicode accidentals are not
  supported. Enharmonic notes work across octave boundaries (`B#3` is `C4`).
  Both the written pitch and transposed pitch must lie in MIDI 0–127
  (`C-1` through `G9`). Octave text has one or two digits, optionally negative.
- `beats`: finite length, 0.000001–5000 inclusive. This advances the track even
  for rests or silent notes.
- `velocity`: optional finite value in 0–1, default **1**. Explicit zero is
  retained and still yields a timed note event when its gate has positive length.
- `gate`: optional finite fraction of the step in 0–1, default **0.85**. A value
  of 1 sustains to the next step; 0 produces no event. Gates above 1 are rejected
  to preserve monophony. `null` velocity or gate has the same meaning as omission.

- `fx`: optional per-step effects, see [Step effects](#step-effects).

Rest steps' optional velocity/gate/fx fields are validated but have no audible
effect. Pitch conversion uses equal temperament: `440 * 2^((MIDI - 69) / 12)` Hz.

## Step effects

`fx` is an object of optional effect keys inspired by the Dirtywave M8's ARP,
PSL, PVB, RET, DEL, KIL, CHA and NTH commands. Unknown keys are rejected; on
rests `fx` is validated and ignored.

```json
{"note": "C4", "beats": 0.5, "fx": {"arp": [0, 4, 7], "arp_speed": 0.125, "chance": 0.75}}
```

| Key | Type / range | Meaning |
| --- | --- | --- |
| `arp` | 1–8 integers, each −48–48 | Semitone offsets cycled while the note sounds (pitch only; no retrigger). |
| `arp_speed` | beats, 0.001–4, default 0.0625 | Time per arp entry. |
| `slide` | beats, 0–5000 | Glide from the track's previously sounding pitch to this note over this time, linear in semitones. No previous note: no glide. |
| `vibrato_depth` | semitones, 0–12 | Peak depth of a sine pitch modulation. |
| `vibrato_rate` | Hz, 0–50, default 6 | Vibrato rate; phase 0 at the note onset. |
| `retrigger` | integer 1–64 | Play the note this many times, evenly across its sounding length. Each hit is its own event with a trigger pulse; adjacent hits share boundaries, so the gate stays high and the trigger retriggers envelopes. |
| `delay` | beats, ≥ 0 and < the step's `beats` | Start the note late. The step length is unchanged and the gate end stays put, so the gate shortens; a delay past the gate end silences the note. |
| `cut` | beats, > 0 (≤ 5000) | End the gate this long after the (delayed) onset, if earlier than the gate would end anyway. |
| `chance` | 0–1, default 1 | Probability the note plays, decided deterministically (below). |
| `every` | integer 1–64 | Play only on some passes of this pattern (below). |
| `every_offset` | integer 0–63, < `every`, default 0 | Which pass of `every` plays. |

Integer keys reject fractional JSON numbers. All times in beats convert to
samples at the document tempo; the groove warps step boundaries only, not
`arp_speed` or `slide` durations.

**Chance** rolls `u = chanceRoll(seed, track id, order-entry index, step index)`
in [0, 1) and plays when `u < chance`: FNV-1a over the track id, XORed with the
document `seed` and the (index + 1) of the order entry and step multiplied by
two odd constants, then a SplitMix64 finaliser (`internal/score/fx.go`). The
same score therefore always makes the same choices; changing `seed` changes them.

**Every** counts the passes of the step's pattern in this track's order
(0-based, counting only entries naming this pattern, whatever their transpose).
The note plays when `pass mod every == every_offset`: `{"every": 2,
"every_offset": 1}` plays on the second, fourth, … pass.

Chance and every are decided per step before delay, cut and retrigger. A note
they skip produces no events and does not count as the previous pitch for a
later slide.

**Pitch effects** (arp, slide, vibrato) compile into the event as `PitchFX`;
`Event.PitchAt(sample)` is the frequency at an absolute sample:

```text
t      = sample − origin            (origin: the step's delayed onset sample)
base   = from × (to/from)^(t/slide)  while t < slide samples, else to
pitch  = base × 2^(arp[floor(t / arpSamples) mod len] / 12)
             × 2^(vibrato_depth × sin(2π × rate × t / sampleRate) / 12)
```

All retrigger hits of a step share one `PitchFX`, so arp and vibrato phase run
on across hits instead of restarting. The slide's `from` is the previous
emitted event's `PitchAt(origin − 1)`, i.e. exactly what the `freq` output was
just before this note, including that note's own arp or vibrato.

## Grooves

```json
"groove": {"grid": 0.5, "weights": [7, 5]}
```

A groove is a per-track time warp, like an M8 groove. `grid` is 0.001–64
beats; `weights` has 1–16 numbers, each 0.01–100. Each cycle of
`len(weights) × grid` beats is split into slots; slot `i` lasts
`weights[i] / mean(weights) × grid` beats. Every step start/end beat (and
every delay, cut and retrigger boundary) is mapped through this piecewise-linear
warp before conversion to samples. Cycle boundaries map to themselves, so a
grooved track stays aligned with straight tracks at every cycle. The groove
applies to the whole track, measured from beat 0. The song's musical end
is compared with the warped onset: a step written at or after `beats` still
plays (clipped at the end) when the groove pulls its onset before the end. `[7, 5]` on an eighth-note
grid is a gentle swing; `[2, 1]` is a triplet shuffle. Beat positions in the
score view stay straight; only the sample timing moves.

## Scheduling and sequence outputs

Beat durations accumulate continuously across pattern boundaries. Compilation
uses compensated floating-point summation and rounds each **absolute** boundary
to the nearest sample (`math.Round`, ties away from zero):

```text
start = round(startBeat * 60 / bpm * sampleRate)
end   = round((startBeat + stepBeats * gate) * 60 / bpm * sampleRate)
```

The implementation precomputes samples per beat. Ends are capped at the next
step boundary and the rounded document musical end. This avoids accumulating
per-step sample-rounding drift. With a groove, `startBeat` and the gate-end beat are warped first. The result is
an ordered `[]Event`, each with `Start`, exclusive `End`, `Frequency`,
`Velocity` and an optional `FX` (`*PitchFX`, nil when the pitch is constant). Rests do not create events;
notes that round to zero samples are omitted. No event begins or extends into
the effect tail. A short order is not repeated to fill the document; an overlong
order is clipped. Adjacent gate-1 notes may touch but cannot overlap.

**Emitted note onsets in each track must be at least two samples apart**,
including retrigger hits and delayed notes. A
one-sample note immediately followed by another note is rejected; a one-sample
note followed by a one-sample rest and another note is valid. The trigger output
needs a low sample between its one-sample pulses so rising-edge ADSR and reset
inputs can distinguish them. `CompileTrack` checks this after quantization and
clipping and returns an actionable error: lengthen steps, add a rest, or increase
the sample rate (or reduce retrigger/delay). This temporal check is performed during track/engine compilation,
not structural `Validate`. Omitted zero-length/gate-zero events and rests do not
create triggers and are excluded; emitted zero-velocity notes still count.

The engine's `sequence` node consumes these events and exposes `freq`, `gate`,
`velocity`, and `trigger`. Gate is high for `[Start, End)`; trigger pulses for one
sample on note-on, including adjacent legato notes. During rests and after the
final event, gate and trigger are zero. **Frequency and velocity hold their last
note values through rests and envelope release; initial frequency is 440 Hz and
initial velocity is zero.** This
allows a velocity-controlled VCA to preserve an ADSR release instead of cutting
it off at note-off.

With pitch effects, `freq` is `PitchAt(sample)` of the sounding event while the
gate is high, and keeps following the last started event's `PitchAt` through
gate-off, release and rests until the next onset (so a vibrato or arp carries
on into the release). Notes without pitch effects hold their frequency exactly
as before. Live keyboard input overrides `freq` as before; after a live note,
the score's animated pitch does not take `freq` back until the next score note.
Because `PitchAt` is a pure function of the sample and events are immutable,
offline render, live playback and seek from a checkpoint stay sample-identical.

## Graph validation boundary

A node has `id`, `type`, optional numeric `params`, and an optional `track`.
Only `sequence` nodes may specify `track`; they require an existing track and
accept no static parameters. Other node types and their parameter names/ranges
are validated by the DSP factory. Score validation bounds every static parameter
to a finite number in −1e9–1e9 and checks names. Only `table` nodes may specify
`rows` (1–16 rows of `{"transpose": −48..48, "level": 0..1}`, both optional);
see [the table module](modules.md#table). Only `automation` nodes may specify
`lanes`, and they require them (see below); they accept no `params` or `track`.

### Automation lanes

An `automation` node's outputs are its `lanes`
([the automation module](modules.md#automation)):

```json
{"id": "auto", "type": "automation", "lanes": [
  {"id": "cutoff", "min": 200, "max": 8000, "points": [
    {"beat": 0, "value": 400}, {"beat": 16, "value": 6000, "curve": "smooth"}]}
]}
```

- `lanes`: 1–8 lanes. Each lane has an `id` (an identifier, unique within the
  node; it is the output port name), finite `min` < `max`, each within
  −1e6..1e6, and `points` (0–4096; may be omitted or `null`, meaning none).
- A point has `beat` (finite, 0..1e6, strictly greater than the previous
  point's), `value` (within the lane's `[min, max]`) and an optional `curve`
  for the segment to the next point: `linear` (default; omitted when saved by
  the workbench), `step`, `smooth` or `exp`. Unknown curve names are rejected.
- At most 16,384 points per document across all lanes of all nodes.
- Beats are on the song clock without groove; points past `beats` are allowed
  (they matter in live cue mode, which plays past the song end).

Connections specify `from` and `to` as `node.port`. Score validation checks
reference syntax, node existence, and one source per destination input.
Optional `scale` (default 1) and `offset` (default 0) trim a cable, like a CV
trim knob: the input receives `source × scale + offset`. Both must be finite
and in −1e6–1e6; the workbench omits them when they are the defaults, e.g.
`{"from": "lfo.out", "to": "osc.freq", "scale": 100, "offset": 440}`. Both
output references must exist at node level; left and right may use the same
source. The graph compiler additionally checks port existence, input/output
direction, supported module types and parameters, and acyclicity. Passing score
validation alone does not guarantee a graph can be rendered.

## Untrusted-input limits

`Parse` accepts at most 4 MiB including whitespace. It rejects unknown struct
fields at all nesting levels, malformed JSON, non-object top-level values, and
any second JSON value or trailing non-whitespace data. JSON decoding uses Go's
standard `encoding/json` field matching and duplicate-key behavior (later keys
win); it does not implement a separate canonical-JSON parser.

The following limits apply **across the entire document**, not per track:

| Resource | Maximum |
| --- | ---: |
| Tracks | 32 |
| Nodes | 128 |
| Connections | 1024 |
| Patterns | 1024 |
| Stored steps | 65,536 |
| Order entries | 16,384 |
| Expanded steps after order repetition | 262,144 |
| Potential note events after order repetition (retrigger hits count) | 131,072 |
| Parameters per node | 32 |
| Automation lanes per node / points per lane / points per document | 8 / 4096 / 16,384 |
| Expanded JSON-tree paths | 4096 |
| Bytes per JSON-tree path | 1024 |

Unused patterns are validated and count toward stored limits. Every order entry
counts toward expanded limits, including repetitions and entries after the
musical end. Every non-rest ordered step counts as a potential event even when
its velocity/gate is zero, its event will be clipped away, or chance/every will
skip it; a step with `retrigger: n` counts as `n` events. These conservative
limits prevent short JSON orders from expanding into unbounded scheduler work.
`CompileTrack` revalidates programmatically modified scores before allocation.
