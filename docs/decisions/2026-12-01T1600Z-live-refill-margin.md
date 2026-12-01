# 2026-12-01T16:00Z — Smaller, earlier live refill reads

Status: accepted. Amends the read sizes in the live transport
([2026-11-21T20:25:31Z](2026-11-21T202531Z-live-browser-transport.md)).

## Context

The release test that plays each bundled example for about 2.2 s and expects no
underruns failed now and then on a loaded host. Measured with interleaved runs
(host load 2.3–8): the release candidate underran in 18 of 87 runs, the version
then live in 2 of 84. Per-read timing showed the cause. Playback refilled only
when the queue fell below 55 ms (about 47 ms after report granularity) and the
first refill read was 2048 frames (46 ms of audio), so every refill read had to
run at real time or better. The scheduler often puts the worker on an efficiency
core, where the engine runs at about 2× real time, and every underrun lined up
with one slow read: the first checkpoint save (1.5 MB of delay state) or the first
Go garbage collection.

## Decision

Playback reads at most 1024 frames and refills below 75 ms. The 100 ms target and
the worklet's 120 ms ceiling are unchanged, so edits still reach the speakers
within about 100 ms. A refill read now has about 65–75 ms to compute 23 ms.

## Consequences

- 0 underruns in 102 runs, including runs with the browser pinned to efficiency
  cores; the lowest queue level went from a median of 14–25 ms to 57 ms.
- About 1.6 times as many worker reads (140 instead of 88 in 2.2 s).
- Not done: raising the Go GC target or moving checkpoint saves to quiet moments.
  Either would shrink the spikes, but the margin makes them harmless.
