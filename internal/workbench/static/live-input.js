// Live keyboard input: MIDI parsing, a monophonic voice, computer-key mapping,
// and turning a recorded take into score steps or a Standard MIDI File.
// No DOM or audio here, so all of it runs under node --test.

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = midi => `${NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;

// Pitch bend range in semitones, the General MIDI default.
export const BEND_RANGE = 2;

// One MIDI message (Uint8Array or array of bytes) as an event, or null when
// it is not one the workbench uses. Note-on with velocity 0 is a note-off.
// CC 64 is sustain and CC 120/123 panic; other CCs below 120 are `cc` events.
export function parseMIDIMessage(data) {
  if (!data || data.length < 1) return null;
  const status = data[0], kind = status & 0xf0, channel = status & 0x0f;
  const a = data[1] ?? 0, b = data[2] ?? 0;
  if (kind === 0x90 && b > 0) return { type: 'on', channel, note: a, velocity: b / 127 };
  if (kind === 0x80 || kind === 0x90) return { type: 'off', channel, note: a };
  if (kind === 0xb0 && a === 64) return { type: 'sustain', channel, on: b >= 64 };
  if (kind === 0xb0 && (a === 120 || a === 123)) return { type: 'panic', channel };
  // Other control changes (not channel mode messages 120-127) are for MIDI mapping.
  if (kind === 0xb0 && a < 120) return { type: 'cc', channel, cc: a, value: b };
  if (kind === 0xe0) return { type: 'bend', channel, semitones: ((b << 7 | a) - 8192) / 8192 * BEND_RANGE };
  return null;
}

// Computer keys by KeyboardEvent.code, as semitones above the base C. The
// layout follows a piano: the home row is white keys, the row above is black.
export const KEY_SEMITONES = {
  KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8,
  KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16, Quote: 17,
};

// Monophonic voice with last-note priority. Every new sounding note
// retriggers, including the return to a key still held, so what plays matches
// what a recorded score step would play. The sustain pedal holds the last note.
// onChange receives {active, note, velocity, retrigger}; note includes bend.
export function createMonoVoice(onChange) {
  let held = [], current = null, velocity = 0, sustain = false, bend = 0, active = false;
  // note includes bend; key is the unbent key, which is what gets recorded.
  const emit = retrigger => onChange({ active, note: current === null ? 60 : current + bend, key: current ?? 60, velocity, retrigger });
  function sound(note, vel) {
    current = note; if (vel !== undefined) velocity = vel; active = true; emit(true);
  }
  return {
    noteOn(note, vel) {
      if (!Number.isInteger(note) || note < 0 || note > 127) return;
      held = held.filter(n => n.note !== note); held.push({ note, velocity: vel });
      sound(note, vel);
    },
    noteOff(note) {
      const wasTop = held.length && held[held.length - 1].note === note;
      held = held.filter(n => n.note !== note);
      if (!wasTop || !active || current !== note) return;
      if (held.length) { const top = held[held.length - 1]; sound(top.note, top.velocity); }
      else if (!sustain) { active = false; emit(false); }
    },
    sustain(on) {
      sustain = !!on;
      if (!sustain && active && !held.length) { active = false; emit(false); }
    },
    bend(semitones) {
      if (!Number.isFinite(semitones)) return;
      bend = semitones; if (current !== null) emit(false);
    },
    panic() {
      held = []; sustain = false;
      if (active) { active = false; emit(false); }
    },
    handle(event) {
      if (!event) return;
      if (event.type === 'on') this.noteOn(event.note, event.velocity);
      else if (event.type === 'off') this.noteOff(event.note);
      else if (event.type === 'sustain') this.sustain(event.on);
      else if (event.type === 'bend') this.bend(event.semitones);
      else if (event.type === 'panic') this.panic();
    },
    get state() { return { active, note: current, velocity, held: held.map(n => n.note), sustain, bend }; },
  };
}

// Records what the mono voice played, in seconds on the caller's clock.
// Pitch bend is not recorded: score steps have no bend.
export function createRecorder() {
  const notes = [];
  let open = null;
  return {
    voice({ active, note, key, velocity, retrigger }, seconds) {
      if (!Number.isFinite(seconds)) return;
      const pitch = Math.round(key ?? note);
      if (open && (!active || retrigger)) { open.end = Math.max(open.start, seconds); notes.push(open); open = null; }
      if (active && retrigger) open = { note: pitch, velocity, start: seconds, end: seconds };
    },
    stop(seconds) {
      if (open) { open.end = Math.max(open.start, Number.isFinite(seconds) ? seconds : open.start); notes.push(open); open = null; }
      return notes.slice();
    },
    get count() { return notes.length + (open ? 1 : 0); },
  };
}

const round6 = x => Math.round(x * 1e6) / 1e6;

// Recorded notes (seconds) to monophonic notes in beats. quantize is a grid in
// beats (0 = off). free: shift so the first note starts at beat 0; otherwise
// times are transport seconds and keep their place in the score.
export function takeNotes(notes, { bpm, quantize = 0, free = false }) {
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('Tempo must be positive');
  const sorted = notes.filter(n => Number.isFinite(n.start) && Number.isFinite(n.end)).sort((a, b) => a.start - b.start);
  if (!sorted.length) return [];
  const origin = free ? sorted[0].start : 0;
  // Unquantised times still sit on a fine grid; no note is shorter than
  // min, which also keeps onsets far enough apart to trigger separately.
  const grid = quantize > 0 ? quantize : 1 / 480, min = quantize > 0 ? quantize : 1 / 64;
  const snap = x => Math.max(0, Math.round(x / grid) * grid);
  const out = [];
  for (const n of sorted) {
    const start = snap((n.start - origin) * bpm / 60);
    let end = snap((n.end - origin) * bpm / 60);
    if (end - start < min) end = start + min;
    const previous = out[out.length - 1];
    if (previous && start - previous.start < min) out.pop(); // later key wins
    const last = out[out.length - 1];
    if (last && last.end > start) last.end = start;
    out.push({ note: n.note, velocity: n.velocity, start, end });
  }
  return out.map(n => ({ ...n, start: round6(n.start), end: round6(n.end) }));
}

// Beat-time notes to score steps (gate 1, rests between notes). Notes are
// written transposed back so the track's transpose sounds the played pitch.
// Returns {steps, beats, skipped}.
export function takeToSteps(notes, { transpose = 0 } = {}) {
  const steps = [];
  let cursor = 0, skipped = 0;
  for (const n of notes) {
    const written = n.note - transpose;
    if (n.note < 0 || n.note > 127 || written < 0 || written > 127) { skipped++; continue; }
    if (n.start > cursor + 1e-9) steps.push({ note: '.', beats: round6(n.start - cursor) });
    steps.push({ note: noteName(written), beats: round6(n.end - n.start),
      velocity: Math.round(Math.max(0, Math.min(1, n.velocity)) * 100) / 100, gate: 1 });
    cursor = n.end;
  }
  return { steps, beats: round6(cursor), skipped };
}

// Beat-time notes to a format 0 Standard MIDI File (480 ticks per beat).
export function midiFile(notes, { bpm, title = '' }) {
  const PPQ = 480, events = [];
  const vlq = value => {
    const bytes = [value & 0x7f];
    while ((value >>= 7)) bytes.unshift((value & 0x7f) | 0x80);
    return bytes;
  };
  const tempo = Math.round(60e6 / bpm);
  const name = Array.from(new TextEncoder().encode(title.slice(0, 120)));
  const timed = [];
  for (const n of notes) {
    if (!Number.isInteger(n.note) || n.note < 0 || n.note > 127) continue;
    const on = Math.round(n.start * PPQ), off = Math.max(on + 1, Math.round(n.end * PPQ));
    const velocity = Math.max(1, Math.min(127, Math.round(n.velocity * 127)));
    timed.push({ tick: off, order: 0, bytes: [0x80, n.note, 0] });
    timed.push({ tick: on, order: 1, bytes: [0x90, n.note, velocity] });
  }
  timed.sort((a, b) => a.tick - b.tick || a.order - b.order);
  events.push(0, 0xff, 0x51, 3, (tempo >> 16) & 0xff, (tempo >> 8) & 0xff, tempo & 0xff);
  if (name.length) events.push(0, 0xff, 0x03, ...vlq(name.length), ...name);
  let tick = 0;
  for (const e of timed) { events.push(...vlq(e.tick - tick), ...e.bytes); tick = e.tick; }
  events.push(0, 0xff, 0x2f, 0);
  const u32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  return new Uint8Array([
    ...[0x4d, 0x54, 0x68, 0x64], ...u32(6), 0, 0, 0, 1, (PPQ >> 8) & 0xff, PPQ & 0xff,
    ...[0x4d, 0x54, 0x72, 0x6b], ...u32(events.length), ...events,
  ]);
}

// Score tracks that a live keyboard can play: those with a sequence node.
export function playableTracks(project) {
  const bound = new Set((project?.nodes || []).filter(n => n?.type === 'sequence').map(n => n.track));
  return (project?.tracks || []).map(t => t?.id).filter(id => typeof id === 'string' && bound.has(id));
}

// A copy of project with steps as a new pattern that becomes the track's
// whole order. Earlier patterns stay in the track. Beats grow to fit the take,
// rounded up to a bar of four. Returns {project, pattern, previousOrder};
// previousOrder keeps the entries as they were (plain names or chain objects,
// see score-model.js) and the new order is a plain name.
export function applyTake(project, trackID, steps, beats) {
  if (!steps.length) throw new Error('The take has no notes');
  const next = structuredClone(project);
  const track = next.tracks?.find(t => t.id === trackID);
  if (!track) throw new Error(`Track ${trackID} is not in the project`);
  let n = 1;
  while (track.patterns[`take_${n}`]) n++;
  const pattern = `take_${n}`, previousOrder = track.order.slice();
  track.patterns[pattern] = steps;
  track.order = [pattern];
  if (beats > next.beats) next.beats = Math.ceil(beats / 4) * 4;
  return { project: next, pattern, previousOrder };
}
