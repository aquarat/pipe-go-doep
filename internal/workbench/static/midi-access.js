// One Web MIDI connection for the whole workbench, shared by the live input
// strip (notes) and the MIDI mapper (CCs, MIDI learn), including when their
// panes are popped out into other windows: those run in this page's realm, so
// they use this object too. No DOM, so it runs under node --test.
//
// Access is requested only on an explicit action (Connect MIDI, MIDI learn),
// called synchronously from the click so browsers that want user activation
// get it. On load, restore() reconnects without a prompt only when the
// Permissions API says MIDI is already granted. Sysex is never requested.

const STORAGE_KEY = 'pipe-go-doep.midi.disabled';
const DENIED = new Set(['SecurityError', 'NotAllowedError']);

// A device's key for the enable list: the port id (stable per device in
// Chrome and Firefox), else its name.
const portKey = port => String(port?.id || port?.name || '');

/**
 * The text the UI shows for a state from createMidiAccess().state:
 * {label} for the Connect MIDI button, {text} for the status line, and
 * {tone} ('', 'ok', 'warn', 'error').
 */
export function describeMidi({ status, error = '', inputs = [], secure = true }) {
  const live = inputs.filter(i => i.connected), on = live.filter(i => i.enabled);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  switch (status) {
    case 'unsupported': return { label: 'MIDI unavailable', tone: 'error', text: secure
      ? 'This browser has no Web MIDI (Safari does not support it). Use the computer keys, or Chrome, Edge or Firefox.'
      : 'Web MIDI needs a secure page (HTTPS or localhost). Use the computer keys, or open the workbench over HTTPS.' };
    case 'requesting': return { label: 'MIDI…', tone: '', text: 'Asking the browser for MIDI access: answer its permission prompt (in the main window if this pane is popped out).' };
    case 'denied': return { label: 'MIDI blocked', tone: 'error', text: 'MIDI permission denied. Allow MIDI for this site in the browser\'s site settings (the icon left of the address bar), then press Connect MIDI again.' };
    case 'error': return { label: 'MIDI error', tone: 'error', text: `MIDI access failed: ${error || 'unknown error'}. Press Connect MIDI to try again.` };
    case 'connected': {
      const off = live.length - on.length;
      const label = !live.length ? 'MIDI: no devices' : !on.length ? 'MIDI: all off'
        : on.length === 1 ? `MIDI: ${on[0].name}` : `MIDI: ${on.length} devices`;
      const text = !live.length ? 'MIDI connected, no inputs. Plug a device in; it is picked up automatically.'
        : `${plural(on.length, 'input')} connected` + (off ? `, ${off} switched off` : '') + '.';
      return { label, tone: on.length ? 'ok' : 'warn', text };
    }
    default: return { label: 'Connect MIDI', tone: '', text: 'MIDI is off. Connect MIDI or MIDI learn asks the browser for access.' };
  }
}

/**
 * navigator: the page's navigator (requestMIDIAccess, permissions). storage:
 * optional localStorage-like object for the per-device enable list.
 * secure: window.isSecureContext, for the "no Web MIDI" explanation.
 */
