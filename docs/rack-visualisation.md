# Patch rack visualisation

`internal/workbench/static/rack-view.js` exports the native ES-module component
specified in `workbench-components.md`; load `rack-view.css` alongside it.
There are no runtime dependencies or external assets.

```js
const rack = createRackView(root, {
  onStateChange, onReveal, onEditParameter, onRevealParameter, onReconnect, onError,
  onPreviewParameter, onCancelParameter,
  onEditProject, onLearnParameter, onLearnMode, // patching aids and MIDI learn (see below)
  onRecordLane, // optional: arm automation recording ({node, lane, source, armed})
  scopeScreen, onProbe, // optional oscilloscope faceplate (see below)
  onPopOutModule, onPopInModule, // optional module windows (see below)
});
rack.setProject(project, savedRackState);
rack.setDetached(new Map([['lead', hostElement], ['$scope', scopeHost]]));
rack.setMidiLearn({nodeIndex, name}); // or null: show the control armed for MIDI learn
rack.setRecordArmed({node, lane, source: {node, param}}); // or null: the lane armed for recording
rack.showRecording([{nodeIndex, name, value}]); // a dial being recorded shows the value heard; null: its knob again
rack.showParameters([{nodeIndex, name, value}]); // move controls without callbacks (MIDI CCs)
rack.showLive([{nodeIndex, name, value}]); // LED on a patched dial: summed live value, null = off
rack.refreshLayout(); // after expanding a hidden pane, adopting it into a popup, or a module window resize
rack.destroy();
```

## Reading the rack

- Every project node has a hardware-style faceplate, identifying index, function
  icon, documented input/output jacks, and configured/default values. Icons have
  accessible labels. Native buttons support keyboard selection and JSON reveal.
- Ports/defaults and editable ranges come from `rack-model.js` exports `MODULES`
  and `parameterSpec`. Explicit zero stays zero. Unknown types/ports in
  incomplete drafts remain visible and unresolved routes are listed below.
- Dials edit project parameters; they are not live audio telemetry.
  `SET` is a supplied parameter; `DEFAULT`/`DEF` is an omitted constructor value;
  `PATCHED`/`PATCH` means a cable replaces the shown base value at render
  time. Signal/gate/reset inputs show their base values at the jacks. Hover/focus
  titles explain exact values and connection endpoints. Static parameters also
  appear, including envelope times, wavetable bits and noise register mode.
  Materialized `in/a/b/c/d/gate/trigger/reset` values remain compact jack displays,
  rather than adding redundant DC knobs. Clicking an input jack reveals that
  exact base parameter; stereo destination jacks reveal `/output/left|right`.
- Mixers have dedicated A/B/C/D gain knobs, four named input jacks and an explicit
  summed output formula. There are no animated or simulated signal meters.
- The output faceplate represents the project's actual `output.left`,
  `output.right` and `output.gain`. Its two physical cables are additional to the
  `connections` array. Omitted output gain displays zero, matching Go decoding.
- Cable colors identify the signal class (legend above the rack; Okabe-Ito
  based hues that stay distinct with common colour-vision deficiencies):
  **audio** (sky blue), **pitch / Hz** (yellow: sequence/table `freq` and
  anything into a `freq` input), **gate / trigger** (orange: into
  `gate`/`trigger`/`reset`), **modulation** (pink: envelopes, constants, LFOs,
  table ratio/level, velocity, and anything into a control input such as
  `cutoff` or `gain`), and the stereo output's **out L**/**out R**. The class
  comes from `cableSignal(fromType, fromPort, toType, toPort)` in `rack-model.js`
  and is on each cable as `data-signal`; jacks use `portSignal`.
  SVG cables join measured jack centers, with hanging curves and subtle shadows.
  A cable's click target stops about 26 px short of each plug, so the jack under
  a cable end stays clickable and draggable.
  Each valid connection is drawn, including fan-out and cross-row connections.
  Missing endpoints remain in the unresolved-route list rather than acquiring
  fabricated destinations.

## Knob + cable, automation

