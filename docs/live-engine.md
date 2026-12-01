# Incremental DSP engine

`internal/engine.Stream` owns a private project snapshot and one running patch.
`Read(ctx, frames)` emits up to 8192 interleaved stereo float32 frames, clamped to
[-1, 1]. It uses the same sample scheduler and concrete DSP modules as `Render`;
the offline PCM16 WAV renderer and its pre-clamp statistics are unchanged.

## Exact seeking and bounds

The engine saves a checkpoint every half second of canonical playback. A
checkpoint includes all module state, port values, sequence sample/event cursors,
oscillator phase/reset edges, envelope stage/remaining/increment, noise register
and clock, filter integrators/coefficient cache, bitcrusher hold/phase, table
row/sample count, LFO phase/count/random state, AHD stage/position, and delay
write index/history. Concrete type-switch clones deep-copy delay buffers. Only
immutable graph/port/event metadata is shared.

At most **16 checkpoints and 32 MiB of conservatively accounted checkpoint
storage** are retained. Accounting includes delay samples, module structs,
input/output arrays, graph/event metadata (even when shared), and allocation
rounding allowances. Old checkpoints are evicted before a new clone is made;
patches larger than the byte budget simply run without checkpoints. The budget
is for retained checkpoints, not the active patch, validated replacement, project
JSON, or Go heap/GC overhead. No whole-track PCM buffer is allocated.

`Seek` restores the nearest preceding checkpoint, or compiles from zero, then
simulates forward without allocating audio output. A canonical current state can
also satisfy forward seeks. Positions are integer sample frames, including EOF;
out-of-range requests fail. Cancellation is checked at least every 1024 frames.

## Updates

Every update validates and compiles a private replacement first. Invalid graph,
parameter, or score edits leave playback and checkpoints intact. Graph/timing,
score, seed, or sample-rate changes simulate the replacement to the current
wall-clock time, clamped to its duration, before swapping it in atomically.

When node identity/type/order, cables/output routing, tracks, timing, seed and
sample rate match, parameter updates retain the running modules and their state.
Unconnected input controls (since score v2 these include mixer gains, envelope
times and sustain, table `step`, wavetable `bits` and `tune`), the knob part of
patched inputs and output gain ramp over **8 ms**. A newer update starts its ramp
at the current interpolated values. Noise register width is discrete; changing it
retains register history (with width masking). A wavetable keeps its phase when
`bits` crosses an integer. Envelope time changes reach a running stage, which
keeps the fraction done and runs the rest at the new rate; sustain changes
smoothly retarget decay/sustain without retriggering the envelope. Patched inputs
remain driven by their source modules plus their knob.

Automation nodes count as parameter edits when only their points, ranges or
curves change (the lane ids, which are output ports, stay the same and in
order): the lanes switch to the new curves at the current position without a
ramp, re-finding their segment cursors by binary search; every other module
keeps its state. Adding, removing, renaming or reordering lanes is structural.

Parameter updates invalidate all old checkpoints. Live history after an edit is
not canonical history of the latest project, so it is not checkpointed. The next
seek reconstructs the latest project from zero; canonical checkpointing resumes.
Title/ID/UI metadata does not force graph reconstruction.

## Oscilloscope probes

`Stream.SetProbes([]Probe)` installs up to five probes, one per scope channel
(`x`, `y1`..`y4`, unique). Each references a module port
(`node`, `port`, `direction` `input`|`output`) or a stereo bus (`left`|`right`).
The whole list is validated before anything changes; an empty list clears.
References are resolved by node id and port name against the running patch.
A missing node or port is not an error: the channel is reported by
`Unresolved()` and reads `NaN`.

Every frame produced by `Read` records one value per probe into a buffer
allocated once by `SetProbes`, so capture adds no per-sample or per-block
allocation. `ProbeData()` returns the last read's values interleaved per frame
(`frames * len(probes)`), valid until the next `Read`, `Seek`, `Update` or
`SetProbes` (each of which empties it; seeks produce no probe data).

- Output probes read the value the module produced for that frame.
- Input probes read the value the module consumed: the cabled signal, or the
  base/default value including live 8 ms ramps.
- Bus probes read the output after master gain and before the `[-1, 1]` clamp.

The knob of a patched input (score format v2: the node's param for that input,
summed with the cable) is a parameter too, including adding or deleting it
(deleting centres it at 0): the patch and its state stay and the knob part
ramps over the same 8 ms as an unpatched knob. Envelope times, mixer gains,
table `step`, wavetable `bits` and oscillator `tune` are inputs since v2, so
their edits ramp the same way; an envelope segment already running follows the
mid-segment rule in `modules.md`.

Cable trims (`scale`/`offset` on a connection) are parameters, not structure:
an `Update` that changes only trims keeps the patch and its state and applies
the new trims from the next frame (unramped), like the 8 ms parameter path.
The browser's `live-client.js` structure key also ignores trims.

