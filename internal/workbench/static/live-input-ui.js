import { createMidiAccess, describeMidi } from './midi-access.js';
import {
  parseMIDIMessage, createMonoVoice, createRecorder, takeNotes, takeToSteps, midiFile,
  noteName, playableTracks, KEY_SEMITONES,
} from './live-input.js';

// Keys play notes unless the user is typing text. Checkboxes, buttons and
// selects (including this strip's own) do not block them.
const TEXT_INPUTS = new Set(['text', 'search', 'number', 'email', 'url', 'tel', 'password', 'date', 'time', 'datetime-local', 'month', 'week']);
// Elements inside [data-keyboard-owner] (the score editor's grid) use the
// keys themselves.
const editable = target => !!target && (target.isContentEditable || target.tagName === 'TEXTAREA' ||
  (target.tagName === 'INPUT' && TEXT_INPUTS.has((target.type || 'text').toLowerCase())) || !!target.closest?.('[data-keyboard-owner]'));

// The live input strip: a MIDI device or the computer keyboard plays one score
// track through the live engine, and takes can be recorded. The transport owns
// the audio; this component owns the keyboard state.
// midi is the page's shared Web MIDI connection (midi-access.js): this strip
// shows its status and devices and plays its notes; CCs are the MIDI mapper's.
export function createLiveInputUI(root, { transport, available, onWriteTake, onDownload, onError, onStatus, midi = createMidiAccess() }) {
  const find = name => root.querySelector(`#${name}`);
  const enabled = find('input-enabled'), track = find('input-track'), midiButton = find('input-midi');
  const keysBox = find('input-keys'), octaveOut = find('input-octave'), noteOut = find('input-note');
  const buffer = find('input-buffer'), record = find('record'), quantise = find('record-quantise');
  const recordState = find('record-state'), write = find('take-write'), download = find('take-midi');
  const discard = find('take-discard'), midiStatus = find('input-midi-status'), midiDevices = find('input-midi-devices');
  let project = null, octave = 4, velocity = .8, keysDown = new Map(), hinted = false;
  let previewing = null; // {note, previous track, timer} while the score editor previews a note
  let recording = null, take = null, voiceState = { active: false, note: 60, velocity: 0, retrigger: false };
  const removers = [], windows = new Set();
  const listen = (target, type, fn, options) => { target.addEventListener(type, fn, options); removers.push(() => target.removeEventListener(type, fn, options)); };

  const voice = createMonoVoice(state => {
    voiceState = state;
    if (recording) {
      const seconds = recording.clock.seconds(performance.now());
      // The take ends when the transport stops or a loop wraps back.
      if (!recording.clock.running()) finishRecording();
      else if (seconds < recording.last - .05) finishRecording(recording.last);
      else { recording.last = seconds; recording.recorder.voice(state, seconds); }
    }
    send();
    noteOut.value = state.active ? `${noteName(Math.round(state.note))} · ${Math.round(state.velocity * 127)}` : '—';
  });

  function send() {
    if (!enabled.checked || !track.value) { transport.setVoices({}); return; }
    transport.setVoices({ [track.value]: { mute: true, ...voiceState } });
    voiceState = { ...voiceState, retrigger: false };
  }
  function setEnabled(on) {
    enabled.checked = on;
    if (!on) { endPreview(); voice.panic(); keysDown.clear(); if (recording) finishRecording(); }
    transport.setInput({ enabled: on, ...bufferSetting() });
    send(); showRecord();
  }
  const bufferSetting = () => buffer.value === 'auto' ? { ahead: .03, adaptive: true } : { ahead: Number(buffer.value), adaptive: false };
  function showOctave() { octaveOut.value = `C${octave} · vel ${Math.round(velocity * 127)}`; }
  function showRecord() {
    record.textContent = recording ? '■ Stop recording' : '● Record';
    record.classList.toggle('recording', !!recording);
    record.disabled = !enabled.checked && !recording;
    write.disabled = download.disabled = discard.disabled = !take;
    if (recording) {
      recordState.textContent = `Recording${recording.free ? ' from the first note' : ' with the transport'} · ${recording.recorder.count} notes`;
    } else if (take) {
      recordState.textContent = take.notes.length
        ? `Take: ${take.notes.length} notes over ${take.beats} beats` + (take.skipped ? ` (${take.skipped} outside the track's range)` : '')
        : 'Take is empty';
    } else recordState.textContent = enabled.checked ? 'Play the transport to record in time with the score, or record freely.' : 'Turn on Play live to record.';
  }

  // The track list follows the project: tracks that have a sequence node.
  function refreshTracks() {
    const tracks = playableTracks(project), previous = track.value;
    track.replaceChildren(...tracks.map(id => { const option = root.ownerDocument.createElement('option'); option.value = id; option.textContent = id; return option; }));
    if (tracks.includes(previous)) track.value = previous;
    track.disabled = !tracks.length;
    enabled.disabled = !available || !tracks.length;
    if (enabled.checked && !tracks.length) setEnabled(false);
    else if (previous !== track.value) { voice.panic(); send(); }
  }

  function startRecording() {
    const clock = transport.recordClock();
    const recorder = createRecorder();
    // With the transport stopped, time is free and the take starts at its first note.
    recording = clock ? { recorder, clock, free: false } : { recorder, clock: { seconds: at => at / 1000, running: () => true }, free: true };
    recording.last = recording.clock.seconds(performance.now());
    // Follow the transport between key events, so a loop wrap or stop ends
    // the take at the last position heard, with held notes intact.
    if (!recording.free) {
      const current = recording;
      current.timer = setInterval(() => {
        if (recording !== current) return;
        const seconds = current.clock.seconds(performance.now());
        if (!current.clock.running() || seconds < current.last - .05) finishRecording(current.last);
        else current.last = seconds;
      }, 50);
    }
    take = null;
    // A note already held is part of the take from now.
    if (voiceState.active) recorder.voice({ ...voiceState, retrigger: true }, recording.clock.seconds(performance.now()));
    showRecord();
  }
  function finishRecording(end) {
    if (!recording) return;
    const { recorder, clock, free, timer } = recording;
    clearInterval(timer);
    recording = null;
    const raw = recorder.stop(end ?? clock.seconds(performance.now()));
    try {
      const bpm = Number(project?.bpm);
      const notes = takeNotes(raw, { bpm, quantize: Number(quantise.value), free });
      const transpose = Number(project?.tracks?.find(t => t.id === track.value)?.transpose) || 0;
      const { steps, beats, skipped } = takeToSteps(notes, { transpose });
      take = { notes, steps, beats, skipped, bpm, track: track.value };
    } catch (error) { take = null; onError(error.message); }
    showRecord();
  }

  // MIDI notes, pitch bend and sustain play only while Play live is on.
  // Connecting never turns it on: MIDI learn and CC mapping work without it.
  function midiMessage(data) {
    const message = parseMIDIMessage(data);
    if (!message || message.type === 'cc') return; // CCs belong to the MIDI mapper.
    if (!enabled.checked) {
      if (message.type === 'on' && !hinted) { hinted = true; onStatus('MIDI note received. Tick Play live to hear the selected track.'); }
      return;
    }
    // Restarts monitor mode after an error; MIDI is not a user gesture,
    // so a suspended context may still need a click or key.
    if (message.type === 'on') { transport.wake(); endPreview(); }
    voice.handle(message);
  }
  function connectMIDI() {
    void midi.request().then(ok => {
      const { text } = describeMidi(midi.state);
      if (ok) onStatus(`${text} Notes play while Play live is on; MIDI learn and mapped CCs work either way.`); else onError(text);
    });
  }
  // The Connect MIDI button, a status line and one switch per input.
  function showMIDI(state) {
    const { label, text, tone } = describeMidi(state), doc = root.ownerDocument;
    midiButton.textContent = label;
    midiButton.title = state.status === 'connected' ? state.inputs.filter(i => i.connected).map(i => i.name).join(', ') || 'Plug in a MIDI device; it is picked up automatically.' : 'Use a MIDI keyboard or controller connected to this computer';
    midiStatus.textContent = text; midiStatus.dataset.tone = tone;
    midiDevices.replaceChildren(...state.inputs.map(input => {
      const label = doc.createElement('label'), box = doc.createElement('input');
      box.type = 'checkbox'; box.checked = input.enabled; box.disabled = !input.connected; box.dataset.midiDevice = input.id;
      box.addEventListener('change', () => midi.setEnabled(input.id, box.checked));
      label.classList.toggle('is-disconnected', !input.connected);
      label.title = input.connected ? `${input.manufacturer ? input.manufacturer + ' ' : ''}${input.name}: untick to ignore it` : `${input.name} is unplugged; it comes back when plugged in again`;
      label.append(box, ` ${input.name}${input.connected ? '' : ' (unplugged)'}`);
      return label;
    }));
    midiDevices.hidden = !state.inputs.length;
  }

  function key(event) {
    const down = event.type === 'keydown';
    // A held key is released whatever has changed since it was pressed
    // (modifier, focus, settings), so it can never stick.
    if (!down && keysDown.has(event.code)) {
      event.preventDefault();
      voice.noteOff(keysDown.get(event.code)); keysDown.delete(event.code);
      return;
    }
    if (!enabled.checked || !keysBox.checked || (down && event.defaultPrevented) || event.ctrlKey || event.metaKey || event.altKey || editable(event.target)) return;
    if (event.code === 'KeyZ' || event.code === 'KeyX' || event.code === 'KeyC' || event.code === 'KeyV') {
      event.preventDefault();
      if (!down || event.repeat) return;
      if (event.code === 'KeyZ') octave = Math.max(-1, octave - 1);
      if (event.code === 'KeyX') octave = Math.min(8, octave + 1);
      if (event.code === 'KeyC') velocity = Math.max(.1, Math.round((velocity - .1) * 10) / 10);
      if (event.code === 'KeyV') velocity = Math.min(1, Math.round((velocity + .1) * 10) / 10);
      showOctave(); return;
    }
    const semitone = KEY_SEMITONES[event.code];
    if (semitone === undefined) return;
    event.preventDefault();
    if (down) {
      if (event.repeat || keysDown.has(event.code)) return;
      const note = (octave + 1) * 12 + semitone;
      if (note > 127) return;
      keysDown.set(event.code, note);
      transport.wake();
      endPreview(); voice.noteOn(note, velocity);
    }
  }
  function endPreview() {
    if (!previewing) return;
    const { note, previous, timer } = previewing;
    previewing = null; clearTimeout(timer);
    voice.noteOff(note);
    if (track.value !== previous) { track.value = previous; send(); }
  }
  function releaseKeys() { for (const note of keysDown.values()) voice.noteOff(note); keysDown.clear(); }
  // Keys go to whichever window holds the strip (the monitor pane can pop out).
  function bindWindow(win) {
    if (!win || windows.has(win)) return;
    windows.add(win);
    listen(win, 'keydown', key); listen(win, 'keyup', key); listen(win, 'blur', releaseKeys);
  }

  listen(enabled, 'change', () => { hinted = false; setEnabled(enabled.checked); });
  listen(track, 'change', () => { if (previewing) { clearTimeout(previewing.timer); previewing = null; } if (recording) finishRecording(); voice.panic(); keysDown.clear(); send(); });
  listen(keysBox, 'change', () => { if (!keysBox.checked) releaseKeys(); });
  listen(buffer, 'change', () => transport.setInput({ enabled: enabled.checked, ...bufferSetting() }));
  listen(midiButton, 'click', connectMIDI);
  removers.push(midi.onMessage(midiMessage), midi.subscribe(showMIDI));
  listen(record, 'click', () => { if (recording) finishRecording(); else startRecording(); });
  listen(discard, 'click', () => { take = null; showRecord(); });
  listen(write, 'click', () => { if (take) onWriteTake(take); });
  listen(download, 'click', () => { if (take) onDownload(midiFile(take.notes, { bpm: take.bpm, title: project?.title || '' })); });
  bindWindow(globalThis.window); bindWindow(root.ownerDocument.defaultView);
  if (!available) {
    enabled.disabled = true;
    recordState.textContent = 'Live input needs live audio: HTTPS or localhost, and a browser with AudioWorklet.';
  }
  showOctave(); showRecord(); showMIDI(midi.state);

  return {
    setProject(next) {
      const changed = project?.id !== next?.id;
      project = next;
      if (changed && previewing) { clearTimeout(previewing.timer); previewing = null; }
      if (changed) { take = null; if (recording) { clearInterval(recording.timer); recording = null; } voice.panic(); }
      refreshTracks(); showRecord();
    },
    // A take recorded with the transport ends when the transport stops.
    // Stop rewinds the clock to 0, so end at the last position heard.
    transportPlaying(playing) { if (!playing && recording && !recording.free) finishRecording(recording.last); },
    // After the monitor pane moves to another window.
    refresh() { bindWindow(root.ownerDocument.defaultView); },
    takeWritten() { take = null; showRecord(); },
    // A short note from the score editor on the edited track, when Play live
    // is on and nothing is being played: it borrows the voice (and the track)
    // for 180 ms, then hands both back. A key or MIDI note ends it at once.
    preview(trackID, note, vel) {
      const busy = !previewing && (voiceState.active || keysDown.size || voice.state.held.length);
      if (!enabled.checked || recording || busy || !Array.from(track.options).some(o => o.value === trackID)) return false;
      const previous = previewing ? previewing.previous : track.value;
      endPreview();
      track.value = trackID;
      transport.wake(); voice.noteOn(note, vel);
      previewing = { note, previous, timer: setTimeout(endPreview, 180) };
      return true;
    },
    destroy() { if (recording) clearInterval(recording.timer); voice.panic(); removers.splice(0).forEach(remove => remove()); },
  };
}
