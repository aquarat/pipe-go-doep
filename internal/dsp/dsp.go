// Package dsp supplies deterministic, scalar synthesizer building blocks.
// Modules are stateful and intended to be ticked by one goroutine at a time.
package dsp

import (
	"fmt"
	"math"
	"sort"
)

// Port is an input's name, its unconnected value (the knob) and the range the
// module clamps it to each sample. Min/Max let a caller (the engine's knob +
// cable sum) clamp to the same range as the module.
type Port struct {
	Name     string
	Default  float64
	Min, Max float64
	// Late: the module combines this input with others before clamping (an
	// oscillator's freq is scaled by tune first), so a caller must not clamp
	// it to [Min, Max] beforehand; the module still clamps the result.
	Late bool
}

// PatchedKnobRange is the range of the knob of a patched input in score format
// v2, where the knob is an offset added to the cable: ±(Max − Min), widened to
// include [Min, Max] so every knob valid unpatched stays valid once patched.
// The workbench mirrors it in rack-model.js knobBounds.
func PatchedKnobRange(p Port) (lo, hi float64) {
	span := p.Max - p.Min
	return math.Min(-span, p.Min), math.Max(span, p.Max)
}

// Module processes one sample. The caller supplies buffers in the order exposed
// by Inputs and Outputs, with exactly those lengths. Treat port metadata as
// read-only. Tick neither retains the buffers nor allocates memory.
type Module interface {
	Inputs() []Port
	Outputs() []string
	Tick(inputs, outputs []float64)
}

type ports struct {
	inputs  []Port
	outputs []string
}

func (p *ports) Inputs() []Port    { return p.inputs }
func (p *ports) Outputs() []string { return p.outputs }

const (
	maxSignal       = 1e6
	maxDelaySeconds = 2.0
	maxTime         = 60.0 // envelope segment seconds
	// MaxTune bounds an oscillator's tune input in semitones.
	MaxTune = 48.0
)

// bound also neutralizes invalid graph signals before they can poison state.
// It runs several times per module per sample, so the common case (strictly
// inside the range, where the full clamp returns x unchanged, bit for bit) is
// a small inlinable test; NaN fails it and takes the slow path.
func bound(x, lo, hi float64) float64 {
	if x > lo && x < hi {
		return x
	}
	return boundSlow(x, lo, hi)
}

func boundSlow(x, lo, hi float64) float64 {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		x = 0
	}
	return math.Max(lo, math.Min(hi, x))
}

func signal(x float64) float64 { return bound(x, -maxSignal, maxSignal) }

type parameter struct {
	name          string
	value, lo, hi float64
	integer       bool
	input         bool
	late          bool // see Port.Late
}

func input(name string, value, lo, hi float64) parameter {
	return parameter{name: name, value: value, lo: lo, hi: hi, input: true}
}

func fixed(name string, value, lo, hi float64, integer bool) parameter {
	return parameter{name: name, value: value, lo: lo, hi: hi, integer: integer}
}

// Options is the construction context shared by every module of a patch.
// BPM (0 = no tempo) is needed only by tempo-synced params (table step_beats,
// lfo sync_beats). Rows are a table's rows; nil means one identity row.
type Options struct {
	SampleRate int
	Seed       uint64
	BPM        float64
	Rows       []Row
}

// New constructs a module with validated defaults and no tempo or table rows.
// Unknown, nonfinite, and out-of-range parameters are errors. sampleRate must
// be 8000..96000 Hz. Only noise and lfo consume seed; all other modules begin
// at a fixed phase/state.
func New(kind string, params map[string]float64, sampleRate int, seed uint64) (Module, error) {
	return NewWithOptions(kind, params, Options{SampleRate: sampleRate, Seed: seed})
}

