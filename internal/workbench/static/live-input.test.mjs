import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMIDIMessage, createMonoVoice, createRecorder, takeNotes, takeToSteps, midiFile,
  noteName, playableTracks, applyTake, KEY_SEMITONES,
} from './live-input.js';

test('parses the MIDI messages the workbench uses', () => {
  assert.deepEqual(parseMIDIMessage([0x93, 60, 127]), { type: 'on', channel: 3, note: 60, velocity: 1 });
  assert.deepEqual(parseMIDIMessage([0x90, 60, 0]), { type: 'off', channel: 0, note: 60 });
  assert.deepEqual(parseMIDIMessage([0x80, 61, 40]), { type: 'off', channel: 0, note: 61 });
  assert.deepEqual(parseMIDIMessage([0xb0, 64, 127]), { type: 'sustain', channel: 0, on: true });
  assert.deepEqual(parseMIDIMessage([0xb0, 64, 10]), { type: 'sustain', channel: 0, on: false });
  assert.equal(parseMIDIMessage([0xb0, 123, 0]).type, 'panic');
  assert.equal(parseMIDIMessage([0xe0, 0, 64]).semitones, 0);
  assert.equal(parseMIDIMessage([0xe0, 127, 127]).semitones, 8191 / 8192 * 2);
  assert.equal(parseMIDIMessage([0xe0, 0, 0]).semitones, -2);
  // Other CCs are generic events for MIDI mapping; channel mode messages are not.
  assert.deepEqual(parseMIDIMessage([0xb3, 74, 100]), { type: 'cc', channel: 3, cc: 74, value: 100 });
  assert.deepEqual(parseMIDIMessage([0xb0, 1, 3]), { type: 'cc', channel: 0, cc: 1, value: 3 });
  for (const ignored of [[0xf8], [0xfe], [0xb0, 121, 0], [0xb0, 127, 0], [0xc0, 5], []]) assert.equal(parseMIDIMessage(ignored), null);
});

test('mono voice: last-note priority, retrigger on return, sustain pedal, bend', () => {
  const seen = [];
  const voice = createMonoVoice(v => seen.push(v));
  voice.noteOn(60, .5);
  voice.noteOn(64, .8);
  voice.noteOff(60); // not the sounding note: nothing changes
  voice.noteOn(67, 1);
  voice.noteOff(67); // back to the held 64, retriggered
  voice.noteOff(64);
  assert.deepEqual(seen.map(v => [v.active, v.note, v.velocity, v.retrigger]), [
    [true, 60, .5, true], [true, 64, .8, true], [true, 67, 1, true], [true, 64, .8, true], [false, 64, .8, false],
  ]);
  seen.length = 0;
  voice.sustain(true); voice.noteOn(62, .6); voice.noteOff(62);
  assert.equal(voice.state.active, true);
  voice.bend(1);
  voice.sustain(false);
  assert.deepEqual(seen.map(v => [v.active, v.note, v.retrigger]), [[true, 62, true], [true, 63, false], [false, 63, false]]);
  seen.length = 0;
  voice.noteOn(70, 1); voice.noteOn(72, 1); voice.panic();
  assert.deepEqual(voice.state.held, []);
  assert.equal(seen.at(-1).active, false);
  voice.noteOn(128, 1); voice.noteOn(1.5, 1);
  assert.equal(voice.state.active, false);
});

test('computer keys cover a piano octave and a half', () => {
  assert.equal(KEY_SEMITONES.KeyA, 0);
  assert.equal(KEY_SEMITONES.KeyK, 12);
  assert.equal(new Set(Object.values(KEY_SEMITONES)).size, Object.keys(KEY_SEMITONES).length);
  assert.equal(noteName(60), 'C4'); assert.equal(noteName(61), 'C#4'); assert.equal(noteName(0), 'C-1'); assert.equal(noteName(127), 'G9');
});

test('recorder captures the voice as notes', () => {
  const recorder = createRecorder();
  const voice = createMonoVoice(v => recorder.voice(v, clock));
  let clock = 1;
  voice.noteOn(60, .5); clock = 1.5;
  voice.noteOn(62, 1); clock = 2;
  voice.noteOff(62); clock = 2.1; // back to 60
  voice.noteOff(60); clock = 3;
  voice.noteOn(64, .7); clock = 3.25;
  assert.equal(recorder.count, 4);
  assert.deepEqual(recorder.stop(3.5), [
    { note: 60, velocity: .5, start: 1, end: 1.5 },
    { note: 62, velocity: 1, start: 1.5, end: 2 },
    { note: 60, velocity: .5, start: 2, end: 2.1 },
    { note: 64, velocity: .7, start: 3, end: 3.5 },
  ]);
});