Under score format 2 a patched input's dial is a bipolar offset (`KNOB + CV`,
0 at the top) with an LED for the summed live value; v1 documents keep
`PATCHED`. Right-click or Shift+F10 on a dial opens **Automate this knob**,
**MIDI learn** and **Reveal JSON**; the module inspector has **Automate** too.
Automation modules show a sparkline per lane, one output jack per lane and
**Edit lanes**, which calls `onShowAutomation({node, lane})`. Details:
[automation-editor.md](automation-editor.md).

## Navigation and persistence

Track sections derive from actual downstream reachability from sequence nodes.
Unsequenced sources inherit the tracks they feed (for example shared drum noise
and a filter LFO); multi-track buses and disconnected modules use the shared
section. Node names are not used to infer ownership.

Track focus and module/type search dim unrelated modules and routes; neither
removes patch topology. Track focus jumps to the first associated module.
Selection emphasizes directly connected neighbors and cables. The inspector
  lists every incoming/outgoing route as a keyboard-accessible cable selection button.
Escape or **Clear selection** clears selection. **Reset view** clears focus,
query and selection and restores the initial zoom/scroll position.

State is emitted as partial updates through `onStateChange`:

| Key | Meaning / default |
| --- | --- |
| `zoom` | One of `0.5, 0.65, 0.8, 1, 1.2, 1.5`; default `0.8` |
| `track` | Track ID to focus; default empty |
| `query` | Module ID/type text search; default empty |
| `selected` | `node:INDEX`, `$rack-output` or (with a scope) `$rack-scope`; default empty |
| `autoRoute` | **Auto-route new modules** checkbox; default `true` |
| `scrollLeft`, `scrollTop` | Internal horizontal scroll position in CSS pixels; legacy `scrollTop` is ignored |

The caller persists these under the project UUID. The component never mutates
the supplied project or state. Faceplates reveal `/nodes/INDEX`; the output
faceplate reveals `/output`. Selecting a cable exposes its exact JSON reveal
button (`/connections/INDEX` or `/output/left|right`).

## Compact faceplates

Faceplates have Eurorack-style widths: 1 HP is 15 CSS px and `arrangeModule()`
(exported for tests) picks the narrowest grid of 44 px cells that fits a
module's dials and jacks in about three rows (sequencer display counts as one).
A VCA or lowpass is 7 HP (105 px), an oscillator with duty or an ADSR 10 HP,
a mixer 13 HP. Each card carries `data-hp` and `width = hp × 15px`; cards never
stretch. Dials are balanced over rows (four dials in three columns become 2 + 2).
Jacks sit in a grid with the port name and base value above the ring, so
hanging cables do not cover their own label. Outputs share a dark inset plate,
bottom-aligned with the last input row. Faceplates in a line share its height.

Module rows and track sections are flex-wrapped: a section takes the width of
its modules, and sections sit side by side when the pane is wide enough
(otherwise each takes a line and its modules wrap). The real examples are about
2.1-2.3 times shorter than the old fixed 210 × 350 px cells at the same width.
All module rows contribute to the rack's full height; the page/window scrolls
vertically. Only a pane narrower than the widest zoomed faceplate plus rails
scrolls horizontally.

SVG layout (cables join the measured centres of jack rings, whatever the
faceplate layout) is recalculated on resize, zoom and `refreshLayout()`. Hidden initial
renders are supported. Adoption refresh rebinds the resize observer, resize
listener and animation frames to `root.ownerDocument.defaultView`. Gestures and
drop hit-testing resolve the current window/document. `destroy()` cancels active
gestures, disconnects observers, removes listeners and cancels pending frames.

## Cable labels

Every drawn cable (patch, stereo output and probe) carries a label on an SVG
`textPath` following its curve, for example
`out lead [Pulse oscillator] → in lead_filter [Low-pass]`,
`out mix [Four-channel mixer] → L [Stereo output]` or
`out lead [Pulse oscillator] → Y1 [Oscilloscope]`: port, node id and the module
title from `MODULES` (text before ` · `) at each end. Right-to-left cables use a
reversed label path, so text is never upside down. Labels are measured and fit
to the cable length minus 13 px at each end: the full caption, else the short
form (`out lead → in lead_filter`), else hidden (`data-fit` is `full`, `short`
or `hidden`). The along-path offset is staggered between cables to reduce
overlaps. Labels have a dark halo (`paint-order: stroke`), never take pointer
events, dim with their cable and reach full opacity on a selected or hovered
cable.

