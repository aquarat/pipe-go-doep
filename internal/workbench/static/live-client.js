const START_TIMEOUT = 30_000;
const REQUEST_TIMEOUT = 90_000;
const MAX_JSON_BYTES = 2 << 20;
// Live input keeps a short queue so keys sound quickly; playback without it
// keeps the larger, safer one. A refill read must finish before the queue it
// starts from drains: 1024-frame (23ms) reads starting below 75ms leave more than
// twice the read's own length for it, which absorbs a checkpoint save or
// Go GC on a slow (efficiency) core. 2048-frame reads below 55ms left about one.
const PLAY_AHEAD = .1, PLAY_REFILL = .075, PLAY_BLOCK = 1024;
// The worklet holds at most 120ms, so the live queue stays below that.
const LIVE_BLOCK = 1024, LIVE_AHEAD_MIN = .02, LIVE_AHEAD_MAX = .1;

// Keep this conservative shape aligned with engine.sameStructure. Parameter
// previews may follow the already queued <=100ms of audio; structural changes
// instead flush immediately and seek the replacement to the audible position.
function structureOf(project) {
  return JSON.stringify([project.version, project.sample_rate, project.bpm,
    project.beats, project.tail_seconds, project.seed, project.tracks,
    // Cable trims (scale/offset) are parameters, as in the engine.
    project.connections?.map?.(c => [c?.from, c?.to]), project.nodes?.map(node => [node.id, node.type, node.track]),
    project.output?.left, project.output?.right]);
}

