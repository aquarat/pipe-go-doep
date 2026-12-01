import test from 'node:test';
import assert from 'node:assert/strict';
import { trackIDs, normalizeMix, effectiveMutes, mergeVoices, renderOptions, keepsTimeline, stemRenders, renderSuffix } from './track-mix.js';

const ids = ['lead', 'bass', 'drums'];

test('track ids and saved mixes follow the project', () => {
  assert.deepEqual(trackIDs({ tracks: [{ id: 'lead' }, {}, { id: 'bass' }] }), ['lead', 'bass']);
  assert.deepEqual(trackIDs({}), []);
  assert.deepEqual(normalizeMix({ mute: ['bass', 'gone', 'bass'], solo: 'lead' }, ids), { mute: ['bass'], solo: [] });
  assert.deepEqual(normalizeMix(undefined, ids), { mute: [], solo: [] });
});

test('solo mutes every other track; mute wins over solo', () => {
  assert.deepEqual(effectiveMutes(ids, { mute: [], solo: [] }), []);
  assert.deepEqual(effectiveMutes(ids, { mute: ['bass'], solo: [] }), ['bass']);
  assert.deepEqual(effectiveMutes(ids, { mute: [], solo: ['lead'] }), ['bass', 'drums']);
  assert.deepEqual(effectiveMutes(ids, { mute: [], solo: ['lead', 'drums'] }), ['bass']);
  assert.deepEqual(effectiveMutes(ids, { mute: ['lead'], solo: ['lead'] }), ['lead', 'bass', 'drums']);
});

test('mutes merge with live input voices without silencing live keys', () => {
  const input = { lead: { mute: true, active: true, note: 60, velocity: .8, retrigger: true } };
  assert.deepEqual(mergeVoices(input, []), input);
  const merged = mergeVoices(input, ['lead', 'bass']);
  assert.deepEqual(merged.lead, input.lead); // the played note keeps sounding
  assert.deepEqual(merged.bass, { mute: true, active: false, note: 0, velocity: 0, retrigger: false });
  // Unmuting a live-played track leaves the live input's own mute in place.
  assert.equal(mergeVoices(input, []).lead.mute, true);
  assert.deepEqual(mergeVoices({ bass: { mute: false, active: true, note: 40, velocity: 1 } }, ['bass']).bass,
    { mute: true, active: true, note: 40, velocity: 1, retrigger: false });
  assert.notEqual(mergeVoices(input, []).lead, input.lead); // copies
  assert.deepEqual(mergeVoices(null, null), {});
});

test('render options leave defaults out', () => {
  assert.deepEqual(renderOptions(), {});
  assert.ok(keepsTimeline(renderOptions({ mute: ['bass'] })));
  assert.deepEqual(renderOptions({ range: { start: 0, end: 4 }, repeats: 2, mute: ['bass'] }), { mute: ['bass'], end_beat: 4, repeats: 2 });
  assert.deepEqual(renderOptions({ range: { start: 2.5, end: 4 } }), { start_beat: 2.5, end_beat: 4 });
  assert.ok(!keepsTimeline({ repeats: 2 }) && !keepsTimeline({ end_beat: 4 }));
  assert.throws(() => renderOptions({ range: { start: 4, end: 4 } }), /start beat/);
  assert.throws(() => renderOptions({ repeats: 0 }), /Repeats/);
  assert.throws(() => renderOptions({ repeats: 'x' }), /Repeats/);
});

test('stems: one per unmuted track, every other track muted', () => {
  assert.deepEqual(stemRenders(ids, { repeats: 2, mute: ['drums'] }), [
    { track: 'lead', options: { repeats: 2, mute: ['bass', 'drums'] } },
    { track: 'bass', options: { repeats: 2, mute: ['lead', 'drums'] } },
  ]);
  assert.equal(stemRenders(ids, {}).length, 3);
});

test('download names describe the options', () => {
  assert.equal(renderSuffix({}), '');
  assert.equal(renderSuffix({ start_beat: 4, end_beat: 8.5, repeats: 2, mute: ['x'] }), '-beats-4-8_5-x2-muted');
  assert.equal(renderSuffix({ end_beat: 8 }), '-beats-0-8');
});

test('muted renders are labelled', async () => {
  const { mutedNote } = await import('./track-mix.js');
  assert.equal(mutedNote([]), '');
  assert.equal(mutedNote(undefined), '');
  assert.equal(mutedNote(['melody', 'bass']), 'melody, bass muted');
  assert.equal(mutedNote(['a', 'b', 'c', 'd', 'e']), 'a, b, c +2 muted');
});