Probes are observers only: PCM, checkpoints and offline WAV output are
identical with or without them. They persist across `Seek` and both kinds of
`Update`; structural updates re-resolve them against the new patch (so they
follow node ids when indices change, and dangle when a node is deleted). A
failed update leaves them untouched.

## Browser bridge

`cmd/pipe-go-doep-wasm` retains `pipeGoDoepRequest` and adds synchronous
`pipeGoDoepStream(action, jsonString)` exactly as described in
[`live-transport-contract.md`](live-transport-contract.md). `open`, `read`, `seek`,
`update`, and `close` manage one live stream per worker. `read.body` is a JS-owned
`Float32Array`, copied in bulk and safe to transfer without retaining a view into
Go memory. Offline rendering is independent of the live engine. Both APIs use the
same interactive limits: 2 MiB source, 48 kHz, 90 seconds including tail, 128 nodes.

The bridge adds a `probe` action (see [`scope-contract.md`](scope-contract.md)):
payload `{"probes":[{"channel":"y1","node":"lead","port":"out","direction":"output"},{"channel":"x","bus":"left"}]}`
returns `{status:200, channels:[...], unresolved:[...]}`; malformed JSON, unknown
fields, a missing or `null` `probes`, invalid channels/references, duplicate
channels or more than five probes return 400 and change nothing. The accepted
list belongs to the worker, not one stream: `open`, `update` and `close` keep it,
and `open`/`update` results include `unresolved`. With no open stream the list is
stored and node probes are reported unresolved. While probes are set, `read`
also returns `channels`, `unresolved` and `probe`, a JS-owned `Float32Array` of
`frames * channels.length` values copied out of Go memory like `body`.

## Live input

Live keyboard input ([live-input.md](live-input.md)) reaches the engine as one
`Voice` per track: `{mute, active, note, velocity, retrigger}`. `SetVoices`
validates the whole map (at most 32 voices; `note` a MIDI number, fractional with
pitch bend, in −12..139; `velocity` 0..1) and replaces the previous one; an invalid
map changes nothing. Before each block, the voices are pushed into every sequence
node bound to that track:

- `active`: the node outputs the live `freq` (`440·2^((note−69)/12)`, no track
  transpose), `velocity` and a high `gate` instead of the score.
- `retrigger`: `trigger` pulses for one frame at the start of the next block. A
  retrigger with `active` false (a key pressed and released between two reads)
  still holds the gate for 10 ms, so short taps are heard.
- `mute`: the track's score notes are silent; its cursor still advances. A live
  note (`active` or a tap) on a muted track still sounds: mute only gates the
  score. The workbench's track mute/solo uses this field too, so a voice can be
  `{mute: true, active: false}` with no live input at all.

`ReadFree(ctx, frames)` produces audio with every track's score silent, without
moving the position, the sequence cursors or creating checkpoints, and without an
end: this is monitor mode, used while the transport is stopped. Voices persist
across reads, seeks and both kinds of update; a retrigger is consumed by the
block that plays it.

Any live state makes the running history non-canonical, like a parameter edit:
no checkpoints are saved, and the next seek rebuilds the latest project from a
canonical checkpoint or from zero, so seeking after live input is exact. The
same holds for mute: muted reads leave no checkpoints, and a seek after
unmuting (or while still muted) restores a checkpoint of the unmuted score and
simulates from it; the mute then applies from the next read, releasing any note
the seek landed in. Offline rendering never sees voices; it takes
`RenderOptions` instead (below).

## Offline render options

`RenderWithOptions(ctx, d, w, RenderOptions{Mute, StartBeat, EndBeat, Repeats})`
(`Render` is the zero value) shapes a WAV export:

- `Mute`: track ids whose sequences never open their gate (unknown ids are an
  error). Sources not driven by a sequence, such as a free-running drone, still
  sound.
- `StartBeat`/`EndBeat`: a beat range; `EndBeat` 0 means the score end. The patch
  runs silently from beat 0 to the start, so the range sounds exactly as that part
  of the full song (first-pass frames equal the matching slice of a full render).
  Range bounds round to samples exactly as score notes do (`score.BeatSample`,
  beat × samples per beat), so a range that starts on a note's beat starts on
  its onset; seconds × rate can differ by a frame at a .5 tie. The live
  transport's loop bounds use the same rounding.
- `Repeats` (1..256, 0 = 1): the range plays this many times. At each pass the
  sequences are put back exactly as a live loop's seek leaves them: cursors, held
  pitch and velocity, and pitch effects (a slide glides from the same source
  pitch, an arpeggio or vibrato resumes at the same phase), so every pass of a
  sequence's outputs is identical. Every other module keeps its state, so a delay
  tail from one pass rings into the next, as if the section were written out
  several times. (The live transport's loop seeks the whole patch instead, so its
  passes are identical in every module.) On every pass after the first, a note
  already sounding at the range start (written earlier, or pulled earlier by a
  groove) is retriggered there, so each repeat begins with a note-on; the first
  pass stays the exact slice of the song.