## Oscilloscope faceplate and probe cables

Passing `scopeScreen` (an element, normally the scope view's host) adds a 24 HP
**Oscilloscope** faceplate (`data-node-key="$rack-scope"`,
`.rack-family-scope`) first in the first rack section. The same element is
moved into `.rack-scope-screen` on every render, so its canvas and history
survive rebuilds and pane adoption. The slot is unstyled apart from full width
(about 344 px) and `--scope-screen-max-height: 190px` for the scope view's
screen. The faceplate's height sets the height of the first line of faceplates. Without `scopeScreen` there is no faceplate and no probe
cables, even when the project has `_ui.scope`.

Inputs X and Y1-Y4 (`.rack-scope-jack[data-channel="x|y1|…"]`) use the channel
colours X white, Y1 yellow, Y2 cyan, Y3 magenta, Y4 green. X is annotated
`XY mode` while `_ui.scope.mode` is `yt`. Each jack shows what it probes.

Probe cables come from `project._ui.scope.inputs` (see `docs/scope-contract.md`):
dashed, in the channel colour, from the probed module jack (input or output
side) or the stereo output faceplate's L/R jack to the scope jack. Probed module
jacks get a ring in the channel colour. References to missing nodes or ports
are not drawn: the scope jack reads `unresolved`, and the inspector lists them
under **Incomplete routing** with an **Unplug** button. The summary counts
probes and unresolved probes. Selecting the scope faceplate lists all five
channels.

Gestures (pointer):

- Drag from a scope jack onto any highlighted module or output jack (yellow
  dashed outlines; a ghost cable follows the pointer). An already patched jack
  moves its existing cable.
- Click a patched scope jack (or a probe cable) to select the probe; drag its
  module plug to another jack.
- Drop on empty space, press **Unplug Y1** in the inspector, or press
  Delete/Backspace with the probe cable selected (not while typing) to unplug.
- Escape cancels. Dropping back on the same jack does nothing.

Commits go through `onProbe({channel, ref})` where `ref` is
`{node, port, direction: 'input'|'output'}`, `{bus: 'left'|'right'}` or `null`
to unplug. The callback returns a boolean or promise (rejections reach
`onError`). The component never mutates `project`; the coordinator updates
`_ui.scope` and calls `setProject`. Probe cables are never `onReconnect` changes.

## Patching aids

Reason-inspired helpers. Every edit is built by a pure `rack-model.js` function
and committed through `onEditProject({project, message})`; the coordinator
validates it with the engine, shows `message` in the status line, and the
component never mutates the project.

- **Cable trim.** Select a patch cable: the inspector shows
  `input = source × scale + offset` with **Scale** and **Offset** fields,
  **Apply trim**, **Reset** (back to 1 and 0, which are then omitted from the
  JSON) and **Remove cable**. Trimmed cables carry `data-trimmed="true"` and a
  midpoint marker (`.rack-cable-trim`, e.g. `×2 −10`); their labels and route
  lists append the trim. The cable stays selected after an edit.
- **Add module.** The toolbar's **Module** select (every catalogue type except
  `sequence`, which needs a track) and **Add module** add `TYPE_N` with all
  defaults materialized. With **Auto-route new modules** on (the default,
  persisted as `autoRoute`), `proposeAutoRoutes` adds default cables and the
  status line lists each one; the new module is selected so its cables stand
  out. Rules, in order, never replacing a cable (an occupied input is skipped):
  the focused track's sequence (else the first sequence) feeds a pitched
  `freq` input (oscillators except noise, and `table`), `gate`, and `trigger`
  (not an LFO's); an `in` input takes the last oscillator whose `out` feeds
  nothing; an audio module's `out` goes to the first free mixer input `a..d`.
  Routes that would form a cycle are dropped. Control modules (envelopes,
  constants, LFOs, tables) get no output cable.
- **Module actions.** With a module selected, the inspector offers **Add
  cable** (one of its outputs to any free input) and **Remove module** (its
  cables too; refused while it feeds the stereo output; scope probes and MIDI
  mappings to it are left dangling).
- **Macros** (a lightweight Combinator). The strip under the legend lists every
  `constant` node that feeds at least one cable as a big knob
  (`.rack-macro .rack-macro-knob`, a range input) with its value and targets.
  The knob range is 0..1, or the power-of-ten span containing the value
  (`macroRange`). Dragging previews through `onPreviewParameter` (once per
  frame) and releasing commits through `onEditParameter`, exactly like a dial.
  **New macro** on a chosen free input adds `macro_N` patched into it with a
  cable trim that maps the knob onto a useful range of that input (about 0..2×
  the value for frequency/time controls, the control's range otherwise,
  clamped to start at its minimum) and a knob value that keeps the current
  sound. **Patch macro** patches an existing macro into another free input with
  a trim that keeps that input's current value; one knob then drives several
  inputs, each scaled by its own cable trim.
- **MIDI learn and map.** **MIDI learn** toggles learn mode (`is-learning` on
  the root); clicking a dial, a macro knob or a macro name then calls
  `onLearnParameter({nodeIndex, name, node})` instead of revealing JSON (dial
  drags still edit). The armed control (`.is-learn-armed`, from
  `setMidiLearn({node, name})`, keyed by node id) flashes and the toolbar hint
  names it. The armed target is dropped when another project opens or its node
  is removed (the coordinator's mapper is keyed by project and node id too), so
  a CC never lands on whatever node shifted into its index. Dials and macros with a
  mapping show `CC74`. The **MIDI map (n)** list edits each mapping's channel,
  min and max and removes it. Macro knobs, MIDI map fields and the trim form
  carry `data-focus-key`, so keyboard focus returns to the same control after
  the rebuild that follows a committed edit. Turning learn mode on calls the
  optional `onLearnMode(on)` from the click, so the coordinator can ask for MIDI
  access there. See [live-input.md](live-input.md#midi-cc-mapping).
- **Automation recording toggles** (with `onRecordLane`). A MIDI map row whose
  control is cabled from an automation lane has **● Rec** (`.rack-midi-rec`,
  `aria-pressed`), and a dial fed by a lane has **Record automation into …** /
  **Stop recording automation** in its context menu. Both call
  `onRecordLane({node, lane, source: {node, param}, armed})`; the shown state
  comes from `setRecordArmed`. See
  [live-input.md](live-input.md#recording-automation).

## Module windows (pop-out)

Integration contract: `docs/module-windows-contract.md`. The rack never opens
windows itself; the coordinator does (normally with `module-windows.js`).

- Every node faceplate whose id is unique (the first node with that id) and the
  oscilloscope faceplate carry a small **⧉** tab on their top edge
  (`.rack-module-pop`, labelled "Pop *id* out into its own window"). Its click
  handler calls `onPopOutModule(id)` synchronously, so the coordinator can open a
  window inside the user gesture. `id` is the node id, or `$scope` for the
  oscilloscope. The stereo output faceplate cannot be popped out.
- `setDetached(map)` takes a `Map<id, HTMLElement>` of open windows' host
  elements and re-renders (cancelling any gesture). Unknown ids, non-elements and
  hosts whose window has gone are ignored; before the first `setProject` the map
  is only stored. A host no longer in the map (and rendered into before) is
  emptied; `destroy()` empties every host.
- For each detached module the rack renders a **stub** in the module's place
  (`.rack-module.rack-module-stub[data-detached="true"]`, same `data-node-key`):
  the module head (number/type, id, title; click selects and reveals as usual),
  an **In window** badge, **Focus** (calls `onPopOutModule(id)` again; the
  coordinator focuses the existing window) and **Pop in** (calls
  `onPopInModule(id)`), and the module's jacks in a compact grid (values hidden).
  Stubs are at least 7 HP; the oscilloscope stub is 12 HP with its five scope
  jacks. All rack cables, probe cables, labels, selection, track/search
  dimming, cable reconnection and probe patching use the stub jacks exactly as
  they used the faceplate jacks.
- The full faceplate is rendered into the host element, created in the host's
  own document: `.rack-view.rack-module-window[data-node-key]` containing
  `.rack-module.is-window`. Dials (drag preview/commit, keys, click reveal),
  readouts, jack reveal and head selection work there: gestures use the event
  target's own window for pointer capture, listeners and preview frames.
  Window jacks select/reveal only; cables cannot be dragged across windows and
  no cables are drawn in module windows. The window faceplate shows selection
  but is never dimmed (its stub is). Escape in the window clears selection.
- A popped faceplate fills its window: for each candidate column count (2 up to
  the number of dials or jacks, at most 8) the dial grid and jack groups reflow
  (`data-window-cols`), and the arrangement that scales up most is chosen; the
  faceplate is then scaled (`data-window-scale`, 0.6-3) and centred. The host
  should fill the window (e.g. `.module-window-host`, 100% height).
- The oscilloscope window moves the `scopeScreen` element into
  `.rack-scope-screen.scope-fill`; with `scope-view.css` the screen fills the
  window's width and all spare height, above the scope controls and jacks.
- Fitting is re-run, in the host window's animation frame, on `refreshLayout()`
  (call it from the module window's `onLayout`, i.e. after resize and style
  load) and on the host window's own `resize` event. The scope view re-measures
  itself through its own `ResizeObserver`.

## Editing parameters and cables

- Drag a dial vertically to preview locally. Up increases; down decreases. Shift
  makes movement ten times finer. Arrow keys commit useful increments (Shift fine
  for non-integer values). Frequency/time use proportional steps; integer knobs
  and noise mode are quantized and every edit is clamped to the model bounds.
- Release commits once through `onEditParameter({nodeIndex,name,value})`; output
  gain uses `nodeIndex: null`. The callback returns a boolean or promise. Rejected
  edits restore the previous displayed value; successful coordinator edits may
  immediately call `setProject`. No project objects are changed during preview.
- `onPreviewParameter({nodeIndex,name,value})` receives the latest pointer-drag
  value at most once per animation frame in the current owner window. This is
  an audio-only preview hook: do not persist source or rebuild the rack from it.
  Release drops any queued preview before the single final commit. Clicks and
  keyboard edits do not emit preview callbacks.
- `onCancelParameter({nodeIndex,name,value})` receives the original value after
  cancellation or a rejected/throwing commit, so the coordinator can restore
  previewed audio. A drag returning to its original value also restores without
  committing. All queued preview callbacks are invalidated before cancel/commit,
  and capture is released before cancellation callbacks. Promise rejections from
  preview/cancel hooks are reported through `onError`.
- A click without dragging (or Enter/Space) calls only
  `onRevealParameter({nodeIndex,name,value})`. The coordinator materializes an
  omitted default and reveals its exact parameter JSON field, never a generic
  node selection. Patched inputs still edit the base value, explicitly labelled.
- Click a cable curve, select a connected jack, or use the inspector's **Select
  cable** list. The selected cable has draggable plugs and is raised above other
  wires. Select the particular cable first to disambiguate source fan-out; a jack
  with only one cable can be dragged directly. Source plugs drop on output jacks;
  destinations drop on unoccupied input jacks. Compatible targets have a dashed
  green outline; the hovered target has a bright solid outline.
- Release invokes `onReconnect({connectionIndex,end,ref})`, where `end` is `from`
  or `to`. Stereo routes expose only their source plug and instead use
  `{outputChannel:'left'|'right',end:'from',ref}`. The coordinator validates cycles
  and commits; highlighting checks port direction and occupancy, not graph cycles.
  The original wire is restored before the callback; accepted edits redraw from
  the coordinator's project. Invalid/rejected drops never alter another cable.
- Escape, pointer cancellation, lost capture, window blur, project replacement
  and destruction cancel a gesture. Capture and gesture listeners are released
  before callbacks that can rebuild the DOM. Invalid drops and thrown callback
  errors are reported through `onError`. Rewiring requires a pointer; cable
  selection/reveal and dial edits also support the keyboard. There is no automatic
  edge-scroll while dragging across a long rack.

Useful integration selectors: `.rack-view`, `.rack-toolbar`, `.rack-viewport`,
`.rack-module[data-node-key="node:0"]`, `[data-module-type="mixer"]`,
`.rack-jack[data-direction="input"][data-port="gain"]`, `.rack-cable`,
`.rack-cable.is-probe[data-channel="y1"]`, `.rack-cable-label`, `.rack-scope-screen`,
`.rack-scope-jack[data-channel="x"]`, `.rack-family-output`, `.rack-module-pop`,
`.rack-module-stub`, `.rack-stub-focus`, `.rack-stub-popin`, `.rack-cable[data-signal]`,
`.rack-cable[data-trimmed]`, `.rack-trim`, `.rack-add-module`, `.rack-auto-route input`,
`.rack-learn`, `.rack-macro`, `.rack-macro-knob`, `.rack-midi-map`, `.rack-midi-row` and (in module
windows) `.rack-module-window .rack-module.is-window`. Controls have labels **Focus track**, **Find rack module**,
and **Rack zoom**. Project text uses DOM text APIs, never HTML interpolation.

## Verification

Run the focused browser checks using an existing Playwright installation:

```sh
PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
CHROMIUM_PATH=/absolute/path/to/chrome \
node --test internal/workbench/static/rack-view.browser.mjs
```

The `.browser.mjs` name intentionally excludes these optional checks from the
dependency-free `*.test.mjs` suite. `PLAYWRIGHT_MODULE` is dynamically imported
and can point at an installation outside this repository. Both variables are
optional when Playwright and its default browser are already
available. On Linux, use a short `TMPDIR` path (or a short symlink to a longer
temporary directory) if Chromium hits its Unix socket path-length limit.
`RACK_SCREENSHOT_DIR` optionally writes fixture screenshots.

Checks cover the real 49-/75-node examples, every cable and stereo output route,
jack/cable geometry, mixer defaults, immutable input, keyboard reveal, track
focus including shared noise, zoom persistence, hidden-pane expansion, mobile
overflow, cleanup, explicit zero, malformed drafts and HTML-like node names.
Interaction checks cover throttled previews, cancelled-preview restoration and
pending-frame invalidation, exact field reveal, rejected edits,
Shift sensitivity, integer/output controls, capture release before synchronous
rebuild, fan-out endpoint selection, occupied/escaped drops, stereo rewiring,
HP widths/full height and actual DOM adoption with popup dial/cable gestures.
Further checks cover compact widths and heights against the old fixed cells,
cable endpoints inside jack rings at 50/80/150% zoom, cable labels (present on
every cable, upright, fitted, staggered, pointer-transparent, selection and dim
opacity), the scope faceplate (first, wider, the same screen element after
rebuilds, XY annotation, dashed probe cables and exact endpoints, unresolved
probes) and real pointer drags for probe patch, bus probe, repatch, unplug by
empty drop/button/Delete and Escape. Module window checks open real same-origin
popups (copying the opener's stylesheets) and cover pop-out tabs, stubs (badge,
jacks, no dials), cable and probe endpoints at stub jacks, dial drag/keys/reveal
inside the popup committing through the rack callbacks with focus kept after a
rebuild, selection/dimming, Focus and Pop in, ignored unknown ids, column
reflow and scale-to-fit on window resize and `refreshLayout()`, and the
oscilloscope screen moving to its window and growing with it.
They load an isolated browser document and do not restart or modify the preview.

`internal/workbench/rack-aids.browser.mjs` runs against a served workbench
(`WORKBENCH_URL`) with a fake Web MIDI controller: signal classes and legend,
trim apply/reset (with engine validation), auto-routing on and off, a macro that
keeps the sound and is turned by keyboard, MIDI learn on a macro and on a dial,
CC moves previewing then committing, map range edits and removal, cable and
module removal. Pure logic is in `rack-patching.test.mjs` and `midi-map.test.mjs`.