export function createMidiAccess({ navigator: nav = globalThis.navigator, storage = null, secure = true } = {}) {
  const supported = typeof nav?.requestMIDIAccess === 'function';
  let status = supported ? 'idle' : 'unsupported', error = '', access = null, pending = null, permission = null;
  const listeners = new Set(), receivers = new Set(), handlers = new Map(); // port key -> {port, handler}
  let disabled = new Set();
  try { disabled = new Set(JSON.parse(storage?.getItem(STORAGE_KEY) || '[]')); } catch { /* No saved choices. */ }

  const ports = () => access?.inputs ? [...access.inputs.values()] : [];
  const state = () => ({
    status, error, secure,
    inputs: ports().map(port => ({ id: portKey(port), name: port.name || 'MIDI input', manufacturer: port.manufacturer || '',
      connected: port.state !== 'disconnected', enabled: !disabled.has(portKey(port)) })),
  });
  const emit = () => { const snapshot = state(); for (const fn of [...listeners]) fn(snapshot); };
  const set = (next, message = '') => { status = next; error = message; };

  // Listen to every connected, enabled input; let go of the others (closing
  // frees the device for other applications).
  function attach() {
    const seen = new Set();
    for (const port of ports()) {
      const key = portKey(port); seen.add(key);
      const want = port.state !== 'disconnected' && !disabled.has(key);
      const held = handlers.get(key);
      if (want && (!held || held.port !== port || port.onmidimessage !== held.handler)) {
        const handler = event => { if (!disabled.has(key)) for (const fn of [...receivers]) fn(event.data, port); };
        port.onmidimessage = handler; // Assigning opens the port.
        handlers.set(key, { port, handler });
      } else if (!want && held) release(key);
    }
    for (const key of [...handlers.keys()]) if (!seen.has(key)) release(key);
  }
  function release(key) {
    const { port, handler } = handlers.get(key);
    handlers.delete(key);
    if (port.onmidimessage === handler) port.onmidimessage = null;
    if (port.state !== 'disconnected') try { port.close?.()?.catch?.(() => {}); } catch { /* Already closed. */ }
  }
  function drop() {
    for (const key of [...handlers.keys()]) release(key);
    if (access) access.onstatechange = null;
    access = null;
  }

  function request() {
    if (access) return Promise.resolve(true);
    if (pending) return pending;
    if (!supported) { emit(); return Promise.resolve(false); }
    let promise;
    // Called synchronously from the user's click, before any await.
    try { promise = Promise.resolve(nav.requestMIDIAccess({ sysex: false })); } catch (e) { promise = Promise.reject(e); }
    set('requesting'); emit();
    pending = promise.then(granted => {
      pending = null;
      access = granted; set('connected');
      // Hot-plug: a device appearing, disappearing or reappearing.
      access.onstatechange = () => { attach(); emit(); };
      attach(); emit();
      return true;
    }, e => {
      pending = null;
      if (DENIED.has(e?.name)) set('denied'); else set('error', e?.message || String(e));
      emit();
      return false;
    });
    return pending;
  }

  return {
    supported,
    get state() { return state(); },
    get connected() { return !!access; },
    /** Ask for access (no-op once connected). Resolves true when connected. */
    request,
    /**
     * Reconnect on load if MIDI permission is already granted; never prompts.
     * Browsers without a 'midi' permission query (or any Permissions API)
     * stay idle until the user asks. Also follows later permission changes.
     */
    async restore() {
      if (!supported || typeof nav.permissions?.query !== 'function') return false;
      try { permission = await nav.permissions.query({ name: 'midi', sysex: false }); } catch { return false; }
      if (!permission) return false;
      const follow = () => {
        if (permission.state === 'granted' && !access) void request();
        // Revoked in site settings: stop listening and say so.
        else if (permission.state === 'denied' && !pending) { drop(); set('denied'); emit(); }
      };
      permission.onchange = follow;
      if (permission.state === 'denied') { set('denied'); emit(); return false; }
      return permission.state === 'granted' ? request() : false;
    },
    /** Switch one input on or off (by id from state.inputs); remembered per browser. */
    setEnabled(id, on) {
      if (on) disabled.delete(id); else disabled.add(id);
      try { storage?.setItem(STORAGE_KEY, JSON.stringify([...disabled])); } catch { /* Not remembered. */ }
      attach(); emit();
    },
    /** fn(state) on every change; returns an unsubscribe function. */
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** fn(data, port) for every message from an enabled input; returns an unsubscribe function. */
    onMessage(fn) { receivers.add(fn); return () => receivers.delete(fn); },
    destroy() { drop(); if (permission) permission.onchange = null; listeners.clear(); receivers.clear(); },
  };
}