// NewWithOptions is New with a tempo and table rows.
func NewWithOptions(kind string, params map[string]float64, o Options) (Module, error) {
	sampleRate, seed := o.SampleRate, o.Seed
	if sampleRate < 8000 || sampleRate > 96000 {
		return nil, fmt.Errorf("dsp: sample rate must be 8000..96000, got %d", sampleRate)
	}
	if o.BPM < 0 || math.IsNaN(o.BPM) || math.IsInf(o.BPM, 0) {
		return nil, fmt.Errorf("dsp: bpm must be finite and nonnegative, got %g", o.BPM)
	}
	if o.Rows != nil && kind != "table" {
		return nil, fmt.Errorf("dsp %s: only table accepts rows", kind)
	}
	sr := float64(sampleRate)
	var spec []parameter
	outputs := []string{"out"}
	switch kind {
	case "constant":
		spec = []parameter{input("value", 0, -maxSignal, maxSignal)}
	case "sine", "pulse", "triangle", "saw", "wavetable":
		// Keep in step with the osc* input indices in oscillator.go.
		freq := input("freq", 440, 0, .45*sr)
		freq.late = true // clamped after tune scales it
		spec = []parameter{freq, input("tune", 0, -MaxTune, MaxTune)}
		if kind == "pulse" {
			spec = append(spec, input("duty", .5, .01, .99))
		}
		if kind == "wavetable" {
			// An integer knob; a patched value is rounded at runtime.
			bits := input("bits", 4, 1, 16)
			bits.integer = true
			spec = append(spec, bits)
		}
		spec = append(spec, input("reset", 0, 0, 1))
	case "noise":
		spec = []parameter{input("freq", math.Min(8000, sr), 0, sr), input("reset", 0, 0, 1), fixed("short", 0, 0, 1, true)}
	case "adsr":
		spec = []parameter{input("gate", 0, 0, 1), input("trigger", 0, 0, 1), input("attack", .01, 0, maxTime), input("decay", .1, 0, maxTime), input("sustain", .7, 0, 1), input("release", .2, 0, maxTime)}
	case "vca":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("gain", 1, -16, 16)}
	case "mixer":
		// Signals a..d first, then their gains: in[i] × in[4+i].
		for _, name := range []string{"a", "b", "c", "d"} {
			spec = append(spec, input(name, 0, -maxSignal, maxSignal))
		}
		for _, name := range []string{"a", "b", "c", "d"} {
			spec = append(spec, input("gain_"+name, 1, -16, 16))
		}
	case "pan":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("pan", 0, -1, 1)}
		outputs = []string{"left", "right"}
	case "lowpass":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("cutoff", 2000, 1, .45*sr)}
	case "delay":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("time", .25, 0, maxDelaySeconds), input("feedback", .3, -.99, .99), input("mix", .25, 0, 1)}
	case "drive":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("amount", 2, 0, 100)}
	case "bitcrush":
		spec = []parameter{input("in", 0, -maxSignal, maxSignal), input("bits", 8, 1, 16), input("rate", math.Min(8000, sr), 0, sr)}
	case "table":
		spec = []parameter{input("freq", 440, 0, maxSignal), input("trigger", 0, 0, 1), input("step", .05, .001, 10), fixed("step_beats", 0, 0, 64, false), fixed("loop", 0, -1, MaxRows-1, true), fixed("length", 0, 0, MaxRows, true)}
		outputs = []string{"freq", "ratio", "level"}
	case "lfo":
		spec = []parameter{input("rate", 1, 0, 1000), input("trigger", 0, 0, 1), input("depth", 1, -maxSignal, maxSignal), input("offset", 0, -maxSignal, maxSignal), fixed("shape", 0, 0, 6, true), fixed("sync_beats", 0, 0, 1024, false), fixed("mode", 0, 0, 2, true)}
	case "ahd":
		spec = []parameter{input("trigger", 0, 0, 1), input("attack", .005, 0, maxTime), input("hold", 0, 0, maxTime), input("decay", .2, 0, maxTime), fixed("curve", 0, 0, 1, true)}
	default:
		return nil, fmt.Errorf("dsp: unknown module %q", kind)
	}

	values := make(map[string]float64, len(spec))
	known := make(map[string]bool, len(spec))
	for _, p := range spec {
		known[p.name] = true
	}
	// Sorting makes errors reproducible even when several map keys are invalid.
	keys := make([]string, 0, len(params))
	for key := range params {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if !known[key] {
			return nil, fmt.Errorf("dsp %s: unknown parameter %q", kind, key)
		}
	}
	p := ports{outputs: outputs}
	for _, s := range spec {
		v := s.value
		if provided, ok := params[s.name]; ok {
			v = provided
		}
		if math.IsNaN(v) || math.IsInf(v, 0) || v < s.lo || v > s.hi || (s.integer && math.Trunc(v) != v) {
			return nil, fmt.Errorf("dsp %s: parameter %q must be finite in [%g, %g]%s", kind, s.name, s.lo, s.hi, integerSuffix(s.integer))
		}
		values[s.name] = v
		if s.input {
			p.inputs = append(p.inputs, Port{Name: s.name, Default: v, Min: s.lo, Max: s.hi, Late: s.late})
		}
	}

	switch kind {
	case "sine", "pulse", "triangle", "saw", "wavetable":
		return newOscillator(p, kind, sr, values), nil
	case "noise":
		width := uint(15)
		if values["short"] == 1 {
			width = 7
		}
		// SplitMix64's integer mixer lets every seed bit influence even the
		// short register. It runs only at construction, not at audio rate.
		mixed := seed + 0x9e3779b97f4a7c15
		mixed = (mixed ^ (mixed >> 30)) * 0xbf58476d1ce4e5b9
		mixed = (mixed ^ (mixed >> 27)) * 0x94d049bb133111eb
		mixed ^= mixed >> 31
		initial := uint16(mixed & ((1 << width) - 1))
		if initial == 0 {
			initial = 1
		}
		return &noise{ports: p, sampleRate: sr, initial: initial, register: initial, width: width}, nil
	case "table":
		return newTable(p, values, o.Rows, sr, o.BPM)
	case "lfo":
		return newLFO(p, values, sr, o.BPM, seed)
	case "ahd":
		e := &ahd{ports: p, sampleRate: sr, exponential: values["curve"] == 1}
		e.retime(values["attack"], values["hold"], values["decay"])
		return e, nil
	case "adsr":
		e := &envelope{ports: p, sampleRate: sr}
		e.retime(values["attack"], values["decay"], values["sustain"], values["release"])
		return e, nil
	case "lowpass":
		return &lowpass{ports: p, sampleRate: sr}, nil
	case "delay":
		return &delay{ports: p, sampleRate: sr, buffer: make([]float64, int(maxDelaySeconds*sr)+2)}, nil
	case "bitcrush":
		return &bitcrusher{ports: p, sampleRate: sr, first: true}, nil
	default:
		return &utility{ports: p, kind: kind}, nil
	}
}

func integerSuffix(integer bool) string {
	if integer {
		return " and integer-valued"
	}
	return ""
}
