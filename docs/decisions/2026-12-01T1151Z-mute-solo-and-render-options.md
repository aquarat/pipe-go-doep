# 2026-12-01T11:51Z — Track mute/solo and render options

Status: accepted. Builds on live keyboard input
([2026-12-01T00:40:31Z](2026-12-01T004031Z-live-keyboard-input.md)) and the live
transport ([2026-11-21T20:25:31Z](2026-11-21T202531Z-live-browser-transport.md)).

## Context

A comparison with the Dirtywave M8 found two gaps: per-track mute/solo while
playing (M8 manual p.11) and render options (p.47): rendering part of a song,
repeating it, and per-track stems. The engine already had a per-track
`Voice.mute` for live input, sent on the live worker's `read` payloads.

## Decision

- **Mute/solo is view state, carried by `Voice.mute`.** No score field and no new
  engine path: the transport UI merges its mutes into the live input's voice map
  (`mergeVoices`), so a mute takes effect on the next read without a seek or a
  stream rebuild, in play and monitor mode. Solo follows the M8: while any track
  is soloed, every non-soloed track is muted; mute wins over solo. Saved per
  project UUID in browser storage with the other transport preferences.
- **Live keys always sound.** `Voice.mute` only gates the score, so a key played on
  a muted track is heard. The live-played track keeps its score silent while live
  input is on, whatever its mute button says.
- **Mute never poisons checkpoints.** Muted reads are non-canonical, as live input
  already was: no checkpoints are saved while muted, and a seek restores the
  unmuted score's state and simulates from it. Tested in Go.
- **Offline: `engine.RenderOptions{Mute, StartBeat, EndBeat, Repeats}`.** The zero
  value is the old `Render`, byte for byte.
- **A range sounds like that part of the whole song.** The patch runs silently
  from beat 0 to the range start, so delays, envelopes, oscillator phases and
  noise are where they would be. Rendering cost is the warm-up plus the range;
  the alternative (starting cold at the range) would make a range differ from the
  song and depend on where it starts.
- **Repeats keep module state.** Only the sequences jump back to the range start,
  restored exactly as a live loop's seek would leave them (cursors, held pitch and
  velocity, step pitch effects: slide sources are fixed at compile time, and arp
  and vibrato are evaluated from the note's onset, so a rewound pass glides and
  arpeggiates as in the full song); a delay tail from one pass rings into the next, as if the section were
  written out N times. This differs from the live transport loop, which seeks and
  so restores the canonical state at the loop start each pass. Rendering a loop
  is about a musical result, the live loop about auditioning exactly that span.
  The tail follows the last pass once; a range ending before the score end
  releases every score note for the tail (gates close, pitch effects run on).
- **Range bounds round like notes.** `score.BeatSample` (beat × samples per beat)
  is the one beat-to-sample conversion for score events, render ranges and the
  live loop, so a range or loop starting on a note's beat starts on its onset.
- **Repeats retrigger a note sounding at the range start.** On passes after the
  first, a note that is already sounding at the range start (written earlier, or
  pulled earlier by a groove) gets a note-on there. Warping the range bounds per
  track would make tracks disagree about where the range is; a retrigger keeps
  one range for all tracks and gives every repeat a predictable downbeat. The
  first pass stays the exact slice of the song.
- **Stems mute every other track.** One render per unmuted track. Sources not
  driven by a sequence (drones, free noise) appear in every stem, and non-linear
  shared effects mean stems need not sum exactly to the mix; with a linear patch
  they do (tested). In the browser the stems download as one stored ZIP written by
  a small dependency-free writer, since several separate downloads trip the
  browser's multiple-download prompt.
- **Range and repeats renders have their own timeline.** The page plays them in
  the WAV player but not through the transport synced to the score; a mute-only
  render keeps the timeline and plays through the transport as before.
- **Muted renders are labelled, not hidden.** "Apply track mutes" is on by
  default so a render sounds like what you hear live. A mute-only render still
  counts as this project's WAV for transport playback (same timeline, and useful
  for comparison), but the monitor state, the status line and the transport's
  Rendered WAV source all name the muted tracks ("Rendered · melody, bass
  muted"), so a WAV with tracks missing is never presented as the full mix.
- **Bounds.** Repeats 1..256; a workbench render with options may produce at most
  300 s (the score budget stays 90 s). The CLI has no budget beyond the WAV size
  limit.

## Consequences

- The CLI gains `-mute`, `-from`, `-to`, `-repeats` and `-stems DIR`.
- `pipeGoDoepRequest` takes an optional options JSON argument; the native server
  takes `?options=`; `synthRequest` an optional third argument.
- Rewinding a sequence recomputes all its score state (`sample`, `index`,
  `started`, `scorePitch`, held `frequency`/`velocity` from `Event.PitchAt` at the
  frame before). New per-sequence state must be added to `sequence.rewind` too;
  `TestRepeatsRestorePitchEffects` (slide, arp, vibrato) catches a mismatch.