- The tail (`tail_seconds`) follows the last pass once. For a range that ends
  before the score end the sequences hold: gates close, no later note starts,
  and the last note's pitch effects (vibrato, arpeggio, slide) run on through its
  release as they would in the song.
- Automation lanes follow the sequences: each pass rewinds them to the range
  start (binary search), so every pass of a lane is identical, and the tail
  after a range that ends early holds each lane at the value of the last
  rendered sample (a point exactly on the end beat belongs to the next section).
  A range to the score end plays the lanes on through the tail as in the song.

Output length is `repeats × range + tail` frames, using the same rounding as a
whole-score render, which the zero options reproduce byte for byte. Equal options
give identical bytes. `StemOptions(d, o, track)` mutes every other track for a
per-track stem.

The bridge's `read` payload takes two optional fields: `"free": true` uses
`ReadFree` (`done` is then always false and `position` does not move), and
`"voices": {...}` calls `SetVoices` before reading. Voices omitted from a read
keep their previous state; `{}` releases all. A rejected payload changes nothing.

## Live mode

Live mode ([live-mode.md](live-mode.md)) lets each track play a clip (a looping
pattern, its order from an entry, or nothing) switched by quantised cues.

- `SetPerformance(true)` gives every sequence node a performer whose clip is
  the track's order from entry 0 at beat 0, fast-forwarded to the current
  sample: the song, so entering is seamless. `SetPerformance(false)` puts each
  node back on its compiled song events at the current sample.
- In live mode a sequence node holds only the current pattern pass's events.
  When the sample reaches the pass end it compiles the next pass with
  `score.Document.CompilePass` (the song scheduler, one order entry at a time,
  carrying compensated summation across entries), or fires a pattern-end cue.
  Beat-grid and `now` cues store their firing sample and start beat when queued,
  so `Cue` before a read at a given position always fires at the same sample.
- The node keeps the last started event of a replaced pass as `carry`, so a
  cut note's pitch effects continue into its release and the next slide starts
  from it.
- `Cue` validates the whole list (`ValidateCues`; at most 64) before queueing
  any; cues need live mode. `Clips()` reports each track with a sequence node.
- Live mode is non-canonical: no checkpoints are saved, and `Read` is not
  limited to the song's frames. `Seek` keeps live mode but restarts every track
  on the song at the target and drops cues (also when the seek is cancelled
  part-way; a rejected frame changes nothing). A structural `Update` keeps live
  mode, the position (even past the song) and each track's clip and loop
  phase on the new score, and reschedules pending cues from there; module
  state restarts. A parameter-only update changes nothing about clips.
- Beat-grid and `now` cues are scheduled on each track's grooved clock
  (`score.Document.TrackBeatSample` and its inverse `TrackSampleBeat`), so the
  cut and the new pass's first onset coincide. Pattern clips must be at least
  `MinLoopFrames` (64) long.
- Performer state is plain values, and `Patch.clone` copies it.
- Automation nodes follow the global clock in live mode (they have no clips):
  their position is the stream sample, so past the song end they hold their
  last values, and a structural update re-seeks them to the live position.

The bridge's `read` payload takes `"perform": bool` (applied before the block)
and `"cues": [...]` (applied after `perform`; 409 without live mode). Voices,
perform and cues are all validated before any of them applies, so a rejected
read changes nothing. Results include `"performing"` and, while performing,
`"clips"`; `done` is never true while performing.

## Verification

- `go test ./...`
- `GOOS=js GOARCH=wasm go build ./cmd/pipe-go-doep-wasm`
- `GOOS=js GOARCH=wasm go test -exec "$(go env GOROOT)/lib/wasm/go_js_wasm_exec" ./cmd/pipe-go-doep-wasm`

Automation nodes (`internal/engine/automation.go`) are scheduled like
sequences: their position is the stream sample, so they are part of the
checkpointed state (segment cursors and position; compiled lanes are immutable
and shared by clones), seeks replay them exactly, and free reads (monitor mode,
`ReadFree`) hold their outputs at the playhead.

Tests cover exact block/sample scheduler parity and WAV quantization, stereo
effects/noise/sequence/envelope state, repeated forward/backward seeks across
checkpoint eviction and delay wraps, parameter ramps/retargeting without phase
reset, atomic invalid updates, equivalent-time replacements, delay-memory caps,
all DSP clone types, probe values against independently computed module
inputs/outputs and pre-clamp bus values, probes across seeks and both update
kinds, dangling probes, atomic invalid probe lists, zero added allocations, live voices
(override, mute, minimum gate for taps, free reads that leave the score and
seeking exact, persistence across seeks and updates, atomic rejection), and
the actual WASM bridge lifecycle/typed buffers including `probe` and live voices.
