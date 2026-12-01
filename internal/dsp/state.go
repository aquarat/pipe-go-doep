package dsp

import (
	"math"
	"unsafe"
)

// Clone copies every mutable sample-processing field. Port metadata is immutable
// and shared; delay history must never alias a running module or another clone.
func Clone(m Module) Module {
	switch m := m.(type) {
	case *oscillator:
		c := *m
		return &c
	case *noise:
		c := *m
		return &c
	case *envelope:
		c := *m
		return &c
	case *utility:
		c := *m
		return &c
	case *lowpass:
		c := *m
		return &c
	case *delay:
		c := *m
		c.buffer = make([]float64, len(m.buffer))
		copy(c.buffer, m.buffer)
		return &c
	case *bitcrusher:
		c := *m
		return &c
	case *table:
		c := *m
		return &c
	case *lfo:
		c := *m
		return &c
	case *ahd:
		c := *m
		return &c
	default:
		panic("dsp: unsupported state clone")
	}
}

// StateBytes conservatively accounts for a clone, including immutable metadata
// even though clones share it. Keep this switch in step with Clone and New.
func StateBytes(m Module) int64 {
	var n uintptr
	switch m := m.(type) {
	case *oscillator:
		n = unsafe.Sizeof(*m) + uintptr(len(m.kind))
	case *noise:
		n = unsafe.Sizeof(*m)
	case *envelope:
		n = unsafe.Sizeof(*m)
	case *utility:
		n = unsafe.Sizeof(*m) + uintptr(len(m.kind))
	case *lowpass:
		n = unsafe.Sizeof(*m)
	case *delay:
		// Clone's exact-capacity buffer still has allocator page rounding.
		n = unsafe.Sizeof(*m) + (uintptr(len(m.buffer))*8+8191)/8192*8192
	case *bitcrusher:
		n = unsafe.Sizeof(*m)
	case *table:
		n = unsafe.Sizeof(*m)
	case *lfo:
		n = unsafe.Sizeof(*m)
	case *ahd:
		n = unsafe.Sizeof(*m)
	default:
		panic("dsp: unsupported state size")
	}
	n += uintptr(len(m.Inputs()))*unsafe.Sizeof(Port{}) + uintptr(len(m.Outputs()))*unsafe.Sizeof("")
	for _, p := range m.Inputs() {
		n += uintptr(len(p.Name))
	}
	for _, p := range m.Outputs() {
		n += uintptr(len(p))
	}
	// Include allocation headers/rounding, conservatively, for these small objects.
	return int64(n) + 256
}

// Parameters is a small value snapshot of static controls, without DSP history.
// Input-port controls (including every continuous control: envelope times,
// mixer gains, table step, wavetable bits) are ramped by the graph scheduler
// like any other input. Discrete controls switch immediately; a tempo-synced
// table step interpolates without resetting state.
type Parameters struct {
	width   uint
	initial uint16
	// table, lfo and ahd. Row data, loop points, shapes and modes are discrete.
	rows         [MaxRows]Row
	ratio        [MaxRows]float64
	length, loop int
	step, period float64
	synced       bool
	shape, mode  int
	exponential  bool
}

func CaptureParameters(m Module) Parameters {
	switch m := m.(type) {
	case *noise:
		return Parameters{width: m.width, initial: m.initial}
	case *table:
		return Parameters{rows: m.rows, ratio: m.ratio, length: m.length, loop: m.loop, step: m.step, synced: m.synced}
	case *lfo:
		return Parameters{shape: m.shape, mode: m.mode, period: m.period}
	case *ahd:
		return Parameters{exponential: m.exponential}
	default:
		return Parameters{}
	}
}

// RampParameters applies validated snapshots of the same module type. fraction
// is in (0,1]. Neither snapshot contains oscillator phase, noise state, envelope
// stage, filter state, or delay memory, so none of those can be reset here.
func RampParameters(m Module, from, to Parameters, fraction float64) {
	lerp := func(a, b float64) float64 { return a + (b-a)*fraction }
	switch m := m.(type) {
	case *noise:
		if m.width != to.width {
			m.width, m.initial = to.width, to.initial
			m.register &= uint16((1 << m.width) - 1)
			if m.register == 0 {
				m.register = 1
			}
		}
	case *table:
		if to.synced {
			// The current row keeps its start; only its remaining time stretches.
			step := lerp(from.step, to.step)
			m.due += step - m.step
			m.step = step
			if m.running && m.due < float64(m.count) {
				m.due = float64(m.count) // the current row ends now
			}
		} else if m.synced {
			m.rawStep = math.NaN() // the step input takes over on the next tick
		}
		m.synced = to.synced
		m.rows, m.ratio, m.length, m.loop = to.rows, to.ratio, to.length, to.loop
		if m.row >= m.length {
			m.row = m.length - 1
		}
	case *lfo:
		if m.mode == lfoOnce && to.mode != lfoOnce {
			m.frozen = false
		}
		m.shape, m.mode, m.period = to.shape, to.mode, to.period
	case *ahd:
		m.exponential = to.exponential
	}
}
