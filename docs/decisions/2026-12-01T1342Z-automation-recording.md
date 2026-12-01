# 2026-12-01T13:42:00Z — Recording automation from control moves

Status: accepted. Builds on the automation node of
[2026-12-01T13:22:00Z](2026-12-01T1322Z-automation-lanes-node.md), the lane
editor of [2026-12-01T20:00:00Z](2026-12-01T2000Z-automation-editor-and-knob-cv.md)
and the shared MIDI connection of
[2026-12-01T13:17:00Z](2026-12-01T1317Z-shared-midi-connection.md).

## Context

Automation lanes could be drawn point by point, but the owner wants to
"keyframe almost everything physically manipulated in a studio", which in
practice means turning a knob while the song plays and having the move kept.
Knob moves reach the workbench two ways: rack dial drags
(`onPreviewParameter` / `onEditParameter`) and MIDI-mapped CCs (the MIDI
mapper's throttled preview and idle commit). The lane editor (autoui agent)
already had a per-lane **● Rec** toggle waiting for a recorder.

## Decision

- **Record the control a lane is cabled to.** A lane is armed with a source:
  the input it feeds (`{node, param}`), whose dial drags and mapped CCs are
  then taken by the recorder instead of setting the knob; or a raw MIDI CC
  (`{cc, channel?}`, 0..127 → lane min..max); or, for a lane cabled to nothing,
  the next CC moved. The value written is the lane value that makes the input
  hear the control's value: the cable trim is inverted (and, in a version 2
  document, the knob the cable sums with is subtracted), then clamped to the
  lane. A trim of scale 0 cannot be recorded through and is refused.
- **One recorder, one armed lane.** `automation-record-ui.js` owns the state;
  the lane editor, the rack's MIDI map rows, the dial context menu and the
  record bar only call it and show what it reports. Arming another lane
  disarms (and commits) the previous one. A DAW can arm many lanes; one is
  enough for one pair of hands and keeps the interception rule obvious.
- **Song time from the transport's record clock**, the audible position used
  for note takes. Nothing is recorded with the transport stopped or in live
  cue mode (clips loop independently of song time; writing at the global
  clock would be well-defined, but a move would land wherever the song clock
  happens to be) — the control then behaves as usual.
- **Touch and latch.** Touch writes while the control moves (a dial until
  release, a CC until 300 ms idle, ending at its last move), then the lane
  plays again; latch writes the last value until stop. A backward jump of more
  than 0.2 beat is a loop wrap or seek and closes the touch (held or latched
  touches restart at the new position); smaller steps back are audible-clock
  jitter and are held. 0.2 beat sits below the shortest transport loop (1/4).
  A forward seek splits the touch the same way, so a latch never writes over
  beats that were skipped. Forward jumps are ambiguous (the audible clock
  also leaps when the worker catches up or the output latency changes; on
  the deployed site a 0.3 s timing rule split single sweeps), so the
  transport reports seeks: `recordClock().seeks()` counts them, and after a
  new one the next forward jump over 0.15 s (within 1.5 s) is the seek
  landing. Unreported jumps split only beyond 2 s, clearly not playback.
  Backward jumps need no report: playback never runs backwards — once the
  audible clock stopped running ahead of the audio (below). Live mode
  starting mid-pass ends the pass.
- **The audible clock holds while the audio does.** On the deployed site
  (slower to produce the first block, more dropouts) the record clock
  extrapolated from the worklet's last report while nothing played (after
  Play until the first block; during an underrun), ran ahead by up to
  0.4 beat, then jumped back, and the recorder split a single sweep at the
  "loop wrap". The worklet's reports now say whether its position is
  `running`, and `audibleTime` extrapolates only then. Moves made while the
  audio is stalled are recorded at the stalled position: that is what is
  heard.
- **A dial drag's last position is recorded** from its commit, since the last
  throttled preview may have come a few pointer moves earlier (a CC's commit
  comes after 300 ms idle and is not a move).
- **Merging keeps the rest of the lane.** A touch replaces the lane's points
  between its first and last beat; edge points 1/960 beat outside restore the
  old curve (curved segments cut there are sampled as 8 linear steps). RDP
  thinning at 0.5 % of the lane range (step: hold-change threshold), optional
  quantise, step or linear curve, and the score limits (4096 per lane, 16384
  per document: thinned harder until it fits, else refused).
