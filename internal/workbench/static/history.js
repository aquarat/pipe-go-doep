// Undo/redo history of whole-project snapshots (JSON strings, so later
// in-place edits can never change a stored state). Bounded by entry count and
// by total characters; the oldest entries go first. No DOM.
//
// record() is called after every project change with the new state. Changes
// sharing a `coalesce` key within `window` ms (knob arrow presses, nudges)
// merge into one entry, so undo returns to before the whole gesture.

export function createHistory({ limit = 200, maxChars = 16 * 1024 * 1024, window = 1200 } = {}) {
  let past = [], future = [], present = null, last = null;
  const size = entries => entries.reduce((sum, entry) => sum + entry.snapshot.length, 0);
  function trim() {
    let chars = size(past) + size(future) + (present?.length || 0);
    while (past.length && (past.length > limit || chars > maxChars)) chars -= past.shift().snapshot.length;
  }
  return {
    // A new baseline (project opened): no undo or redo.
    reset(snapshot) { past = []; future = []; present = snapshot ?? null; last = null; },
    // Returns true when a new undo entry was made or merged.
    record(snapshot, { label = 'Edit', coalesce = null, now = Date.now() } = {}) {
      if (snapshot === present) return false;
      if (present === null) { present = snapshot; return false; }
      const merge = coalesce && last && last.coalesce === coalesce && now - last.at <= window && past.length && !future.length;
      if (!merge) past.push({ snapshot: present, label });
      present = snapshot; future = [];
      last = coalesce ? { coalesce, at: now } : null;
      trim();
      return true;
    },
    // Each returns {snapshot, label} to restore, or null.
    undo() {
      const entry = past.pop();
      if (!entry) return null;
      future.push({ snapshot: present, label: entry.label });
      present = entry.snapshot; last = null;
      return entry;
    },
    redo() {
      const entry = future.pop();
      if (!entry) return null;
      past.push({ snapshot: present, label: entry.label });
      present = entry.snapshot; last = null;
      return entry;
    },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    get undoLabel() { return past.at(-1)?.label ?? ''; },
    get redoLabel() { return future.at(-1)?.label ?? ''; },
    get length() { return past.length; },
    get present() { return present; },
  };
}
