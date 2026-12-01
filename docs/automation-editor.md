# Automation editor, knob + cable dials and "Automate this knob"

The browser side of the automation device ([modules.md](modules.md#automation))
and of score format 2's knob + cable summing. Pure logic is in
`static/automation-model.js` and `static/cv-model.js` (node tests beside them);
the editor is `static/automation-editor.js` (+ `.css`); the rack parts are in
`static/rack-view.js`. See the decision record
[2026-12-01T2000Z](decisions/2026-12-01T2000Z-automation-editor-and-knob-cv.md).

## Knob + cable on the rack

Every continuous control input (oscillator `freq`/`duty`, filter `cutoff`, VCA
and mixer gains, LFO `rate`/`depth`/`offset`, delay, drive, bitcrush, pan, and
whatever the catalogue turns into an input) has a dial and a jack. Signal and
gate inputs (`in`, `a`–`d`, `gate`, `trigger`, `reset`) stay jack-only, as on
hardware; their knob value is shown at the jack and edited in the JSON.

| Document | Unpatched dial | Patched dial |
| --- | --- | --- |
| version 1 | the value (`SET`/`DEFAULT`) | `PATCHED`: the cable replaces it |
| version 2 | the value | `KNOB + CV`: a **bipolar offset** added to the cable, centred (straight up, with a tick) at 0 |

- A v2 patched knob ranges over [min(−span, lo), max(span, hi)] with span =
  hi − lo, the same rule as Go (`knobBounds` in `rack-model.js`, re-exported by
  `cv-model.js`), so any value valid unpatched stays valid when patched. Log-hinted
  controls (frequencies, times) use a signed log spacing so small offsets stay
  reachable; arrow keys step proportionally away from 0. The module sees
  `knob + source × scale + offset`, clamped to the control's range.
- An absent knob on a patched v2 input is 0, so `materializeDefaults` does not
  fill it in.
- **The knob rule on patch changes** (`rebaseKnobs`, applied by every edit that
  patches or unpatches an input: adding, moving and removing cables,
  auto-routing, macros, removing modules, Automate this knob, removing lanes):
  - newly patched: a knob still at the port default is cleared (0), so a new
    cable never adds the old default on top of its signal; a knob the user
    moved stays and is summed (Eurorack style). Macros clear the knob anyway,
    because their cable trim reproduces the whole value; Automate this knob
    clears it so the lane is the absolute value;
  - newly unpatched: a knob inside the control's range stays and becomes the
    value; one outside it (a negative offset, say) is dropped, so the input
    returns to its default. Otherwise Go would refuse the unpatched document.
- `editParameter` accepts the patched range on patched v2 inputs.
- **LED.** A patched dial carries a small green LED on its ring
  (`.rack-dial-live`, angle `--live-angle`, value in `data-live`) at the
  summed value the module sees, on the unipolar scale of the control. It is
  fed only for dials on screen: the rack reports them through
  `onLiveTargets([{nodeIndex, node, port}])` after layout, rack/page scroll and
  window changes (popped-out faceplates always count), and the workbench
  paints them with `rack.showLive([{nodeIndex, name, value | null}])` at most
  about 30 times a second.
  - Sources the browser can compute exactly (automation lanes and constants)
    are evaluated at the audible song position, playing or not, so scrubbing
    moves them too.
  - Other sources (LFOs, envelopes, sequences, audio) are read from engine
    **input probes** (the value the module actually used) on the scope
    channels the oscilloscope is not using, at most five minus the scope's
    probes, first visible first; the oscilloscope never shows those channels.
    They light only while the live synth plays; otherwise the LED is off.
  - The LEDs animate only while the transport plays; otherwise they repaint
    once per change (project, visible dials, seek or scrub, play state).

## Automate this knob

Right-click a dial, or focus it and press Shift+F10 / the context-menu key, for
**Automate this knob**, **MIDI learn** and **Reveal JSON**. The selected
module's inspector has the same action (a knob picker and **Automate**).

`automateKnob(project, nodeIndex, name)`:

1. Refuses static settings (switches such as `shape` or `short`: "a static
   setting… has no input jack"), unknown controls, and inputs that already
   have a cable (one cable per input). A knob already driven by a lane offers
   **Edit automation (auto.lane)** instead.
2. Picks the automation module already feeding that module, else the first
   with fewer than 8 lanes, else adds one called `automation` (then
   `automation_2`…).
3. Adds lane `<node>_<control>` (made unique) with the control's range
   (unbounded ±1e6 controls get a power-of-ten span around the value) and one
   point at beat 0 holding the knob's current value, cables it to the input,
   and deletes the knob param, so the lane is the absolute value.
4. Commits through `onEditProject` (engine validation, one undo step), then
   `onShowAutomation({node, lane})` opens the score pane at that lane.

## Lane editor

Under the score view (between the piano rolls and the pattern editor), in a
collapsible **Automation** panel.

```js
const editor = createAutomationEditor(root, { onEdit, onPreview, onCancelPreview, onStateChange, onStatus, onArmLane });
editor.setProject(project, savedState);  // after every project change
editor.setAxis({ zoom, scrollBeat });     // the score view's axis
editor.setLoop({ enabled, start, end });  // transport loop, beats
editor.setTime(seconds);                  // playhead
editor.select({ node, lane });            // show a module, focus a lane
editor.setArmed(['auto.cutoff']);         // lanes armed for recording
editor.refreshLayout(); editor.destroy();
```

- **Axis.** One module's lanes are rows; the 144 px head column matches the
  score's track column, and with **Follow score** (default) the lanes use the
  score's zoom and scroll, so beats line up with the piano rolls. Moving the
  editor's own zoom or scrollbar turns Follow off. Bar lines every four beats,
  beat lines when 6 px apart, the song end shaded, the transport loop range
  dashed, and the playhead.
- **Lane head.** Name (renaming moves its cables, output routes and scope
  probes), min/max (points outside are clamped), ✕ remove (and its cables and
  scope probes; refused while it feeds the stereo output, and disabled on a
  module's only lane, since a module needs 1–8 lanes: use **Remove module**), its targets or a **Patch to…**
  picker of free inputs, and, when the workbench provides a recorder,
  **● Rec** to arm the lane (`onArmLane({node, lane, armed})`; the workbench
  passes it to the one recorder and calls `setArmed` with the armed lane, so
  the toggle shows the recorder's state wherever it was armed; see
  [live-input.md](live-input.md#recording-automation)).
- **Pointer.** Click empty space to add a point (snapped to the grid; Shift
  for free). Drag a point (Shift: off the grid) to move the selection; points
  stop just short of unselected neighbours and never go below beat 0. Shift or
  Ctrl/⌘-click toggles points. Drag on empty space to box-select (Shift adds).
- **Keyboard** (a lane focused): ←/→ move the cursor point (Shift extends),
  Home/End; ↑/↓ change the selected values by 1 % of the range (Shift
  0.1 %, PageUp/PageDown 10 %); Alt+←/→ move the selection by the snap (Shift
  by 1/64 beat); Insert or Enter adds a point at the playhead with the lane's
  current value there; Delete/Backspace removes; C cycles the curve of the
  selected points' following segments (linear → step → smooth → exp);
  Ctrl/⌘+A selects all, +C/+X copy/cut, +V pastes at the playhead; +/− zoom;
  Escape clears the selection. Ctrl/⌘+Z/Y reach the workbench undo. The footer
  shows the cursor point's exact beat and value as editable fields.
- **Toolbar.** Module picker, New module, Add lane, Snap (off, 1/32 … bar),
  Curve for the selection, Delete, Copy, Paste, Zoom, Follow score.
- **Clipboard.** Page-local. Pasting into a lane with another range maps each
  value by its position in the source range; a paste replaces points already in
  the pasted span.

### Edits, undo and playback

Every edit is a function of the project (`automation-model.js` builds them;
`editLanePoints` clamps to the lane range and checks the rules Go enforces)
handed to `onEdit(change, {label, coalesce})`. The workbench queues it on the
pattern editor's queue, applies it to the latest project, validates with the
synth and applies it through `syncProject`, so undo/redo, saving and live
playback follow (a points-only edit is a parameter update for the live engine).

- A drag previews locally and through `onPreview(change)` (the live engine's
  parameter preview, once per frame), then commits **once** on release: one
  undo step per drag. Escape or a lost pointer cancels and restores the audio
  (`onCancelPreview`).
- Repeated keyboard nudges of the same points carry one coalesce key, so
  presses within 1.2 s are one undo step (as for rack knobs); nudging other
  points starts a new step.
- Edits name points by the beats they had when the user acted, not by index,
  so an undo or another queued edit cannot redirect them; if the points are
  gone the edit is refused with a message. Edits typed faster than they
  validate queue up: the editor keeps the points its queued edits will produce
  and resolves the next keypress against those (and draws them), so a burst of
  nudges all applies, as one undo step. A project change that arrives during
  a drag (Ctrl+Z mid-drag) is drawn after the release, and the drag still moves
  the point that was grabbed.
- Score-queue edits keep their own `_ui` changes (a lane rename moves its scope
  probes); only tree navigation made meanwhile is carried over.
- Lane plots carry `data-keyboard-owner`, and live input ignores keydowns
  another control has handled, so editing keys never play notes.
- Point beats are kept within Go's 0..1e6.
- Editor view state (`node`, `zoom`, `scrollBeat`, `follow`, `snap`, `open`) is
  browser state under `automation`, like the score view's.

## Tests

- `automation-model.test.mjs`: lane values for every curve and the hold/min
  rules, drawing samples, point insert/delete/curve/move (neighbour limits,
  snap anchor), box select, copy/paste across ranges, lane validation, lane
  add/rename/range/remove, Automate this knob, and rack-model routing to lane
  outputs with v2 default settling.
- `cv-model.test.mjs`: knob bounds/angles/steps (bipolar centre, signed log),
  summed value, knob value, local source values (v1 replace vs v2 sum), meter
  planning and buffer, v1 → v2 migration, and rack edits under v2.
- `internal/workbench/automation.browser.mjs` (served build, real WASM engine):
  a static setting explains why it cannot be automated; Automate via
  Shift+F10; the lane, cable and cleared knob; the automation faceplate and the
  LED value; click-to-add with snap; a drag as one undo step; coalesced
  nudges, curve cycling, copy/paste, box select and delete; undo back through
  each labelled step; rename and range edits; Edit automation in the dial menu.
- The isolated rack checks load `rack-view.js` with its imports inlined by
  `static/inline-modules.mjs`.

## Limits

- LEDs for engine-probed sources need free scope channels (at most five) and
  the live synth; in live cue mode lane LEDs follow the song position as the
  transport reports it.
- The browser does not migrate v1 documents to v2 by itself yet
  (`migrateToV2` exists and matches the Go rule); until the v2 engine is
  merged, documents stay v1 and dials keep the v1 (replace) meaning.