// All public asynchronous methods settle to true (applied) or false (superseded /
// failed). Errors also go to onError, including fire-and-forget project updates.
export function createLiveTransport({ onState, onTime, onError, onProbe, onClips } = {}) {
  let context, node, nodePromise, worker, workerPromise, boot, pending;
  let destroyed = false, epoch = 0, reconciled = -1, nextID = 0;
  let json, structure, appliedStructure, projectVersion = 0, appliedVersion = -1, engineOpen = false;
  let mode = 'idle', target = 0, grainEnd = 0, sourceRate = 48000, totalFrames = 0;
  let sent = 0, consumed = 0, sentBlocks = 0, consumedBlocks = 0, enginePosition = 0, eof = false, primed = false;
  let loop = { enabled: false, start: 0, end: 0 };
  let running = false, requested = false;
  // Live input: monitor mode runs the patch with the score silent while the
  // transport is stopped. voices is the latest keyboard state; it rides on the
  // next read. Retrigger is sticky until a read carries it, then cleared, so a
  // resend (after a worker restart) does not replay the note-on.
  // adaptive: each underrun while live input is on adds 10ms to the queue.
  let inputEnabled = false, liveAhead = .03, adaptive = true, freeFrames = 0, progressAt = null, timeAt = 0;
  let voices = null, voicesVersion = 0, voicesSentVersion = 0;
  // Probe list (JSON), latest wins. engineProbes is what the current worker's
  // engine holds; a fresh worker holds none, so probes are resent after restart.
  let probes = '[]', engineProbes = '[]';
  // Live cue mode (see docs/live-mode.md): performing rides on the next read
  // until the engine has it; cues ride once. clipStates holds each read's
  // reported clips until the speakers reach that frame.
  let performing = false, enginePerforming = false, cues = [], clipStates = [];
  const waiters = new Map();
  const state = { playing: false, ready: false, position: 0, duration: 0, buffering: false, underruns: 0, monitoring: false, inputAhead: .03, performing: false };
  const callback = (fn, value) => { try { fn?.(value); } catch (error) { console.error(error); } };
  const emit = () => callback(onState, { ...state });
  const time = value => { state.position = value; callback(onTime, value); };
  const errorMessage = error => error?.message || String(error);
  const clamp = seconds => Math.max(0, Math.min(state.ready && !performing ? state.duration : Infinity,
    Number.isFinite(seconds) ? seconds : 0));

  function settle(value, current = epoch) {
    const resolve = waiters.get(current);
    if (resolve) { waiters.delete(current); resolve(value); }
  }
  const audible = () => mode === 'play' || mode === 'grain';
  const ahead = () => inputEnabled ? liveAhead : PLAY_AHEAD;
  function reset(active = false) {
    sent = consumed = sentBlocks = consumedBlocks = 0; eof = false; primed = false; progressAt = null; clipStates = [];
    node?.port.postMessage({ type: 'reset', epoch, sampleRate: sourceRate,
      position: target * sourceRate, active, reportFrames: inputEnabled ? 128 : 512 });
  }
  // A stopped transport becomes monitor mode while live input is on.
  function invalidate(nextMode, seconds = state.position, monitor = true) {
    for (const resolve of waiters.values()) resolve(false);
    waiters.clear();
    epoch++; mode = nextMode === 'idle' && monitor && inputEnabled ? 'monitor' : nextMode; target = clamp(seconds);
    state.playing = mode === 'play';
    state.buffering = audible();
    state.monitoring = mode === 'monitor';
    time(target); reset(); emit();
    return epoch;
  }
  function fail(error, current = epoch) {
    if (destroyed || current !== epoch) return;
    callback(onError, errorMessage(error));
    settle(false);
    // Stop outright, not into monitor mode: a failing monitor would retry forever.
    invalidate('idle', state.position, false);
    reconciled = epoch;
  }
  function stopWorker(error) {
    worker?.terminate(); worker = undefined; workerPromise = undefined;
    if (boot) { clearTimeout(boot.timer); boot.reject(error); boot = undefined; }
    if (pending) { clearTimeout(pending.timer); pending.reject(error); pending = undefined; }
    engineOpen = false; appliedVersion = -1; state.ready = false; engineProbes = '[]'; enginePerforming = false;
    voicesSentVersion = -1;
  }
  function startWorker() {
    if (workerPromise) return workerPromise;
    workerPromise = new Promise((resolve, reject) => {
      boot = { resolve, reject, timer: setTimeout(() => stopWorker(new Error('Live synth startup timed out; retry to restart')), START_TIMEOUT) };
    });
    const promise = workerPromise;
    try {
      const current = new Worker('/static/live-worker.js'); worker = current;
      const fatal = message => {
        if (worker !== current) return;
        const error = new Error(message);
        stopWorker(error); fail(error);
      };
      current.onerror = event => { event.preventDefault(); fatal(event.message || 'Live synth worker failed'); };
      current.onmessageerror = () => fatal('Cannot decode live synth response');
      current.onmessage = ({ data }) => {
        if (worker !== current) return;
        if (data.type === 'ready') {
          if (boot) { clearTimeout(boot.timer); boot.resolve(); boot = undefined; }
        } else if (data.type === 'fatal') fatal(data.error || 'Live synth failed');
        else if (data.type === 'result' && pending?.id === data.id) {
          const operation = pending; pending = undefined; clearTimeout(operation.timer);
          if (data.status === 200) operation.resolve(data);
          else operation.reject(new Error(data.error || `Live synth request failed (${data.status})`));
        }
      };
    } catch (error) { stopWorker(error); }
    return promise;
  }
  function request(action, payload, current) {
    return new Promise((resolve, reject) => {
      if (!worker || destroyed) { reject(new Error('Live synth is closed')); return; }
      const id = ++nextID;
      pending = { id, resolve, reject, timer: setTimeout(() => stopWorker(new Error('Live synth operation timed out; retry to restart')), REQUEST_TIMEOUT) };
      try { worker.postMessage({ type: 'request', id, epoch: current, action,
        json: typeof payload === 'string' ? payload : JSON.stringify(payload) }); }
      catch (error) { stopWorker(error); }
    });
  }
  // Probe failures are reported but never stop playback. A worker that died
  // meanwhile is a transport failure and propagates.
  async function syncProbes(current) {
    while (engineOpen && probes !== engineProbes && !destroyed) {
      const list = probes, owner = worker;
      try {
        await request('probe', `{"probes":${list}}`, current);
      } catch (error) {
        if (worker !== owner || !worker) throw error;
        if (list === probes) callback(onError, `Oscilloscope probes: ${errorMessage(error)}`);
      }
      if (worker === owner) engineProbes = list;
      if (destroyed || current !== epoch) return;
    }
  }
  function ensureNode() {
    if (nodePromise) return nodePromise;
    const currentContext = context;
    nodePromise = currentContext.audioWorklet.addModule('/static/live-worklet.js').then(() => {
      if (destroyed) return;
      node = new AudioWorkletNode(currentContext, 'pipe-go-doep-live', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      });
      node.port.onmessage = ({ data }) => {
        if (destroyed || data.epoch !== epoch || reconciled !== epoch) return;
        if (data.type === 'overflow') { fail(new Error('Live audio queue overflow')); return; }
        if (data.type !== 'progress') return;
        consumed = Math.max(consumed, data.consumed);
        consumedBlocks = Math.max(consumedBlocks, data.consumedBlocks);
        if (audible()) {
          const at = performance.now();
          // Extrapolate only while the worklet's position moves with the output
          // (not before the first block plays, not while starved), so the
          // audible clock never runs ahead and then jumps back.
          progressAt = { position: data.position, at, running: data.running !== false };
          let clips = null;
          while (clipStates.length && clipStates[0].frame <= data.position) clips = clipStates.shift();
          if (clips) callback(onClips, clips);
          // Live input makes reports frequent; views need at most ~60 a second.
          if (!inputEnabled || at - timeAt >= 15 || data.ended) { timeAt = at; time(data.position / sourceRate); }
          else state.position = data.position / sourceRate;
        }
        if (data.underrun) {
          state.underruns++;
          if (inputEnabled && adaptive && liveAhead < LIVE_AHEAD_MAX) state.inputAhead = liveAhead = Math.min(LIVE_AHEAD_MAX, liveAhead + .01);
        }
        const buffering = audible() && (!primed || !!data.buffering) && !data.ended;
        if (state.buffering !== buffering || data.underrun) { state.buffering = buffering; emit(); }
        if (data.ended) {
          if (mode === 'grain') time(target);
          // The end of the score hands back to live input, if it is on.
          if (inputEnabled && mode === 'play') { invalidate('idle'); kick(); return; }
          mode = 'idle'; state.playing = false; state.buffering = false; emit();
        } else if (mode !== 'idle' && !eof && sent - consumed < sourceRate * (inputEnabled ? liveAhead * .7 : PLAY_REFILL)) kick();
      };
      node.onprocessorerror = () => {
        node?.disconnect(); node = undefined; nodePromise = undefined;
        fail(new Error('Live audio processor failed; retry playback'));
      };
      node.connect(currentContext.destination);
    }).catch(error => { nodePromise = undefined; throw error; });
    return nodePromise;
  }
  // Called directly on the public-method stack, BEFORE any await / worker load.
  function unlock() {
    try {
      if (destroyed) return Promise.resolve(false);
      if (!context) {
        const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioContextClass || !globalThis.isSecureContext) throw new Error('Live audio requires HTTPS or localhost; use rendered WAV playback on LAN HTTP');
        context = new AudioContextClass({ latencyHint: 'interactive' });
        if (!context.audioWorklet) throw new Error('AudioWorklet is unavailable; use rendered WAV playback');
      }
      const current = epoch;
      return Promise.resolve(context.resume()).then(() => true, error => { fail(error, current); return false; });
    } catch (error) { fail(error); return Promise.resolve(false); }
  }
  async function reconcileAndFill() {
    const current = epoch;
    if (!json) throw new Error('Load a project before live playback');
    await Promise.all([startWorker(), ensureNode()]);
    if (destroyed || current !== epoch) return;
    if (reconciled !== current) {
      if (appliedVersion !== projectVersion || !engineOpen) {
        const version = projectVersion;
        const shape = structure;
        if (!engineOpen) enginePerforming = false;
        const result = await request(engineOpen ? 'update' : 'open', json, current);
        // Even stale successful mutations happened in the worker: record them so
        // the next revision updates that engine rather than reopening blindly.
        engineOpen = true; appliedVersion = version; appliedStructure = shape;
        sourceRate = result.sampleRate; totalFrames = result.frames;
        // An edit in live mode keeps the engine's position (rescaled to a new
        // sample rate); a fresh engine starts at 0.
        if (Number.isFinite(result.position)) enginePosition = result.position;
        if (destroyed || current !== epoch) return;
      }
      await syncProbes(current);
      if (destroyed || current !== epoch) return;
      state.duration = totalFrames / sourceRate; state.ready = true;
      if (loop.enabled && Math.round(loop.end * sourceRate) <= Math.round(loop.start * sourceRate)) {
        throw new Error('Loop must span at least one project sample frame');
      }
      target = clamp(target);
      if (!performing && mode === 'play' && loop.enabled && loop.end > loop.start &&
          (target < loop.start || target >= Math.min(loop.end, state.duration))) target = Math.min(loop.start, state.duration);
      // In live cue mode a seek restarts every track on the song, so pausing,
      // resuming and edits carry on from the engine's position instead.
      if (performing && enginePerforming && Math.abs(target * sourceRate - enginePosition) < sourceRate / 2) target = enginePosition / sourceRate;
      else {
        // Live mode may run past the song, but the engine seeks within it.
        const result = await request('seek', { frame: Math.min(totalFrames, Math.round(target * sourceRate)) }, current);
        if (destroyed || current !== epoch) return;
        enginePosition = result.position;
        target = enginePosition / sourceRate;
      }
      grainEnd = Math.min(totalFrames, enginePosition + Math.round(sourceRate * .08));
      reset(); reconciled = current; time(target); emit();
      if (mode === 'idle') { state.buffering = false; settle(true); emit(); return; }
      if (mode === 'monitor') { state.buffering = false; emit(); }
    }
    // Live parameter changes keep oscillator/envelope/delay history and the Go
    // engine's control ramps. Coalesce again after each synchronous bridge call:
    // no new PCM is read for a superseded knob update.
    while (appliedVersion !== projectVersion && !destroyed && current === epoch) {
      const version = projectVersion, shape = structure;
      const result = await request('update', json, current);
      appliedVersion = version; appliedStructure = shape;
      sourceRate = result.sampleRate; totalFrames = result.frames;
      if (destroyed || current !== epoch) return;
      state.duration = totalFrames / sourceRate;
    }
    await syncProbes(current);
    if (destroyed || current !== epoch || mode === 'idle' || eof) return;
    while (!destroyed && current === epoch && sent - consumed < Math.ceil(sourceRate * ahead()) && sentBlocks - consumedBlocks < 24 && !eof) {
      if (appliedVersion !== projectVersion || probes !== engineProbes) { requested = true; return; }
      const free = mode === 'monitor';
      const looping = !performing && mode === 'play' && loop.enabled && loop.start < state.duration;
      const end = free || (performing && mode === 'play') ? Infinity : mode === 'grain' ? grainEnd : looping ? Math.min(totalFrames, Math.round(loop.end * sourceRate)) : totalFrames;
      if (enginePosition >= end) {
        if (looping) {
          const result = await request('seek', { frame: Math.round(loop.start * sourceRate) }, current);
          if (current !== epoch || destroyed) return;
          enginePosition = result.position;
        } else {
          eof = true; node.port.postMessage({ type: 'eof', epoch: current }); break;
        }
      }
      const count = Math.min(inputEnabled ? LIVE_BLOCK : PLAY_BLOCK, Math.ceil(sourceRate * ahead() - (sent - consumed)), end - enginePosition);
      if (count <= 0) break;
      const payload = { frames: count };
      if (free) payload.free = true;
      if (voices && voicesVersion !== voicesSentVersion) {
        payload.voices = voices; voicesSentVersion = voicesVersion;
        voices = Object.fromEntries(Object.entries(voices).map(([track, voice]) => [track, { ...voice, retrigger: false }]));
      }
      const sentCues = performing && !free ? cues.splice(0) : [];
      if (performing !== enginePerforming) payload.perform = performing;
      if (sentCues.length) payload.cues = sentCues;
      const result = await request('read', payload, current);
      if ('perform' in payload) enginePerforming = payload.perform;
      if (current !== epoch || destroyed) return;
      if (!free) {
        const clips = { performing: !!result.performing, clips: Array.isArray(result.clips) ? result.clips : [], frame: result.position + result.frames, sampleRate: sourceRate };
        if (clipStates.length < 64) clipStates.push(clips); else clipStates[clipStates.length - 1] = clips;
      }
      if (!(result.body instanceof Float32Array) || result.body.length !== result.frames * 2 || result.frames < 0 || result.frames > count) throw new Error('Invalid live PCM block');
      if (!result.frames) {
        eof = true; node.port.postMessage({ type: 'eof', epoch: current }); break;
      }
      // Free blocks do not move the score: number them on their own clock so
      // the worklet sees one continuous stream.
      if (free) { result.position = freeFrames; freeFrames += result.frames; }
      else enginePosition = result.position + result.frames;
      sent += result.frames; sentBlocks++;
      if (onProbe && result.probe instanceof Float32Array && Array.isArray(result.channels) &&
          result.probe.length === result.frames * result.channels.length) {
        callback(onProbe, { position: result.position, frames: result.frames, sampleRate: sourceRate,
          channels: result.channels, unresolved: Array.isArray(result.unresolved) ? result.unresolved : [],
          data: result.probe });
      }
      node.port.postMessage({ type: 'block', epoch: current, position: result.position,
        fadeOut: enginePosition >= end, body: result.body }, [result.body.buffer]);
    }
    if (current === epoch && !destroyed) {
      if (!primed) { primed = true; node.port.postMessage({ type: 'start', epoch: current }); }
      settle(true);
    }
  }
  function kick() {
    if (destroyed || !context) return;
    requested = true;
    if (running) return;
    running = true;
    // There is only one worker request in flight. New gestures invalidate old
    // results immediately; this loop then reconciles only the newest intent.
    void (async () => {
      try {
        while (requested && !destroyed) {
          requested = false;
          const current = epoch;
          try { await reconcileAndFill(); } catch (error) { fail(error, current); }
        }
      } finally { running = false; }
    })();
  }
  function operation(nextMode, seconds, resumeContext = false) {
    if (destroyed) return Promise.resolve(false);
    const current = invalidate(nextMode, seconds);
    const resumed = resumeContext ? unlock() : Promise.resolve(true);
    if (!context) { state.buffering = false; emit(); return resumed.then(ok => ok && current === epoch); }
    const done = new Promise(resolve => waiters.set(current, resolve));
    // unlock may fail synchronously and supersede the operation.
    if (current !== epoch) settle(false, current);
    else kick();
    return Promise.all([resumed, done]).then(([a, b]) => a && b);
  }

  return {
    setProject(project) {
      if (destroyed) return;
      try {
        const snapshot = JSON.stringify(project);
        if (!snapshot || typeof project !== 'object' || project === null) throw new Error('Project must be a JSON object');
        if (new TextEncoder().encode(snapshot).byteLength > MAX_JSON_BYTES) throw new Error('Workbench limit: 2097152 JSON bytes');
        if (snapshot === json) return;
        const shape = structureOf(JSON.parse(snapshot));
        const preview = (mode === 'play' || mode === 'monitor') && reconciled === epoch && engineOpen && shape === appliedStructure;
        json = snapshot; structure = shape; projectVersion++;
        if (!preview) invalidate(mode);
        if (context) kick();
      } catch (error) { fail(error); }
    },
    play(seconds) { return operation('play', seconds === undefined ? state.position : seconds, true); },
    pause() {
      if (destroyed) return;
      invalidate('idle'); if (context) kick();
    },
    stop() {
      if (destroyed) return;
      invalidate('idle', 0); if (context) kick();
    },
    seek(seconds) { return operation(mode === 'play' ? 'play' : 'idle', seconds); },
    scrub(seconds) { return operation('grain', seconds, true); },
    endScrub(seconds, resume) { return operation(resume ? 'play' : 'idle', seconds, !!resume); },
    // [{channel, node, port, direction} | {channel, bus}], at most 5; [] clears.
    setProbes(list) {
      if (destroyed) return;
      if (!Array.isArray(list) || list.some(probe => !probe || typeof probe !== 'object')) {
        callback(onError, 'Oscilloscope probes must be a list of objects'); return;
      }
      const next = JSON.stringify(list);
      if (next === probes) return;
      probes = next;
      if (engineOpen && context) kick();
    },
    setLoop(value) {
      if (destroyed) return;
      let next;
      if (!value || !Number.isFinite(value.start) || !Number.isFinite(value.end) || value.start < 0 || value.end <= value.start) {
        if (value?.enabled === false) next = { enabled: false, start: 0, end: 0 };
        else { callback(onError, 'Loop needs a finite start and an end after its start'); return; }
      } else next = { enabled: !!value.enabled, start: value.start, end: value.end };
      // A sub-frame region would make the refill loop unable to advance.
      if (next.enabled && next.end - next.start < 1 / sourceRate) {
        callback(onError, 'Loop must span at least one sample frame'); return;
      }
      if ((!loop.enabled && !next.enabled) || (loop.enabled === next.enabled && loop.start === next.start && loop.end === next.end)) return;
      loop = next;
      invalidate(mode); if (context) kick();
    },
    // Live keyboard input. enabled: the patch keeps running while the transport
    // is stopped (monitor mode). ahead: queued audio in seconds while enabled;
    // with adaptive it is the starting size and grows after each underrun.
    // Call from the enabling gesture so the AudioContext may start.
    setInput({ enabled, ahead: queue, adaptive: grow } = {}) {
      if (destroyed) return Promise.resolve(false);
      if (grow !== undefined) adaptive = !!grow;
      if (Number.isFinite(queue)) liveAhead = Math.max(LIVE_AHEAD_MIN, Math.min(LIVE_AHEAD_MAX, queue));
      state.inputAhead = liveAhead; emit();
      const next = !!enabled;
      if (next === inputEnabled) return next ? this.wake() : Promise.resolve(true);
      inputEnabled = next;
      node?.port.postMessage({ type: 'config', reportFrames: next ? 128 : 512 });
      if (mode === 'monitor' && !next) { invalidate('idle'); if (context) kick(); return Promise.resolve(true); }
      if (mode === 'idle' && next) return operation('idle', state.position, true);
      // Playing or scrubbing: only the queue size changes.
      if (context) kick();
      return Promise.resolve(true);
    },
    // Restart monitor mode after an error or a suspended context; call from a
    // key or pointer gesture.
    wake() {
      if (destroyed || !inputEnabled) return Promise.resolve(false);
      if (mode === 'idle') return operation('idle', state.position, true);
      return context?.state === 'running' ? Promise.resolve(true) : unlock();
    },
    // {track: {mute, active, note, velocity, retrigger}}; null or {} releases all.
    setVoices(next) {
      if (destroyed) return;
      const merged = {};
      for (const [track, voice] of Object.entries(next || {})) {
        merged[track] = { mute: !!voice.mute, active: !!voice.active, note: Number(voice.note) || 0,
          velocity: Math.max(0, Math.min(1, Number(voice.velocity) || 0)),
          retrigger: !!voice.retrigger || (voicesVersion !== voicesSentVersion && !!voices?.[track]?.retrigger) };
      }
      voices = merged; voicesVersion++;
      if (context && mode !== 'idle') kick();
    },
    // Live cue mode: on plays clips instead of the song (entering keeps every
    // track on its song order); off returns to the song. Takes effect on the
    // next block read.
    setPerformance(on) {
      if (destroyed) return;
      performing = !!on; state.performing = performing;
      if (!performing) cues = [];
      emit();
      if (context && mode !== 'idle') kick();
    },
    // [{track, pattern, transpose} | {track, entry} | {track, stop: true}], each
    // with optional quantize ("pattern", "now", "1".."16"). Sent with the next
    // read while playing; queued while stopped.
    cue(list) {
      if (destroyed) return;
      if (!performing) { callback(onError, 'Turn on live mode before cueing clips'); return; }
      // Only the latest cue per track matters (the engine replaces pending
      // cues too), which also keeps a long-stopped queue within MaxCues.
      for (const item of list) {
        cues = cues.filter(cue => cue?.track !== item?.track);
        cues.push(item);
      }
      if (context && mode !== 'idle') kick();
    },
    // Transport seconds being heard at performance.now() time `at` (play mode),
    // allowing for the output latency; otherwise the current position.
    audibleTime(at = performance.now()) {
      if (mode !== 'play' || !progressAt) return state.position;
      const latency = (context?.outputLatency || 0) + (context?.baseLatency || 0);
      const elapsed = progressAt.running ? (at - progressAt.at) / 1000 : 0;
      return Math.max(0, progressAt.position / sourceRate + elapsed - latency);
    },
    destroy() {
      if (destroyed) return;
      invalidate('idle'); destroyed = true;
      stopWorker(new Error('Live transport destroyed'));
      if (node) { node.port.onmessage = null; node.port.close(); node.disconnect(); node = undefined; }
      if (context) { void context.close().catch(() => {}); context = undefined; }
      state.ready = false; emit();
    },
    get state() { return { ...state }; },
  };
}