- **Hear the user, not the lane.** While a touch is active the live synth gets
  a preview project in which the lane is a single point at the user's value
  (a lanes-only change, so the engine keeps all state); finished touches are
  previewed merged. Nothing is committed during the pass: the whole pass is one
  `syncProject` when the transport stops (or the lane is disarmed), so it is
  one undo step without relying on the history's coalesce window.
- **One preview at a time.** Every live preview in the workbench (another
  knob, a mapped CC, the lane editor) goes through `recorder.preview()` /
  `restore()`, which during a pass composes it with the recording (touches
  merged, lane held), throttled to 16 ms. Without that the two whole-project
  previews alternate and fight. A control still held when the pass ends is
  released to ordinary knob editing (its keys are forgotten), so its later
  moves and release commit the knob and nothing is left on a preview.
- **Escape drops the touch.** Cancelling a recorded drag discards the touch
  being written (`createLaneRecorder().cancel()`); earlier touches of the pass
  stay. In Latch the latched value is what a new drag continues from.
- **No engine round trip on commit.** The merge produces sorted, distinct beats
  within 0..1e6 and values within min..max under the limits, which is
  everything `score.validateLanes` checks, so the commit is synchronous and a
  recording is never lost to a validation race with another edit.

## API (for the lane editor and other panes)

```js
const recorder = createAutomationRecordUI(rootElement, {
  transport,            // recordClock(), previewProject via onPreview
  midi,                 // midi-access.js connection (raw CC sources)
  isPerforming,         // () => live cue mode on
  canRecord,            // () => a raw-CC pass may start (allowVisualEdit: no pending source edits)
  onPreview(project), onRestore(), onCommit({project, message}),
  onArmChange(armed),   // {node, lane, source} | null, whenever it changes
  onShowRecording({nodeIndex, name, value, knob}), // heard value while recording; value null: show knob again
  onStatus, onError,
});
recorder.armLane(node, lane, source?); // source: {node, param} | {cc, channel?} | omitted
recorder.armLane(null);                // or recorder.disarm(): commits a running pass
recorder.armed;                        // {node, lane, source} | null
recorder.recording;                    // a pass is running
// The coordinator routes control changes through these first:
recorder.preview(project); recorder.restore(); // every other live preview, composed with a pass
recorder.capture(changes);             // previews (dial drag move with drag: true, mapped CC): returns those not taken
recorder.release(changes);             // commits (dial release with drag: true, CC idle): returns those not taken
recorder.cancel(change);               // a dial drag was cancelled (recorded: drop the touch; other: restore)
recorder.transportPlaying(playing); recorder.setProject(project); recorder.destroy();
```

In `app.js` the lane editor's `onArmLane({node, lane, armed})` and the rack's
`onRecordLane({node, lane, source, armed})` both go to `armLane()`;
`onArmChange` calls `automationEditor.setArmed([...])` and
`rackView.setRecordArmed(armed)`. The pure functions (`mergeTouch`,
`applyTouches`, `holdLane`, `thinPoints`, `knobValue`, `heardValue`, `inputValueForLane`, `quantizePoints`, `laneValueAt`,
`laneLinks`, `laneValueForInput`, `createLaneRecorder`) are in
`automation-record.js`.

## Consequences

- With a rendered WAV playing, moves are recorded at the WAV position but the
  WAV is what is heard.
- CC moves are timed when the mapper's 16 ms preview flushes, so they can land
  up to one frame late; the audible clock in headless Chromium is uneven, so
  a steady sweep is not a straight line in beats and keeps more points.
- A patched dial shows its knob part (in a version 2 document centred at 0),
  which is not what the input hears. A recorded drag is therefore relative:
  it starts from the value heard at the playhead (`heardValue`: lane through
  the cable trim, plus the knob) and adds the drag's change of the knob
  position; the dial shows the heard value while recording
  (`rack.showRecording`) and its knob part again when released. A mapped CC
  on a v2 patched input sets the knob offset (its default range is
  ±(max − min) around 0, like the dial), so it records the same relative way;
  its first message jumps by the controller's distance from the stored knob
  (no soft takeover). In v1 the cable replaces the knob, the mapping is in
  the input's units, and a CC records the absolute value.
- A renamed lane (same node and position, old id gone, new id new) stays
  armed under its new id; a removed lane or cable disarms.
- Only one lane records at a time, and a dial or CC that is not the armed
  lane's source edits its knob as usual during a pass.
- No overdub "trim" mode (relative offsets to existing automation) and no
  punch-in range; later touches simply overwrite.
