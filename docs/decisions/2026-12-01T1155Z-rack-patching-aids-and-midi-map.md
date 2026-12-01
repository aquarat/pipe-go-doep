# 2026-12-01T11:55:00Z — Rack patching aids and MIDI CC mapping

Status: accepted. Extends the interactive rack of
[2026-11-21T19:40:00Z](2026-11-21T194000Z-interactive-rack-and-pane-windows.md)
and the live input of
[2026-12-01T00:40:31Z](2026-12-01T004031Z-live-keyboard-input.md).

## Context

A comparison with the Dirtywave M8 and Reason ranked Reason-style patching aids
(CV trims, cables coloured by signal type, automatic routing of new devices,
Combinator-like macro knobs) and M8-style MIDI mapping (hold a key, turn a CC;
up to 128 mappings saved in the song) as worthwhile. The rack could only rewire
existing cables; it could not add modules or cables.

## Decision

- **Trim on the connection, not a module.** `scale`/`offset` are optional
  connection fields (Go pointer fields, omitted when default, finite within
  ±1e6). The engine precomputes them in its `cable` struct and applies
  `source × scale + offset` in the per-sample loop; `x·1+0` is `x`, so
  untrimmed projects render bit-identically and nothing allocates. A
  trim-only edit is a parameter update in the live engine (and in the browser's
  structure key), so it does not rebuild or seek the stream. It is applied
  unramped; trims are edited with discrete Apply, not dragged.
- **Signal classes by both ends.** A cable is gate/trigger when it ends in
  `gate`/`trigger`/`reset`, pitch when it carries sequence/table `freq` or
  ends in `freq`, audio when an audio module feeds an audio input, else
  modulation. Control sources are listed by type (`sequence`, `constant`,
  `adsr`, `ahd`, `lfo`, `table`) so new catalogue families cannot turn an
  LFO into "audio". Colours are Okabe-Ito based for colour-vision deficiencies,
  with a legend.
- **Auto-routing proposes only additions.** Fixed, documented rules (sequence
  pitch/gate/trigger, last unpatched oscillator into `in`, audio out into the
  first free mixer input), each validated for cycles, listed in the status line,
  behind a checkbox that defaults on. It never removes or replaces a cable;
  when nothing suitable is free it says so instead of guessing.
- **Macros are ordinary `constant` nodes.** No new schema: a macro is any
  constant feeding a cable, shown as a knob; per-cable trims map one 0..1 knob
  onto several inputs' ranges. Creating or extending a macro picks a trim and
  knob value that keep the current sound.
- **MIDI map in `_ui`.** `_ui.midi_map` (≤128 entries, CC, optional channel,
  node, param, min, max) is editor metadata like scope probes: validated for
  shape, dangling references allowed, no effect on rendering. Learning maps the
  first CC after arming; like the M8 a parameter has one mapping but a CC may
  drive many. CC moves reuse the dial-drag path: previews at most every 16 ms
  through the live engine's parameter update, one commit after 300 ms idle, so
  the WASM engine and the undo-worthy project history are not flooded.
  Log-hinted controls sweep geometrically between positive min and max.
- **One generic commit callback.** Structural rack edits go through
  `onEditProject({project, message})` with engine validation, rather than one
  coordinator callback per feature.

## Consequences

- Trims are scale-then-offset only (no curve, no clamp); modules still clamp
  their own inputs as before.
- Auto-routing does not insert processors into existing chains (that would
  replace a cable); a new filter gets an input only from an unpatched
  oscillator.
- MIDI learn listens only after **Connect MIDI** (which also turns on Play
  live); there is no MIDI output, no pickup/soft-takeover and no relative
  (endless encoder) CC mode. Output gain is not mappable.
- Removing a module leaves scope probes and MIDI mappings to it dangling, as
  designed for probes.
- Amended 2026-12-01 (score v2): a patched input's knob is an offset added
  to the cable, so learning it maps the CC over ±(max − min) around 0 (an
  absent knob is 0), and CC values clamp to those knob bounds
  (`defaultMappingRange(..., patched)`, `ccToValue(..., patched)`; see
  [live-input.md](../live-input.md#midi-cc-mapping)).
