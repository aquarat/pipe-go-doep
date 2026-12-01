# Live keyboard input and recording

The **Live input** strip under the transport lets you play a project's patch
from a MIDI keyboard or the computer keyboard, and record what you play into the
score or a MIDI file. It uses the same Go live engine as live playback, so what
you hear is the patch exactly as it renders.

## Playing

1. Choose the **Track** to play. The list holds the score tracks that have a
   `sequence` node; your notes drive that track's sequence outputs (`freq`,
   `gate`, `velocity`, `trigger`) and so every module patched from them.
2. Tick **Play live**. While it is on, the chosen track's own score notes are
   silent in the live synth, and the patch keeps running when the transport is
   stopped (monitor mode), so you can play and turn rack knobs at the same time.
   Other tracks play as usual when you press Play. A **Rendered WAV** is a fixed
   recording: playing it plays every track, and your keys sound on top.
3. Play with:
   - **Connect MIDI**: asks the browser for MIDI access (Web MIDI) and listens to
     every connected input, on all channels. Devices plugged in later are picked
     up automatically. Chrome and Edge support Web MIDI; Firefox asks you to
     allow it for the site; Safari does not support it.
   - **Computer keys** (on by default): `A S D F G H J K L ; '` are white keys from
     C, `W E T Y U O P` the black keys. `Z` / `X` move down / up an octave, `C` / `V`
     lower / raise velocity. Keys are ignored while typing in a text field or while
     the score's pattern editor grid has focus (`[data-keyboard-owner]`); a held
     key always stops when released, wherever focus has moved. Keys work in the
     main window and in a popped-out monitor window.

Each track is one monophonic voice, like the score. The last key pressed sounds;
releasing it returns to a key still held. Every new note retriggers the envelope
(the score's `trigger` output pulses), including the return to a held key, so a
recording plays back the way it sounded. MIDI note velocity, the sustain pedal
(CC 64), pitch bend (±2 semitones) and all-notes-off (CC 120/123) are used. Track
`transpose` applies to written score notes, not to keys: a key sounds its own pitch.

**Buffer** sets how much audio is queued ahead of the speakers while live input is
on. **Auto** (the default) starts at 30 ms and adds 10 ms after each dropout, up
to 100 ms; the transport status shows the current size and the dropout count.
Fixed sizes of 20–80 ms are also offered. Live playback without live input keeps
its 100 ms queue. On top of the buffer comes the browser's own output latency
(often 10–40 ms, more with Bluetooth audio). In headless Chromium on the
development machine, Auto settles at 60 ms with the Lantern Duel example playing.

## MIDI CC mapping

Knobs and faders on a MIDI controller can move rack controls, like the M8's
MIDI mapping view. Mappings are saved in the project (`_ui.midi_map`, see
[score-format.md](score-format.md#midi-cc-mappings)); they never change how the
project renders.

1. Press **Connect MIDI** (above). CCs are received from every input and channel.
2. In the rack, press **MIDI learn**, click a dial (or a macro's knob or name)
   — it flashes yellow — and move a control on the controller. The first CC
   received is mapped to that parameter, with a default range: a macro's knob
   range; two octaves either side of the current value for frequency/time
   controls; the control's own range otherwise (−1..1 for signal-level inputs).
   Mapped dials show a `CC74`-style badge. Press **MIDI learn** again to stop.
3. Moving the control then moves the rack control exactly as a drag does: the
   dial follows and the live synth previews the value (at most once per 16 ms),
   and the value is committed to the project once the controller has been idle
   for 300 ms. CC 0 gives `min` and CC 127 `max`; frequency and time controls
   sweep geometrically when both ends are positive, others linearly; integer
   controls round and every value is clamped to the control's range.
4. The rack's **MIDI map** list shows every mapping: CC, channel (any by
   default; choose 1–16 to restrict it), target, editable **min**/**max** (swap
   them to invert) and **Remove**.

Like the M8, a parameter has at most one mapping (learning it again replaces
it), but one CC can drive several parameters; macros (see
[rack-visualisation.md](rack-visualisation.md#patching-aids)) drive several
inputs from one knob. At most 128 mappings. A mapping whose node or parameter
no longer exists is kept but ignored. CC 64 (sustain) and 120–127 (channel
mode) keep their meanings and cannot be mapped; output gain is not mappable.
MIDI is ignored while there are unapplied JSON source edits.

## Recording

Press **● Record**, play, and press it again to stop.

- With the transport **stopped**, the take starts at its first note.
- With the transport **playing** (live synth, or a rendered WAV that matches the
  project), times are the transport positions you heard, allowing for the output
  latency, so the take keeps its place in the score. It ends when the transport
  stops or a loop wraps back, at the last position heard (a held note is kept
  to there). Changing the track also ends a take.

**Quantise** (1/16 by default) snaps note starts and ends to the grid; a note is at
least one grid step long. With quantise off, times keep a 1/480-beat grid and a
note is at least 1/64 beat. Notes are monophonic: a note ends where the next one
starts, and of two notes in one grid step the later one is kept. Pitch bend is
heard but not recorded: the take holds the keys pressed. A note that would fall
outside MIDI 0–127 once written back through the track's transpose is skipped
and counted in the take summary.

After stopping:

- **Write take to track** adds the take to the track as a new pattern
  (`take_1`, `take_2`, …) of notes with `gate: 1` and rests between them, and
  makes it the track's whole order. The track's earlier patterns stay in the
  project (the status line names the earlier order) so you can restore or
  rearrange them in the JSON pane. If the take is longer than the project, the
  project's `beats` grow to the next bar of four. The result is checked like any
  edit before it is applied.
- **Download .mid** saves the take as a type 0 Standard MIDI File at the project
  tempo (480 ticks per beat).
- **Discard** drops it.

## Requirements

Live input needs live audio: HTTPS or localhost and a browser with AudioWorklet,
the same as live playback. It works on the static site and with the native
`pipe-go-doep serve` workbench, and offline after one visit.

## How it works

- `static/live-input.js`: MIDI message parsing, the mono voice, the recorder, take
  conversion to score steps and MIDI files. No DOM; tested with `node --test`.
- `static/live-input-ui.js`: the strip, Web MIDI and key handling. It listens for
  keys in whichever window holds the monitor pane. CC events (other than
  sustain and channel mode messages) go to `onControlChange`.
- `static/midi-map.js`: the MIDI learn / CC controller (throttled preview,
  idle commit); the mapping edits and CC scaling are in `rack-model.js`.
- `transport-ui.js` / `live-client.js`: `setInput({enabled, ahead})` turns monitor
  mode and the short queue on; `setVoices({track: voice})` sends keyboard state.
  The latest voices ride on the next engine read. Reads top the queue back up to
  the buffer size (in blocks of at most 1024 frames), so a key reaches the engine
  within about a third of the buffer.
- Engine: `Stream.SetVoices` and `Stream.ReadFree` (see
  [live-engine.md](live-engine.md#live-input)).

Checks: `node --test internal/workbench/static/live-input.test.mjs` (and
`midi-map.test.mjs`, `rack-patching.test.mjs`), the engine and
bridge Go tests, and `internal/workbench/live-input.browser.mjs` against a running
workbench (a fake Web MIDI device and the computer keys play, record and write
takes, including from a popped-out monitor pane); `internal/workbench/rack-aids.browser.mjs`
covers MIDI learn and CC moves with a fake controller.
