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
   - **A MIDI keyboard** (see [Connecting MIDI](#connecting-midi)): notes from
     every enabled input, on all channels, play while Play live is on.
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

## Connecting MIDI

The page has one Web MIDI connection, shared by the live input strip (notes)
and the rack's MIDI mapping (CCs and MIDI learn), including in popped-out pane
and module windows.

- **When access is asked for.** Only on something you do that needs it:
  **Connect MIDI**, or turning on **MIDI learn** in the rack (or arming a
  control for it). The request is made straight from the click, so browsers
  that want a user gesture get one, and it never asks for sysex. The browser
  shows its permission prompt the first time (Chrome and Edge ask; Firefox asks
  you to allow it for the site; the prompt appears in the main window even when
  you click in a popped-out pane).
- **Reconnecting.** When the browser says MIDI permission is already granted
  (`navigator.permissions.query({name: 'midi'})`), the page reconnects on load
  without a prompt or a click. Browsers that cannot answer that query stay
  disconnected until you ask. If permission is granted or revoked later (in the
  site settings), the page follows.
- **Play live is separate.** Connecting does not turn on Play live. MIDI learn
  and mapped CCs work with it off; notes, pitch bend and the sustain pedal are
  only played while Play live is on (the first note received while it is off
  says so in the status line).
- **Devices.** The strip lists every input with a switch: untick one to ignore
  it (it is closed, so other applications can use it); the choice is remembered
  in this browser. Devices plugged in later appear and are heard at once; an
  unplugged device stays listed as *(unplugged)* until it comes back.
- **Status.** The button and the line under it say what is going on: *Connect
  MIDI* (not asked yet), *MIDI: Keystation* / *MIDI: 2 devices* / *MIDI: no
  devices* / *MIDI: all off*, *MIDI blocked* (permission denied: allow MIDI for
  the site in the browser's site settings, the icon left of the address bar,
  then press Connect MIDI again), *MIDI unavailable* (no Web MIDI, as in Safari,
  or a page that is not HTTPS/localhost). The computer keys always work.

## MIDI CC mapping

Knobs and faders on a MIDI controller can move rack controls, like the M8's
MIDI mapping view. Mappings are saved in the project (`_ui.midi_map`, see
[score-format.md](score-format.md#midi-cc-mappings)); they never change how the
project renders.

1. CCs are received from every enabled input and channel once MIDI is
   connected; pressing **MIDI learn** connects if needed. Play live need not be on.
2. In the rack, press **MIDI learn**, click a dial (or a macro's knob or name)
   — it flashes yellow — and move a control on the controller. The first CC
   received is mapped to that parameter, with a default range: a macro's knob
   range; two octaves either side of the current value for frequency/time
   controls; the control's own range otherwise (−1..1 for signal-level inputs).
   A **patched input in a version 2 document** is different: its knob is an
   offset added to the cable (absent = 0), so the CC drives that offset over
   the knob's bounds, about ±(max − min) around 0 (exactly
   [min(−span, lo), max(span, hi)], so CC 64 ≈ no offset), linearly
   even for frequency controls. Mapped dials show a `CC74`-style badge. Press **MIDI learn** again to stop.
3. Moving the control then moves the rack control exactly as a drag does: the
   dial follows and the live synth previews the value (at most once per 16 ms),
   and the value is committed to the project once the controller has been idle
   for 300 ms. CC 0 gives `min` and CC 127 `max`; frequency and time controls
   sweep geometrically when both ends are positive, others linearly; integer
   controls round and every value is clamped to the knob's bounds (the
   control's range; [min(−span, lo), max(span, hi)] with span = max − min for a
   patched v2 input, the rule Go validates). A mapping's min/max
   are knob values: a mapping learnt before the input was patched keeps its
   numbers, now as an offset, clamped to the offset range; learn it again to
   get the offset range.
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

## Recording automation

Moves of a knob or a MIDI controller made while the transport plays can be
written into an [automation lane](modules.md#automation) (a breakpoint curve
on the song clock), like a DAW's automation write.

1. **Arm a lane.** One lane is armed at a time, from any of:
   - the **Record automation** bar above the rack: choose `auto.lane → node.param`
     (every cable from a lane to a control is listed), then **● Rec**;
   - **● Rec** on a lane in the automation editor under the score;
   - **● Rec** on a row of the rack's MIDI map, when the mapped control is
     cabled from a lane;
   - **Record automation into …** in a patched dial's context menu.
   The bar, the editor, the MIDI map row and the dial menu all show the same
   armed lane; pressing any of them again disarms it. Renaming the armed lane
   keeps it armed under its new name; removing it (or its cable) disarms.
2. **Source.** The control the lane is cabled to: dragging its dial, or moving a
   CC mapped to it, records instead of setting the knob. The value written is
   the lane value that makes the input hear the control's value: the cable's
   trim (`scale`, `offset`) is undone and, in a version 2 document, so is the
   knob the cable sums with; then it is clamped to the lane's min/max. A lane
   armed from the editor that is not cabled to anything records the next MIDI
   CC moved (0..127 → min..max).
   - **A dial drag is relative.** A patched dial shows its knob part (centred
     at 0 in a version 2 document). Recording, the touch starts from the value
     the input hears at that moment (the lane at the playhead through the
     cable's scale/offset, plus the knob: what the dial's LED shows) and the
     drag moves up or down from there, so nothing jumps. While recording, the
     dial shows that heard value on the input's own scale (orange,
     `.is-recording`); released, it shows its unchanged knob part again.
   - **A mapped CC** in a version 2 document sets the knob offset (see MIDI
     CC mapping), so it records like a drag: from the value heard when the
     touch starts, moved by the CC's offset minus the knob's. The first CC
     message therefore jumps by however far the controller's position is from
     the stored knob (usually 0, so CC 64); there is no soft takeover. In a
     version 1 document (the cable replaces the knob) the CC's mapped value is
     recorded as the absolute input value, so the touch jumps to wherever the
     controller is. The dial shows the heard value while the CC moves.
3. **Play** and move the control. With the Live synth you hear your moves;
   with a rendered WAV that matches the project the moves are recorded at
   the WAV's position, but you hear the WAV. With the transport stopped, or in
   live mode (clips play, not song time), moves are not recorded: the control
   behaves as usual. Turning live mode on during a pass ends the pass.
4. **Stop.** The pass is merged into the lane as **one undo step**. A dial or
   CC still moving when the transport stops is an ordinary knob edit from then
   on: its later moves and its release set the knob as usual.

While you move the control, the live synth plays the lane held at your value
(or the latched value), so the lane's own curve never fights you. Touches
already finished in the pass are heard merged straight away (a parameter
preview, not yet a project edit). Every other live preview during the pass,
such as another knob being turned or a lane being edited, is combined with the
recording, so they never take turns; cancelling that other drag undoes only
its own preview. In Latch, a second drag of the dial continues from the
latched value. **Escape** during a recorded drag drops that touch (as if the
drag never happened); touches finished earlier in the pass stay. A raw MIDI CC
source records only when there are no unapplied JSON source edits (like any
rack edit). Opening another project mid-pass discards the pass, and the bar
says so.

Options on the bar (fixed while a pass runs):

- **Touch** (default) writes while the control moves: a dial until it is let
  go, a CC until it has been idle for 300 ms (the touch ends at its last move).
  Then the lane's own curve plays again. **Latch** keeps writing the last value
  until the transport stops.
- **Quantise**: Free, 1/16, 1/8 or 1/4 beat; of several moves in one grid
  step the last wins.
- **Curve**: Linear (ramps between points) or Step (holds each value).

How a touch is merged: the lane's points between its first and last beat are
replaced. Just before (1/960 beat) and just after, a point at the lane's old
value keeps its own curve on both sides; a smooth or exp segment cut there is
sampled as 8 linear steps so its shape is kept. An empty lane has no "old
curve": its last recorded value holds. Moves are timed at the audible song
position (the same clock as note recording) and thinned with
Ramer–Douglas–Peucker at 0.5 % of the lane range (Step: a point only when the
value changes by more than that). A loop wrap or seek closes the touch; a
dial still held or a latch starts a new one at the new position, and later
touches overwrite earlier ones. A seek forward counts too, so the beats skipped
over keep their points: the transport reports each seek (`recordClock().seeks()`),
and the next forward jump of the heard position by more than 0.15 s within
1.5 s of it is where the seek lands. Without a report, only a jump of more than
2 s splits the touch, so the audible clock catching up (worker catch-up,
output-latency changes, a slow tick) never cuts one sweep in two. Moves are previewed at
most every 16 ms. If the lane would exceed 4096 points (or the
document 16384), the touch is thinned harder until it fits, else it is refused.

## Requirements

Live input needs live audio: HTTPS or localhost and a browser with AudioWorklet,
the same as live playback. It works on the static site and with the native
`pipe-go-doep serve` workbench, and offline after one visit.

## How it works

- `static/live-input.js`: MIDI message parsing, the mono voice, the recorder, take
  conversion to score steps and MIDI files. No DOM; tested with `node --test`.
- `static/midi-access.js`: the page's one Web MIDI connection: request on
  demand, silent restore when permission is granted, hot-plug, per-device
  enable (`localStorage` key `pipe-go-doep.midi.disabled`), and the status
  texts (`describeMidi`). No DOM; tested with `node --test`.
- `static/live-input-ui.js`: the strip, the MIDI status and device list, and key
  handling. It plays MIDI notes from the shared connection while Play live is
  on, and listens for keys in whichever window holds the monitor pane.
- `static/automation-record.js`: automation recording (touch/latch state
  machine, merge, thinning, quantise, limits, the cable inverse). No DOM;
  tested with `node --test`. `static/automation-record-ui.js`: the Record
  automation bar and the one recorder the lane editor and the rack arm.
- `static/midi-map.js`: the MIDI learn / CC controller (throttled preview,
  idle commit). It takes CCs (other than sustain and channel mode messages)
  from the shared connection and asks for access when learn is armed; the
  mapping edits and CC scaling are in `rack-model.js`.
- `transport-ui.js` / `live-client.js`: `setInput({enabled, ahead})` turns monitor
  mode and the short queue on; `setVoices({track: voice})` sends keyboard state.
  The latest voices ride on the next engine read. Reads top the queue back up to
  the buffer size (in blocks of at most 1024 frames), so a key reaches the engine
  within about a third of the buffer.
- Engine: `Stream.SetVoices` and `Stream.ReadFree` (see
  [live-engine.md](live-engine.md#live-input)).

Checks: `node --test internal/workbench/static/live-input.test.mjs` (and
`midi-access.test.mjs`, `midi-map.test.mjs`, `automation-record.test.mjs`, `rack-patching.test.mjs`), the engine and
bridge Go tests, and `internal/workbench/live-input.browser.mjs` against a running
workbench (a fake Web MIDI device and the computer keys play, record and write
takes, including from a popped-out monitor pane); `internal/workbench/rack-aids.browser.mjs`
covers MIDI learn and CC moves with a fake controller;
`internal/workbench/midi-access.browser.mjs` uses a fake Web MIDI with permission
states and hot-plug to check that MIDI learn asks for access, connecting leaves
Play live off, a granted permission reconnects on load, devices hot-plug and
switch off, denial and missing Web MIDI are explained, and a popped-out pane
shares the connection; `internal/workbench/automation-record.browser.mjs` arms a
lane from the MIDI map row, records CC moves and a dial drag during playback,
checks the live synth heard the held value, the knob untouched and one undo
step per pass, and disarms from the lane editor.