test('take notes quantise, stay monophonic and keep their score position', () => {
  const played = [
    { note: 60, velocity: 1, start: 0.52, end: 0.74 },   // 120 BPM: beats 1.04-1.48
    { note: 62, velocity: .5, start: 0.76, end: 1.30 },  // overlaps nothing after snapping
    { note: 64, velocity: .5, start: 1.26, end: 1.40 },  // starts inside 62: cuts it
    { note: 65, velocity: .5, start: 1.27, end: 1.60 },  // same grid slot as 64: replaces it
  ];
  assert.deepEqual(takeNotes(played, { bpm: 120, quantize: .25 }), [
    { note: 60, velocity: 1, start: 1, end: 1.5 },
    { note: 62, velocity: .5, start: 1.5, end: 2.5 },
    { note: 65, velocity: .5, start: 2.5, end: 3.25 },
  ]);
  // Free takes start at the first note; unquantised times keep a fine grid.
  const free = takeNotes([{ note: 60, velocity: 1, start: 10, end: 10.001 }, { note: 61, velocity: 1, start: 10.5, end: 10.75 }], { bpm: 60, free: true });
  assert.deepEqual(free, [{ note: 60, velocity: 1, start: 0, end: round(1 / 64) }, { note: 61, velocity: 1, start: .5, end: .75 }]);
  assert.deepEqual(takeNotes([], { bpm: 120 }), []);
  assert.throws(() => takeNotes(played, { bpm: 0 }), /Tempo/);
});
const round = x => Math.round(x * 1e6) / 1e6;

test('take steps add rests, write back through transpose and skip unwritable notes', () => {
  const notes = [
    { note: 62, velocity: .456, start: 1, end: 1.5 },
    { note: 64, velocity: 1, start: 1.5, end: 2 },
    { note: 2, velocity: 1, start: 2, end: 3 },
    { note: 67, velocity: .5, start: 4, end: 4.25 },
  ];
  assert.deepEqual(takeToSteps(notes, { transpose: 12 }), {
    steps: [
      { note: '.', beats: 1 },
      { note: 'D3', beats: .5, velocity: .46, gate: 1 },
      { note: 'E3', beats: .5, velocity: 1, gate: 1 },
      { note: '.', beats: 2 },
      { note: 'G3', beats: .25, velocity: .5, gate: 1 },
    ],
    beats: 4.25, skipped: 1,
  });
});

test('writes a format 0 MIDI file', () => {
  const bytes = midiFile([{ note: 60, velocity: 1, start: 0, end: 1 }, { note: 62, velocity: .5, start: 1, end: 1.5 }], { bpm: 120, title: 'Take' });
  const text = String.fromCharCode(...bytes.slice(0, 4)) + String.fromCharCode(...bytes.slice(14, 18));
  assert.equal(text, 'MThdMTrk');
  assert.deepEqual([...bytes.slice(8, 14)], [0, 0, 0, 1, 1, 224]);
  const length = new DataView(bytes.buffer).getUint32(18);
  assert.equal(bytes.length, 22 + length);
  const track = [...bytes.slice(22)];
  // Tempo 500000 µs per beat, title, then: on C4 at 0; off C4 and on D4 at
  // tick 480 (off first); off D4 240 ticks later; end of track.
  assert.deepEqual(track, [
    0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20,
    0, 0xff, 0x03, 4, 84, 97, 107, 101,
    0, 0x90, 60, 127,
    0x83, 0x60, 0x80, 60, 0,
    0, 0x90, 62, 64,
    0x81, 0x70, 0x80, 62, 0,
    0, 0xff, 0x2f, 0,
  ]);
});

test('playable tracks and applying a take', () => {
  const project = {
    beats: 8, tracks: [{ id: 'lead', patterns: { a: [{ note: 'C4', beats: 1 }] }, order: ['a', { pattern: 'a', transpose: 5 }], transpose: 0 }, { id: 'unused', patterns: { a: [] }, order: ['a'] }],
    nodes: [{ id: 'seq', type: 'sequence', track: 'lead' }, { id: 'osc', type: 'sine' }],
  };
  assert.deepEqual(playableTracks(project), ['lead']);
  assert.deepEqual(playableTracks(null), []);
  project.tracks[0].patterns.take_1 = [{ note: '.', beats: 1 }];
  const steps = [{ note: 'D4', beats: 9, velocity: 1, gate: 1 }];
  const { project: next, pattern, previousOrder } = applyTake(project, 'lead', steps, 9);
  assert.equal(pattern, 'take_2');
  assert.deepEqual(previousOrder, ['a', { pattern: 'a', transpose: 5 }]);
  assert.deepEqual(next.tracks[0].order, ['take_2']);
  assert.deepEqual(next.tracks[0].patterns.a, [{ note: 'C4', beats: 1 }]);
  assert.equal(next.beats, 12);
  assert.equal(project.beats, 8, 'original untouched');
  assert.deepEqual(project.tracks[0].order, ['a', { pattern: 'a', transpose: 5 }]);
  assert.throws(() => applyTake(project, 'lead', [], 0), /no notes/);
  assert.throws(() => applyTake(project, 'nope', steps, 1), /not in the project/);
});

test('pitch bend is heard but not recorded, and unwritable notes never reach a file', () => {
  const recorder = createRecorder();
  let clock = 0;
  const voice = createMonoVoice(v => recorder.voice(v, clock));
  voice.bend(1.5);
  voice.noteOn(127, 1); clock = 1;
  voice.noteOff(127);
  assert.deepEqual(recorder.stop(2), [{ note: 127, velocity: 1, start: 0, end: 1 }]);
  const notes = [{ note: 128, velocity: 1, start: 0, end: 1 }, { note: -1, velocity: 1, start: 1, end: 2 }, { note: 60, velocity: 1, start: 2, end: 3 }];
  assert.equal(takeToSteps(notes, { transpose: 1 }).skipped, 2);
  const track = [...midiFile(notes, { bpm: 120 }).slice(22)];
  assert.equal(track.filter(b => b === 0x90).length, 1);
});
