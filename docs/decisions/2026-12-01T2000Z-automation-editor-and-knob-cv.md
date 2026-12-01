# 2026-12-01T20:00Z — Automation lane editor, knob + cable dials, Automate this knob

Status: accepted. Browser side of the automation device and of score format 2
(knob + cable summing). Builds on the rack patching aids of
[2026-12-01T11:55Z](2026-12-01T1155Z-rack-patching-aids-and-midi-map.md) and the
pattern editor and undo of [2026-12-01T13:00Z](2026-12-01T1300Z-pattern-editor-and-undo.md).

## Context

The owner wants almost everything a studio hand would turn to be automatable,
Eurorack style: an automation device whose outputs are cabled to control
inputs, every knob kept on the panel with a jack beside it, and knob and cable
summing. The engine side (the `automation` node, v2 summing) is built by other
agents; the rack had no notion of a knob as an offset and nothing edited lanes.

## Decision

- **Lanes live under the score, on its beat axis.** A panel between the piano
  rolls and the pattern editor, with the score's 144 px head column and, by
  default, its zoom and scroll, so automation lines up with the notes it goes
  with; the playhead and the transport loop range are drawn on every lane. A
  separate module window would have had its own time axis.
- **Edits are project functions on the pattern editor's queue.** Point and lane
  operations are pure (`automation-model.js`), wrapped as `project → project`,
  validated by the synth and applied through `syncProject`: one path for undo,
  saving and live playback, no optimistic copy to reconcile. A drag previews
  through the live engine's parameter preview and commits once (one undo
  step); keyboard nudges coalesce like knob arrow presses.
- **Points never pass their neighbours.** Dragging stops a selection 1/1024
  beat short of the next unselected point instead of reordering, which keeps
  the strictly increasing beats the format requires and makes a drag
  predictable. Snapping moves the grabbed point onto the grid; the others keep
  their offsets.
- **A patched knob is a centred offset.** Under v2 the dial of a patched input
  shows and edits the knob part, bipolar over [min(−span, lo), max(span, hi)]
  (Go's rule) with 0 straight up;
  an LED on the ring shows the summed value. v1 documents keep the old
  "cable replaces knob" display, so the UI is correct before and after
  migration.
- **Nothing hidden is added on top of a cable.** A patched v2 input without a
  param is 0: the workbench no longer materialises its default, patching into a
  knob still at the default deletes it, macros remove the knob part their trim
  already carries, and Automate this knob clears the knob so the lane is the
  absolute value.
- **LEDs without new engine API.** Automation lanes and constants are computed
  in the browser from the song position (exact, and they move while scrubbing
  with the transport stopped). Other sources use the existing input probes on
  scope channels the oscilloscope leaves free, for dials on screen only,
  painted at about 30 Hz. No engine change and no cost when nothing patched is
  visible.
- **Automate this knob picks the nearest module.** One already feeding that
  module, else the first with room, else a new `automation`; lane range from
  the control, first point at the current value at beat 0. Static switches say
  why they cannot be automated.

## Consequences

- Probe-read LEDs are limited by the five probe channels shared with the
  oscilloscope, and only light while the live synth plays.
- A knob is rebased whenever its input is patched or unpatched (`rebaseKnobs`):
  a default is cleared on patching, and an offset outside the control's range
  is dropped on unpatching, because Go accepts it only while patched. Every
  rack, lane and module removal path applies it, so unpatching never leaves a
  document Go refuses.
- Recording into lanes is not part of the editor: a lane's **● Rec** toggle
  calls out to the shared recorder (`onArmLane`).
- Lanes of only one automation module are shown at a time.
