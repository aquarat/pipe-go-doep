package engine

import (
	"context"
	"fmt"
	"math"
)

// Voice is live keyboard state for every sequence node bound to one track.
// Live input is monophonic per track, like the score.
type Voice struct {
	// Mute silences the track's own score notes.
	Mute bool `json:"mute"`
	// Active means a live note is held (gate high).
	Active bool `json:"active"`
	// Note is a MIDI note number, fractional when pitch bend is applied. It is
	// played as is: track transpose applies to written score notes only.
	Note float64 `json:"note"`
	// Velocity is 0..1.
	Velocity float64 `json:"velocity"`
	// Retrigger marks a note-on since the last voice update. It pulses the
	// sequence trigger output once. A retrigger with Active false is a note
	// pressed and released between updates: it still sounds for MinLiveGate.
	Retrigger bool `json:"retrigger"`
}

// MaxVoices bounds one SetVoices call; there is at most one voice per track.
const MaxVoices = 32

// MinLiveGate is the shortest gate a live note produces, in seconds.
const MinLiveGate = 0.01

// ValidateVoices checks a voice map without applying it.
func ValidateVoices(voices map[string]Voice) error {
	if len(voices) > MaxVoices {
		return fmt.Errorf("at most %d live voices", MaxVoices)
	}
	for track, v := range voices {
		if !finite(v.Note) || v.Note < -12 || v.Note > 139 {
			return fmt.Errorf("live voice %q note must be in -12..139", track)
		}
		if !finite(v.Velocity) || v.Velocity < 0 || v.Velocity > 1 {
			return fmt.Errorf("live voice %q velocity must be in 0..1", track)
		}
	}
	return nil
}

// SetVoices replaces the live voice state. Voices for tracks without a
// sequence node are kept but have no effect. The change applies from the next
// produced frame; Retrigger is consumed by that frame.
func (s *Stream) SetVoices(voices map[string]Voice) error {
	if err := ValidateVoices(voices); err != nil {
		return err
	}
	next := make(map[string]Voice, len(voices))
	for track, v := range voices {
		next[track] = v
	}
	s.voices = next
	s.voicesPending = true
	return nil
}

// Voices returns a copy of the live voice state.
func (s *Stream) Voices() map[string]Voice {
	out := make(map[string]Voice, len(s.voices))
	for track, v := range s.voices {
		out[track] = v
	}
	return out
}

// applyVoices pushes live state into the patch's sequence nodes. It runs before
// each produced block and after any patch replacement, so voices survive seeks
// and updates. Live state makes playback history non-canonical.
func (s *Stream) applyVoices(free bool) {
	live := free
	for i := range s.patch.units {
		if a, ok := s.patch.units[i].module.(*automation); ok {
			a.free = free // monitor mode holds the value at the playhead
		}
		seq, ok := s.patch.units[i].module.(*sequence)
		if !ok {
			continue
		}
		v, has := s.voices[seq.track]
		seq.free = free
		seq.mute = has && v.Mute
		if has && (v.Mute || v.Active || v.Retrigger) {
			live = true
		}
		if !has {
			if seq.liveActive || seq.liveHold > 0 {
				seq.liveActive, seq.liveHold, seq.liveTrigger = false, 0, false
				live = true
			}
			continue
		}
		seq.liveActive = v.Active
		if v.Active || v.Retrigger {
			seq.liveFrequency = 440 * math.Exp2((v.Note-69)/12)
			seq.liveVelocity = v.Velocity
		}
		if s.voicesPending && v.Retrigger {
			seq.liveTrigger = true
			seq.liveHold = int(math.Ceil(MinLiveGate * float64(s.SampleRate())))
		}
	}
	if s.voicesPending {
		for track, v := range s.voices {
			v.Retrigger = false
			s.voices[track] = v
		}
		s.voicesPending = false
	}
	if live {
		s.canonical = false
	}
}

// ReadFree produces frames with every track's score silenced, for playing live
// input while the transport is stopped. It does not move the score position or
// the sequence cursors, and it has no end. Probes record as in Read.
func (s *Stream) ReadFree(ctx context.Context, frames int) ([]float32, error) {
	if frames < 1 || frames > MaxBlockFrames {
		return nil, fmt.Errorf("frames must be in 1..%d", MaxBlockFrames)
	}
	s.probeFrames = 0
	s.applyVoices(true)
	out := make([]float32, frames*2)
	for i := 0; i < frames; i++ {
		if i%1024 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		left, right, err := s.step(false)
		if err != nil {
			return nil, err
		}
		if len(s.resolved) != 0 {
			s.captureProbes(i, left, right)
		}
		out[i*2] = float32(math.Max(-1, math.Min(1, left)))
		out[i*2+1] = float32(math.Max(-1, math.Min(1, right)))
	}
	s.probeFrames = frames
	return out, nil
}
