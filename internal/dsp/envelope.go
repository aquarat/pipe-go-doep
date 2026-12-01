package dsp

import "math"

type envelopeStage uint8

const (
	idle envelopeStage = iota
	attack
	decay
	sustain
	release
)

type envelope struct {
	ports
	sampleRate             float64
	attack, decay, release int // samples
	sustain                float64
	// raw holds the attack, decay, sustain and release inputs as last seen, so
	// steady controls cost four comparisons per sample (see retime).
	raw                 [4]float64
	stage               envelopeStage
	remaining           int
	left                float64 // remaining samples, fractional after a retime
	level, increment    float64
	wasGate, wasTrigger bool
}

func frames(seconds, sampleRate float64) int {
	return int(math.Ceil(seconds * sampleRate))
}

// duration and target of the running segment.
func (e *envelope) segment() (int, float64) {
	switch e.stage {
	case attack:
		return e.attack, 1
	case decay:
		return e.decay, e.sustain
	case release:
		return e.release, 0
	}
	return 0, e.level
}

// retime applies new times and sustain. A running segment keeps the fraction
// of it already done and runs the rest at the new rate: its remaining samples
// scale by new/old duration, so the level never jumps. A new sustain level
// retargets a running decay and moves a held sustain at once.
func (e *envelope) retime(attackSeconds, decaySeconds, sustainLevel, releaseSeconds float64) {
	e.raw = [4]float64{attackSeconds, decaySeconds, sustainLevel, releaseSeconds}
	old, _ := e.segment()
	e.attack = frames(bound(attackSeconds, 0, maxTime), e.sampleRate)
	e.decay = frames(bound(decaySeconds, 0, maxTime), e.sampleRate)
	e.release = frames(bound(releaseSeconds, 0, maxTime), e.sampleRate)
	e.sustain = bound(sustainLevel, 0, 1)
	if e.stage == sustain {
		e.level = e.sustain
	}
	if e.remaining == 0 {
		return // idle, sustain, or a segment about to end
	}
	duration, target := e.segment()
	if duration != old && old > 0 {
		e.left *= float64(duration) / float64(old)
		e.remaining = int(math.Ceil(e.left))
	}
	if e.remaining > 0 {
		e.increment = (target - e.level) / float64(e.remaining)
	}
}

func (e *envelope) enter(stage envelopeStage, duration int, target float64) {
	e.stage = stage
	e.remaining = duration
	e.left = float64(duration)
	e.increment = 0
	if duration > 0 {
		e.increment = (target - e.level) / float64(duration)
	}
}

func (e *envelope) next() {
	switch e.stage {
	case attack:
		e.level = 1
		e.enter(decay, e.decay, e.sustain)
	case decay:
		e.level = e.sustain
		e.stage = sustain
	case release:
		e.level = 0
		e.stage = idle
	}
}

func (e *envelope) Tick(in, out []float64) {
	if in[2] != e.raw[0] || in[3] != e.raw[1] || in[4] != e.raw[2] || in[5] != e.raw[3] {
		e.retime(in[2], in[3], in[4], in[5])
	}
	gate := bound(in[0], 0, 1) > .5
	trigger := bound(in[1], 0, 1) > .5
	if gate && (!e.wasGate || (trigger && !e.wasTrigger)) {
		// Restart from the current value, avoiding a discontinuous drop to zero.
		e.enter(attack, e.attack, 1)
	} else if !gate && e.wasGate {
		e.enter(release, e.release, 0)
	}
	e.wasGate, e.wasTrigger = gate, trigger
	// Zero-time stages are skipped immediately, with at most three transitions.
	for e.stage != idle && e.stage != sustain && e.remaining == 0 {
		e.next()
	}
	if e.remaining > 0 && e.stage != idle && e.stage != sustain {
		e.level += e.increment
		e.remaining--
		e.left--
		if e.remaining == 0 {
			e.next()
		}
	}
	out[0] = bound(e.level, 0, 1)
}
