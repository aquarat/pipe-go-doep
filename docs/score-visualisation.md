# Score visualisation

`internal/workbench/static/score-view.js` is a dependency-free ES module. Load its
scoped `score-view.css` and call the interface in `workbench-components.md`:

```js
const view = createScoreView(root, { onStateChange, onReveal, onSeek, onScrub });
view.setProject(project, savedViewState);
view.setTime(playbackSeconds);
view.refreshLayout(); // after expanding a hidden pane
view.destroy();
```

## Reading the score

- Every track has an ordered mini piano roll. Pattern headers show **occurrence
  number and name**: repeated uses of a pattern have distinct absolute positions.
- Track controls select the tracker; the arrow beside a track reveals its JSON.
  Transpose is displayed in semitones; rolls show transposed pitch, while the
  tracker shows both written and played pitch.
- Solid note length is the quantised gate duration. A faint extension shows the
  remaining step duration; brightness indicates velocity. Rest and zero-gate
  steps are dotted. Zero-velocity notes retain their scheduled gate.
- Orange `END` marks the document musical end. Later arrangement content is
  shaded but remains inspectable. A short order is never implicitly repeated.
- Ruler labels are **bar numbers using four-beat visual guides**. The format has
  no time-signature field: these guides do not change playback. Tracker positions
  use one-based bar and beat, with fractional beat values.
- Click the ruler to request a seek. Click a pattern header to select its
  occurrence and reveal `/tracks/N/order/M`. Click a note/rest step or tracker row
  to reveal its escaped `/tracks/N/patterns/name/step` JSON Pointer.
- Drag the ruler to scrub. After 3 horizontal pixels, `onScrub(seconds, {phase})`
  emits `start` at the pointer-down position, then `move` at current positions,
  and `end` at release. Times include horizontal scroll and clamp to the musical
  end. A drag does not also call `onSeek`; a plain click calls only `onSeek`.
  Escape, pointer cancellation/lost capture, window blur, host adoption, project
  replacement and destruction emit `cancel` with the pre-gesture ruler time
  (only if scrubbing started). Capture/listeners are released before end/cancel
  callbacks. The coordinator owns audio preview and resume policy.
- The ruler is a focusable ARIA slider. Arrow keys seek one beat (Shift: quarter
  beat), Home seeks zero, End seeks the musical end. Keyboard seeks call only
  `onSeek`. Playback following is suspended during a pointer gesture; gestures
  bind to the current owner window, including adopted popouts.
- Previous/next controls and the occurrence number select exact repeats without
  generating thousands of dropdown options. `Seek here` requests the selected
  occurrence's absolute start; `Source` reveals its pattern.
- Zoom controls pixels per beat; **Fit score** includes the entire ordered
  arrangement, even content after the musical end. Scroll stays inside the pane.
- **Follow** brings the playhead and selected track's current occurrence/row into
  view. Active rows include rests and gate-release portions of steps. End boundaries
  are exclusive: there is no active row in the effect tail or after the order.

## Persisted component state

`onStateChange` receives partial updates with these fields:

| Field | Meaning |
| --- | --- |
| `trackIndex` | Zero-based selected track index. |
| `occurrenceIndex` | Zero-based index in that track's order. |
| `selectedStep` | Zero-based source step selected, or −1. |
| `zoom` | Requested pixels per beat; Fit can use subpixel values. |
| `scrollBeat` | Leftmost arrangement beat, independent of pixel density. |
| `trackerScroll` | Tracker vertical scroll offset in CSS pixels. |
| `trackerLeft` | Tracker horizontal scroll offset in CSS pixels (narrow panes). |
| `arrangementScroll` | Vertical track-stack scroll offset in CSS pixels. |
| `follow` | Whether playback automatically follows the selected track. |

Restore the merged state in `setProject`; invalid indexes and numeric values are
clamped. Initial restoration does not synchronously emit state changes. The view
treats projects as read-only (edits come from the pattern editor below) and they
may be incomplete while editing. No synthetic project IDs or
audio graph changes are made by this component.

## Automation lanes

Between the view and the pattern editor, the automation lane editor shows an
`automation` module's lanes on the score's beat axis (same head column, zoom and
scroll while **Follow score** is on), with the playhead and loop range. See
[automation-editor.md](automation-editor.md).

## Pattern editor

Below the view, `static/score-editor.js` (with `score-editor.css`) edits one
pattern of one track from the keyboard, in the spirit of the Dirtywave M8's
phrase view but with decimal values and desktop shortcuts. The view stays
read-only; picking an occurrence or step in the view (or playback follow) points
the editor at that order entry's pattern and row, except while any editor control
has focus. The editor scrolls only its own grid, and only while the grid has focus,
so edits elsewhere never move the page.

```js
const editor = createScoreEditor(root, { onEdit, onPreview, onStateChange, onStatus });
editor.setProject(project, savedEditorState);   // after every project change
editor.select({ track, order, row });            // follow the score view
```

`onEdit(change, { label, coalesce })` receives a **function** from a project to a
new project (built from `static/score-edit.js`) and resolves to whether it was
applied. The function captures the pattern, cursor and selection of the keypress
that made it. The workbench queues these, applies each to the latest project, checks
the result with the synth's `validate`, then applies it like any other edit, so
the grid only ever shows the applied project and live playback follows. A refused
edit leaves the project unchanged and puts the synth's message in the status bar.

