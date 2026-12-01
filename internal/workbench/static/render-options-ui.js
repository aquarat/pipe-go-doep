import { renderOptions } from './track-mix.js';

// The "Render options" popover next to Render audio. current() turns it into
// engine RenderOptions: the transport's loop range (beats) when "Loop range
// only" is ticked, repeats, and the transport's mute/solo when "Apply track
// mutes" is ticked. Options are not saved: each session renders the whole song.
export function createRenderOptionsUI(root, { transport, onStems }) {
  const find = id => root.querySelector('#' + id);
  const panel = find('render-options'), range = find('render-range'), repeats = find('render-repeats');
  const mutes = find('render-mutes'), rangeText = find('render-range-beats'), mutesText = find('render-mutes-list');
  function refresh() {
    const loop = transport.loopBeats(), muted = transport.mutedTracks();
    rangeText.value = `beats ${loop.start}–${loop.end}`;
    mutesText.value = muted.length ? `(${muted.join(', ')})` : '(none muted)';
  }
  panel.addEventListener('toggle', () => { if (panel.open) refresh(); });
  find('render-stems').addEventListener('click', () => onStems());
  return {
    current() {
      refresh();
      return renderOptions({ range: range.checked ? transport.loopBeats() : null, repeats: Number(repeats.value),
        mute: mutes.checked ? transport.mutedTracks() : [] });
    },
    setBusy(busy) { find('render-stems').disabled = busy; },
  };
}
