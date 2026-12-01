# 2026-12-01T13:00Z — Keyboard pattern editor and undo/redo

Status: accepted. Builds on the score view of
[2026-11-21T19:10:00Z](2026-11-21T191000Z-visual-workbench.md) and the step
effects and chains of [2026-12-01T11:50Z](2026-12-01T1150Z-step-effects-chains-grooves.md).

## Context

The score pane only displayed the score; every note edit went through the JSON
tree or source, and nothing in the workbench could be undone. The owner asked for
M8-style tracker editing (cursor over note/volume/fx, edit/clear, select,
copy/cut/paste, clone, interpolate, fill, randomise) with decimal values, normal
desktop shortcuts and an app-wide undo history, which the M8 lacks.

## Decision

- **A separate editor component under the view.** `score-editor.js` (DOM) and
  `score-edit.js` (pure edit operations, note/number/effect text parsing). The
  view stays read-only and only steers the editor to the picked occurrence, which
  keeps the two simple and their merges with other score-view work small.
- **Edits are functions of the project.** The editor hands `project => project`
  to the workbench, which queues them, applies each to the *latest* project,
  validates with the synth and applies through `syncProject`. Fast typing never
  works on a stale copy, a rack change made meanwhile is kept (the edit is redone
  on top of it), and the grid only shows applied state; no optimistic copy to
  reconcile. Validation per keystroke is fast enough with the WASM synth.
- **Editable effect text, not abbreviations.** Effects show as
  `arp 0 4 7 · slide .25` with full key names so the same text parses back;
  `fxSummary` in `score-model.js` stays the compact display for the view.
- **Paste keeps columns.** A copied block writes back to the columns it came
  from, so copying velocities never overwrites notes; paste extends the pattern
  when needed. Cut and Delete clear (rests/defaults) rather than removing rows;
  Backspace removes rows. Beats are never cleared, because a step needs a length.
- **Undo history of whole-project snapshots, recorded in `syncProject`.** Every
  edit path already ends there, so tree, rack, cables, probes, tempo, source,
  takes, the editor and future paths are covered without per-path inverse
  operations. Snapshots are JSON strings (immune to later in-place edits), bounded
  to 200 entries and 16 M characters. Paths may label the step and give a
  coalesce key: repeated presses on one control within 1.2 s are one step. Tree
  expansion is excluded (navigation, kept across undo). Opening a project resets
  history; it is not persisted. Undo applies an already-accepted state without
  another synth round trip.
- **Keys.** Ctrl/⌘+Z / Shift+Z / Ctrl+Y on the workbench windows (including
  popped-out panes), skipped inside text fields so their native undo works. The
  grid marks itself `data-keyboard-owner`; live input treats that as a text field,
  so typing notes into the grid does not also play them. With Play live on, the
  editor previews an entered note through live input on the edited track.

## Consequences

- Snapshot history costs memory proportional to project size × steps (bounded).
- Undoing restores the whole project, including edits made in other panes after
  the one the user has in mind; the tooltip names the step to make this visible.
- The editor clipboard is page-local, not the system clipboard.