**Layout.** Toolbar: track, pattern, New (16 rest steps), Clone, Delete (only an
unused pattern), the note-entry octave and the cursor advance after each entry.
Order row: one button per order entry (`3 a1 +5` = third entry, pattern `a1`,
transposed +5); click one to select it and edit its pattern. Add inserts the
pattern being edited after the selected entry, Set makes the selected entry play
it, Remove, ◀ / ▶ reorder, Transpose sets the entry's chain transpose (−48..48;
written as a plain string when 0). The grid is an ARIA `grid` with a roving
focusable cell; rows are steps with their offset in beats, columns NOTE, BEATS,
VEL, GATE and FX. Unset velocity/gate show their defaults (1, .85) dimmed.
Effects show as editable text, e.g. `arp 0 4 7 · slide .25`.

| Keys (grid focused) | Action |
| --- | --- |
| Arrows, PageUp/PageDown, Home/End, Ctrl/⌘+Home/End | Move the cursor |
| Shift + any of those, Shift+click | Extend the selection; Escape drops it; Ctrl/⌘+A selects all |
| `A`–`'`, `W`–`P` (note column) | Enter a note with the live-input piano layout at the editor's octave; `Z` / `X` octave down / up |
| `.` or `-` (note column) | Rest |
| Digits, `.` (beats/velocity/gate) | Start typing a decimal (`.25`, `80%`); Enter commits, Escape cancels. Empty velocity/gate means default |
| Enter / F2 / double-click | Edit the cell as text (notes `C#4`, `Bb2`; effects `key value…`, separated by spaces, `,`, `;` or `·`). Enter or Tab commits, Escape cancels; clicking elsewhere in the page commits, switching to another window keeps the edit open |
| Alt+↑ / Alt+↓ | Nudge: note ±1 (Shift ±12), beats ±.25 (Shift ±1), velocity/gate ±.01 (Shift ±.1). Repeats coalesce into one undo step |
| Delete | Clear the selected cells (notes become rests, velocity/gate/fx return to defaults; beats are kept) |
| Insert or Ctrl/⌘+Enter | Insert a rest step at the cursor, as long as the cursor's step |
| Backspace | Remove the selected steps (a pattern keeps at least one) |
| Ctrl/⌘+C / X / V | Copy / cut / paste. Paste overwrites the copied columns from the cursor row down and adds steps past the end; Ctrl/⌘+Shift+V inserts rows first |
| Ctrl/⌘+D | Fill: copy the first selected row down the selection |
| Ctrl/⌘+I | Interpolate from the first to the last selected row (notes to the nearest semitone, rests stay rests) |
| Alt+R | Randomise notes, velocity or gate within the range the selection already spans |
| Ctrl/⌘+Z, Ctrl/⌘+Shift+Z, Ctrl+Y | Workbench undo / redo |

Buttons under the grid do the same. The clipboard belongs to the page (it is not
the system clipboard) and works across patterns and tracks. Clone copies the
pattern as `name_2` (then `_3`…); if the selected order entry plays that pattern
it now plays the copy, so one occurrence can diverge from the others.

While the grid has focus, live input's computer keys stay quiet: any element
inside `[data-keyboard-owner]` counts as editable for `live-input-ui.js`. With
**Play live** on and nothing held on the keys or MIDI, an entered note is
previewed for 180 ms on the edited track; live input's track is borrowed for the
preview and handed back afterwards, and a real key or MIDI note ends it at once.

Editor state (`track`, `pattern`, `order`, `row`, `col`, `octave`, `advance`) is
saved in browser storage under `editor`, like the view's state. Patterns longer
than 4096 steps show their first 4096 rows.

## Rendering and limits

The arrangement uses viewport-sized high-DPI canvases (maximum 4096 CSS pixels
wide, pixel ratio capped at 2), rather than a bitmap spanning the entire score.
The scrollable timeline is capped at approximately 180,024 CSS pixels; effective
zoom shrinks when necessary. Track stacks scroll vertically within 580 pixels.
The 300-pixel tracker recycles visible rows, retaining full source step indexes.

Expansion obeys the format's 32-track, 16,384-order and 262,144-expanded-step
bounds. Oversized incomplete input displays a limit notice. At extreme subpixel
density, each lane samples up to approximately 10,000 visible steps across the
entire viewport; zoom in or use the tracker for exact individual steps. Visible
ranges are binary-searched. All tracks remain in their original order.

Gate ends use absolute sample rounding, compensated beat accumulation and the
document musical-end cap. Rendering does not replace server validation. Invalid
pitches are shown as `—`; missing patterns remain selectable empty occurrences.
There are no runtime dependencies, project strings use text APIs, and all event
listeners, animation requests and the resize observer are cleaned by `destroy`.

Run the focused scheduling tests with:

```sh
node --test internal/workbench/static/score-view.test.mjs
```

Optional real-pointer and popout checks use the same external Playwright setup
as the rack tests: `node --test internal/workbench/static/score-view.browser.mjs`.
