// Track mute/solo and render options: pure helpers shared by the transport,
// the render controls and node tests. Mutes are browser view state, never part
// of the score.

export const trackIDs = project => (Array.isArray(project?.tracks) ? project.tracks : [])
  .map(track => track?.id).filter(id => typeof id === 'string' && id);

// Saved {mute, solo} restricted to the project's tracks, without duplicates.
export function normalizeMix(saved, ids) {
  const known = new Set(ids), pick = list => ids.filter(id => known.has(id) && Array.isArray(list) && list.includes(id));
  return { mute: pick(saved?.mute), solo: pick(saved?.solo) };
}

// Like the M8: while any track is soloed, every track that is not soloed is
// muted. A track that is both muted and soloed stays muted.
export function effectiveMutes(ids, mix) {
  const mute = new Set(mix?.mute || []), solo = new Set(mix?.solo || []);
  return ids.filter(id => mute.has(id) || (solo.size > 0 && !solo.has(id)));
}

// Live input voices with the user's mutes merged in: a muted track's score is
// silent, but a key played live on it still sounds (Voice.mute only silences
// score notes). A muted track with no live voice gets {mute: true, active: false}.
export function mergeVoices(voices, muted) {
  const out = {};
  for (const [track, voice] of Object.entries(voices || {})) out[track] = { ...voice };
  for (const track of muted || []) {
    out[track] = { active: false, note: 0, velocity: 0, retrigger: false, ...out[track], mute: true };
  }
  return out;
}

// Engine RenderOptions from the render controls. range: {start, end} in beats
// or null for the whole score. Default fields are left out so a plain render
// sends {} and stays byte-identical to the score's normal WAV.
export function renderOptions({ range = null, repeats = 1, mute = [] } = {}) {
  const options = {};
  if (mute.length) options.mute = [...mute];
  if (range) {
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end <= range.start) {
      throw new Error('Render range needs a start beat before its end beat');
    }
    if (range.start > 0) options.start_beat = range.start;
    options.end_beat = range.end;
  }
  const count = Math.round(Number(repeats));
  if (!Number.isFinite(count) || count < 1 || count > 256) throw new Error('Repeats must be 1 to 256');
  if (count > 1) options.repeats = count;
  return options;
}

// True when the WAV's time 0 is the score's beat 0 and it lasts the whole
// score, so the transport can play it in sync with the score view.
export const keepsTimeline = options => !('start_beat' in options) && !('end_beat' in options) && !('repeats' in options);

// One render per track that is not muted, each with every other track muted.
export function stemRenders(ids, options) {
  const muted = new Set(options.mute || []);
  return ids.filter(id => !muted.has(id)).map(track => ({ track, options: { ...options, mute: ids.filter(id => id !== track) } }));
}

// "melody, bass muted" for labelling a render made with mutes; '' for none.
export function mutedNote(muted) {
  if (!muted?.length) return '';
  const shown = muted.slice(0, 3).join(', ');
  return `${shown}${muted.length > 3 ? ` +${muted.length - 3}` : ''} muted`;
}

// Download name suffix describing the options, e.g. "-beats-4-8-x2-muted".
export function renderSuffix(options) {
  let suffix = '';
  if ('end_beat' in options) suffix += `-beats-${options.start_beat || 0}-${options.end_beat}`;
  if (options.repeats > 1) suffix += `-x${options.repeats}`;
  if (options.mute?.length) suffix += '-muted';
  return suffix.replace(/\./g, '_');
}

