// Pure helpers for score tracks: order entries ("chains"), grooves and step
// effects. No DOM; shared by the score view, live input and editors.

/** Pattern name of an order entry ("a1" or {pattern: "a1", transpose: 5}); null if malformed. */
export function orderPattern(entry) {
  if (typeof entry === 'string') return entry;
  return entry && typeof entry === 'object' && typeof entry.pattern === 'string' ? entry.pattern : null;
}

/** Chain transpose of an order entry in semitones; 0 for plain names and malformed values. */
export function orderTranspose(entry) {
  return entry && typeof entry === 'object' && Number.isInteger(entry.transpose) ? entry.transpose : 0;
}

/** Canonical order entry: a plain name unless transposed (what Go writes). */
export function orderEntry(pattern, transpose = 0) {
  return Number.isInteger(transpose) && transpose !== 0 ? { pattern, transpose } : pattern;
}

/** Pattern names of a track's order, in order; malformed entries become null. */
export function orderPatterns(track) {
  return Array.isArray(track?.order) ? track.order.map(orderPattern) : [];
}

/** Readable order entry, e.g. "a1" or "a1 +5". */
export function orderLabel(entry) {
  const name = orderPattern(entry) ?? '?', transpose = orderTranspose(entry);
  return transpose ? `${name} ${transpose > 0 ? '+' : '−'}${Math.abs(transpose)}` : name;
}

const finiteIn = (value, low, high) => typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high;

/**
 * Beat-warp function for a track groove (see docs/score-format.md), matching
 * the Go compiler. Invalid or absent grooves give the identity.
 */
export function grooveWarp(groove) {
  const weights = groove?.weights;
  if (!groove || !finiteIn(groove.grid, 0.001, 64) || !Array.isArray(weights) || weights.length < 1 || weights.length > 16 || !weights.every(w => finiteIn(w, 0.01, 100))) return beat => beat;
  const grid = groove.grid, n = weights.length, cycle = grid * n;
  const mean = weights.reduce((a, b) => a + b, 0) / n;
  const scales = weights.map(w => w / mean), starts = [0];
  for (let i = 0; i < n; i++) starts.push(starts[i] + scales[i] * grid);
  starts[n] = cycle;
  return beat => {
    const cycles = Math.floor(beat / cycle), offset = beat - cycles * cycle;
    const slot = Math.min(n - 1, Math.max(0, Math.trunc(offset / grid)));
    return cycles * cycle + starts[slot] + (offset - slot * grid) * scales[slot];
  };
}

const number = value => Number(Number(value).toFixed(4)).toString();

/**
 * Compact M8-style summary of a step's fx object, e.g. "ARP 0 4 7 · SLD 0.25".
 * Empty string for no effects. Unknown keys are shown so mistakes are visible.
 */
export function fxSummary(fx) {
  if (!fx || typeof fx !== 'object' || Array.isArray(fx)) return '';
  const parts = [];
  const has = key => fx[key] !== undefined && fx[key] !== null;
  if (Array.isArray(fx.arp) && fx.arp.length) parts.push(`ARP ${fx.arp.join(' ')}${has('arp_speed') ? ` /${number(fx.arp_speed)}` : ''}`);
  if (has('slide')) parts.push(`SLD ${number(fx.slide)}`);
  if (has('vibrato_depth')) parts.push(`VIB ${number(fx.vibrato_depth)}${has('vibrato_rate') ? `@${number(fx.vibrato_rate)}Hz` : ''}`);
  if (has('retrigger')) parts.push(`RET ${fx.retrigger}`);
  if (has('delay')) parts.push(`DEL ${number(fx.delay)}`);
  if (has('cut')) parts.push(`CUT ${number(fx.cut)}`);
  if (has('chance')) parts.push(`CHA ${Math.round(Number(fx.chance) * 100)}%`);
  if (has('every')) parts.push(`NTH ${(Number.isInteger(fx.every_offset) ? fx.every_offset : 0) + 1}/${fx.every}`);
  const known = ['arp', 'arp_speed', 'slide', 'vibrato_depth', 'vibrato_rate', 'retrigger', 'delay', 'cut', 'chance', 'every', 'every_offset'];
  for (const key of Object.keys(fx)) if (!known.includes(key)) parts.push(`${key}?`);
  return parts.join(' · ');
}
