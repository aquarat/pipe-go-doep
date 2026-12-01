# 2026-12-01T00:40:31Z — Live keyboard input and recording

Status: accepted. Adds the real-time MIDI that
[2026-11-21T18:21:13Z](2026-11-21T182113Z-modular-offline-core.md) left as future
work. Builds on the live transport of
[2026-11-21T20:25:31Z](2026-11-21T202531Z-live-browser-transport.md).

## Context

The owner asked for live MIDI input (play a patch from a keyboard, to preview it)
and MIDI input recording. The live transport already streamed the Go engine
through a worker and an AudioWorklet with about 100 ms queued, and only while
the score played. Scores are monophonic per track: a `sequence` node turns a
track's steps into `freq`, `gate`, `velocity` and `trigger` signals.

## Decision

- **Keys drive a track's sequence node.** Live input picks one score track; its
  sequence nodes output the keyboard's note instead of the score, and the track's
  score is muted. No new module type and no change to the score format: any patch
  that plays a track can be played live, and a recording becomes ordinary steps.
- **Monophonic, last-note priority, retrigger on every new sounding note.** This
  matches the score model (one voice per track). Polyphony would need voice
  allocation across several patched voices; not done.
- **Same engine, no second synth.** Keyboard state rides on the engine's next
  `read`; a stopped transport runs the patch in a free mode (`ReadFree`) that
  neither moves the score nor checkpoints. Live state marks history
  non-canonical, so seeking afterwards rebuilds exact score state.
- **Short, adaptive queue only while live input is on.** It starts at 30 ms and
  grows 10 ms per underrun up to 100 ms (fixed 20–80 ms selectable), refilled in
  reads of at most 1024 frames, progress every 128 frames; playback without live
  input keeps 100 ms. With 256-frame reads the queue underran constantly in
  headless Chromium with the Lantern Duel example, even after growing to its
  100 ms ceiling; the engine kept up on average, so the small reads were the
  limit. 1024-frame reads settled at 60 ms. No
  SharedArrayBuffer or cross-origin isolation, so the static site's headers stay
  as they are.
- **Inputs:** Web MIDI (all inputs, omni) and the computer keyboard, which also
  covers Safari, which has no Web MIDI.
- **Recording** captures the mono voice. With the transport playing, times are
  the audible transport position (worklet report plus output latency), so takes
  line up with the score; stopped, a take starts at its first note. Takes are
  quantised (1/16 by default), written as a new pattern that becomes the track's
  order (earlier patterns kept), or saved as a type 0 MIDI file.

## Consequences

- Key-to-sound latency is the queue, plus up to about a third of it before the
  next read, plus the browser's output latency: roughly 50–110 ms, depending on
  where the adaptive queue settles and the audio device. Lower needs the synth
  inside the AudioWorklet, which the Go WASM runtime does not suit.
- Pitch bend is heard but not recorded (score steps have no bend). Velocity is
  recorded per note.
- While live input mutes a track the stream is non-canonical, so no checkpoints
  are saved; the first seek after a long live session replays from the last
  canonical state and can pause briefly (as after a parameter edit).
- Writing a take replaces the track's order. The old order is reported in the
  status line, and its patterns stay in the track.
- Polyphonic playing, MIDI channel/device selection, a metronome or count-in,
  and overdub merging are not implemented.
