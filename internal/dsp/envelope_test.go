package dsp

import (
	"math"
	"testing"
)

func TestADSRTiming(t *testing.T) {
	m, in, out := setup(t, "adsr", map[string]float64{"attack": .0005, "decay": .0005, "sustain": .25, "release": .0005}, 8000, 0)
	m.Tick(in, out)
	closeTo(t, out[0], 0, 0)
	in[0] = 1
	for _, want := range []float64{.25, .5, .75, 1, .8125, .625, .4375, .25, .25, .25} {
		m.Tick(in, out)
		closeTo(t, out[0], want, 1e-12)
	}
	in[0] = 0
	for _, want := range []float64{.1875, .125, .0625, 0, 0} {
		m.Tick(in, out)
		closeTo(t, out[0], want, 1e-12)
	}
}

func TestADSRRetriggerFromCurrentLevel(t *testing.T) {
	m, in, out := setup(t, "adsr", map[string]float64{"attack": .0005, "decay": 0, "sustain": .25, "release": .0005}, 8000, 0)
	in[0] = 1
	for i := 0; i < 8; i++ {
		m.Tick(in, out)
	}
	closeTo(t, out[0], .25, 0)
	in[1] = 1
	// A sustained trigger causes one retrigger, not one on every sample.
	for _, want := range []float64{.4375, .625, .8125, 1, .25} {
		m.Tick(in, out)
		closeTo(t, out[0], want, 1e-12)
	}
	in[0], in[1] = 0, 0
	m.Tick(in, out)
	closeTo(t, out[0], .1875, 1e-12)
	in[0] = 1
	m.Tick(in, out)
	closeTo(t, out[0], .1875+(1-.1875)/4, 1e-12)
}

func TestADSRZeroTimesAndEarlyRelease(t *testing.T) {
	m, in, out := setup(t, "adsr", map[string]float64{"attack": 0, "decay": 0, "sustain": .6, "release": 0}, 8000, 0)
	in[0] = 1
	m.Tick(in, out)
	closeTo(t, out[0], .6, 0)
	in[0] = 0
	m.Tick(in, out)
	closeTo(t, out[0], 0, 0)
	in[1] = 1
	m.Tick(in, out)
	closeTo(t, out[0], 0, 0) // An ADSR trigger is qualified by gate.

	m, in, out = setup(t, "adsr", map[string]float64{"attack": .001, "release": .00025}, 8000, 0)
	in[0] = 1
	m.Tick(in, out)
	m.Tick(in, out)
	closeTo(t, out[0], .25, 0)
	in[0] = 0
	m.Tick(in, out)
	closeTo(t, out[0], .125, 0)
	m.Tick(in, out)
	closeTo(t, out[0], 0, 0)
}

// A time changed mid-segment keeps the fraction done and runs the rest at the
// new rate: no level jump, and the segment ends when the rule says.
func TestEnvelopeRetimeMidSegment(t *testing.T) {
	m, _ := New("adsr", map[string]float64{"attack": .1, "decay": 0, "sustain": 1}, 8000, 0)
	in, out := []float64{1, 0, .1, 0, 1, .2}, []float64{0}
	for i := 0; i < 400; i++ { // half of an 800-sample attack
		m.Tick(in, out)
	}
	half := out[0]
	in[2] = .2 // 1600 samples: the remaining half now takes 800
	m.Tick(in, out)
	if math.Abs(out[0]-half) > 1.0/800 || out[0] <= half {
		t.Fatalf("attack jumped: %g -> %g", half, out[0])
	}
	for i := 1; i < 800; i++ {
		m.Tick(in, out)
	}
	if math.Abs(out[0]-1) > 1e-9 {
		t.Fatalf("attack ended at %g, want 1 after 1200 samples", out[0])
	}
	// Sustain moves a held level at once.
	in[4] = .4
	m.Tick(in, out)
	if out[0] != .4 {
		t.Fatalf("sustain %g", out[0])
	}
	// Audio-rate attack CV still ends the segment (fractional remaining
	// samples cannot stall it).
	e, _ := New("adsr", map[string]float64{"attack": .05, "sustain": 1, "decay": 0}, 8000, 0)
	in = []float64{1, 0, .05, 0, 1, .2}
	for i := 0; i < 2000; i++ {
		in[2] = .05 + .0001*float64(i%2)
		e.Tick(in, out)
	}
	if out[0] != 1 {
		t.Fatalf("modulated attack stalled at %g", out[0])
	}
}

func TestAHDRetimeMidSegment(t *testing.T) {
	m, _ := New("ahd", map[string]float64{"attack": .1, "hold": .05, "decay": .1}, 8000, 0)
	in, out := []float64{1, .1, .05, .1}, []float64{0}
	for i := 0; i < 400; i++ {
		m.Tick(in, out)
	}
	in[1] = .2
	m.Tick(in, out)
	if math.Abs(out[0]-.5) > 1.0/800 {
		t.Fatalf("attack jumped to %g", out[0])
	}
	for i := 1; i < 800; i++ {
		m.Tick(in, out)
	}
	if out[0] != 1 {
		t.Fatalf("attack did not end at 1200 samples: %g", out[0])
	}
	// Hold keeps its elapsed time: shortening it below that ends it now.
	for i := 0; i < 200; i++ {
		m.Tick(in, out)
	}
	in[2] = .01
	m.Tick(in, out)
	if out[0] >= 1 {
		t.Fatal("hold did not end")
	}
}
