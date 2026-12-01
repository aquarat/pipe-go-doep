package dsp

import "math"

type oscillator struct {
	ports
	kind              string
	sampleRate, phase float64
	wasReset          bool
	reset, bits       int // input indices; bits is wavetable only
	// tune and bits change rarely: the last raw input values and what they
	// imply are cached so a steady control costs one comparison per sample.
	tune, ratio float64
	rawBits     float64
	levels      int
	table       [32]float64
}

// Oscillator input indices: freq, tune, then pulse duty or wavetable bits,
// then reset (always last).
const (
	oscFreq = 0
	oscTune = 1
	oscDuty = 2
	oscBits = 2
)

func newOscillator(p ports, kind string, sr float64, values map[string]float64) *oscillator {
	o := &oscillator{ports: p, kind: kind, sampleRate: sr, reset: 2, tune: values["tune"], ratio: tuneRatio(values["tune"])}
	if kind == "pulse" || kind == "wavetable" {
		o.reset = 3
	}
	if kind == "wavetable" {
		o.bits = oscBits
		o.setBits(values["bits"])
	}
	return o
}

// tuneRatio is 2^(semitones/12) for a (clamped) tune value.
func tuneRatio(semitones float64) float64 {
	semitones = bound(semitones, -MaxTune, MaxTune)
	if semitones == 0 {
		return 1
	}
	return math.Exp2(semitones / 12)
}

// setBits quantises a bits control to an integer 1..16 and rebuilds the
// wavetable when that integer changes (a rare, 32-entry rebuild).
func (o *oscillator) setBits(raw float64) {
	o.rawBits = raw
	levels := int(math.Round(bound(raw, 1, 16)))
	if levels == o.levels {
		return
	}
	o.levels = levels
	steps := math.Exp2(float64(levels)) - 1
	for i := range o.table {
		x := 1 - 4*math.Abs(float64(i)/32-.5)
		o.table[i] = 2*math.Round((x+1)*.5*steps)/steps - 1
	}
}

// polyBLEP corrects a unit discontinuity over the samples on either side of it.
func polyBLEP(phase, increment float64) float64 {
	if increment <= 0 {
		return 0
	}
	if phase < increment {
		x := phase / increment
		return 2*x - x*x - 1
	}
	if phase > 1-increment {
		x := (phase - 1) / increment
		return x*x + 2*x + 1
	}
	return 0
}

func (o *oscillator) Tick(in, out []float64) {
	reset := bound(in[o.reset], 0, 1) > .5
	if reset && !o.wasReset {
		o.phase = 0
	}
	o.wasReset = reset
	if in[oscTune] != o.tune {
		o.tune, o.ratio = in[oscTune], tuneRatio(in[oscTune])
	}
	if o.bits != 0 && in[o.bits] != o.rawBits {
		o.setBits(in[o.bits])
	}
	// Tune scales the frequency before the range clamp: only the effective
	// pitch is limited. An untuned oscillator skips the multiply entirely.
	freq := in[oscFreq]
	if o.ratio != 1 {
		freq *= o.ratio
	}
	dt := bound(freq, 0, .45*o.sampleRate) / o.sampleRate
	phase := o.phase
	var y float64
	switch o.kind {
	case "sine":
		y = math.Sin(2 * math.Pi * phase)
	case "saw":
		y = 2*phase - 1 - polyBLEP(phase, dt)
	case "pulse":
		// Keeping edges at least one increment apart avoids overlapping BLEPs
		// at narrow duties/high pitches. The effective duty narrows toward .5.
		duty := bound(in[oscDuty], math.Max(.01, dt), math.Min(.99, 1-dt))
		y = -1
		if phase < duty {
			y = 1
		}
		edge := phase - duty
		if edge < 0 {
			edge++
		}
		y += polyBLEP(phase, dt) - polyBLEP(edge, dt)
	case "triangle":
		y = 1 - 4*math.Abs(phase-.5)
	case "wavetable":
		y = o.table[int(phase*32)]
	}
	out[0] = y
	o.phase += dt
	if o.phase >= 1 {
		o.phase--
	}
}

type noise struct {
	ports
	sampleRate, phase float64
	initial, register uint16
	width             uint
	wasReset          bool
}

func (n *noise) Tick(in, out []float64) {
	reset := bound(in[1], 0, 1) > .5
	if reset && !n.wasReset {
		n.register = n.initial
		n.phase = 0
	}
	n.wasReset = reset
	out[0] = 1 - 2*float64(n.register&1)
	n.phase += bound(in[0], 0, n.sampleRate) / n.sampleRate
	if n.phase >= 1 {
		n.phase--
		feedback := (n.register ^ (n.register >> 1)) & 1
		n.register = (n.register >> 1) | (feedback << (n.width - 1))
	}
}
