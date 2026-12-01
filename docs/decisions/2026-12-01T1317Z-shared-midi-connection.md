# 2026-12-01T13:17:00Z — One shared Web MIDI connection

Status: accepted. Revises the MIDI connection of
[2026-12-01T00:40:31Z](2026-12-01T004031Z-live-keyboard-input.md) and the
"MIDI learn listens only after Connect MIDI" consequence of
[2026-12-01T11:55:00Z](2026-12-01T1155Z-rack-patching-aids-and-midi-map.md).

## Context

The owner found that MIDI learn did nothing until **Connect MIDI** was pressed,
and that pressing it also turned on Play live, which mutes the chosen track's
score and switches the transport to monitor mode. Web MIDI access lived inside
the live input strip, and CCs reached the MIDI mapper only through it. There was
no device list, every page load needed the button again, and a refused
permission showed only a one-off status message.

## Decision

- **One connection per page, in `midi-access.js`.** The live input strip and the
  MIDI mapper both use it: the strip plays notes, the mapper takes CCs
  directly. Popped-out pane and module windows run in the page's realm, so they
  share it; access is always requested through the main window's `navigator`
  so it lives as long as the page, not a popup.
- **Requested on demand, from the click.** Connect MIDI, turning on MIDI learn
  and arming a control for learn call `requestMIDIAccess({sysex: false})`
  synchronously in the event handler, so browsers that want user activation
  have it; concurrent requests share one promise. Nothing is requested on load
  unless the Permissions API reports `midi` as `granted`, in which case the
  page reconnects silently (no prompt is possible then). Browsers that throw on
  the query, or lack it, stay idle until asked. Permission changes are followed
  (granted later → connect; revoked → stop listening, show "blocked").
- **No Play-live side effect.** Connecting never ticks Play live. Notes, bend
  and sustain are ignored while it is off (the first note says how to hear
  it); MIDI learn and mapped CCs work either way.
- **Per-device enable and hot-plug.** Every input is listed with a switch.
  `statechange` re-attaches handlers, so plugged-in devices are heard at once
  and replugged ones are reopened. A switched-off device is closed (freeing it
  for other applications); the choice is stored in `localStorage` by port id,
  a per-browser convenience that never enters the project.
- **Explicit states.** idle, requesting, connected, denied
  (`NotAllowedError`/`SecurityError`), error, unsupported (no
  `requestMIDIAccess`, i.e. Safari or an insecure page), each with a button
  label and a status line saying how to fix it. The texts are a pure function
  (`describeMidi`) so they are tested with `node --test`.

## Consequences

- When the click happens in a popped-out window, the browser's permission
  prompt appears in the main window; the status line says so.
- Firefox's per-site MIDI permission flow and Chrome's prompt both work through
  the same request; Safari keeps the computer keys only.
- Device choice is per browser, not per project; device ids are whatever the
  browser reports, so a device that changes id (another USB port on some
  systems) comes back enabled.
- Still no MIDI output, sysex, per-device channel filters for notes, or
  soft-takeover. Recording automation from CCs is the next step.
