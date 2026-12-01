// Package engine compiles patch cables into a sample-accurate signal graph.
package engine

import (
	"fmt"
	"io"
	"math"
	"strings"

	"github.com/aquarat/pipe-go-doep/internal/dsp"
	"github.com/aquarat/pipe-go-doep/internal/score"
)

// A cable sets its input to knob + source × scale + offset (score format v2:
// the input's explicit param is the knob, 0 when absent). A summed value
// (knob ≠ 0) is clamped to the input's range [lo, hi] here; otherwise the
// module's own clamp to the same range gives the same value, so the extra
// work is skipped and an unsummed cable behaves exactly as in version 1. A
// Late port (oscillator freq) is never clamped here: the module clamps it
// after combining it with tune, so knob k equals a cable offset of k.
type cable struct {
	source, output, input int
	scale, offset, knob   float64
	lo, hi                float64
}
type unit struct {
	id              string
	module          dsp.Module
	inputs, outputs []float64
	cables          []cable
}
type endpoint struct{ node, port int }

// Patch owns all mutable module state. Construct a fresh Patch for each render.
// No allocations or string lookups occur in the per-sample scheduling loop.
type Patch struct {
	units       []unit
	order       []int
	left, right endpoint
	gain        float64
}

// Compile validates ports and cables and rejects algebraic loops. Internal
// feedback (for example a delay's feedback knob) belongs to the module itself.
func Compile(d *score.Document) (*Patch, error) {
	if err := d.Validate(); err != nil {
		return nil, err
	}
	p := &Patch{gain: d.Output.Gain}
	patched := make(map[string]bool, len(d.Connections))
	for _, c := range d.Connections {
		patched[c.To] = true
	}
	ids := make(map[string]int, len(d.Nodes))
	for i, n := range d.Nodes {
		var m dsp.Module
		var err error
		if n.Type == "sequence" {
			if len(n.Params) != 0 {
				return nil, fmt.Errorf("node %q: sequence has no parameters", n.ID)
			}
			var events []score.Event
			events, err = d.CompileTrack(n.Track)
			m = &sequence{events: events, song: events, frequency: 440, track: n.Track}
		} else if n.Type == "automation" {
			// Validate has checked the lanes and that there are no params.
			if n.Track != "" {
				return nil, fmt.Errorf("node %q: only sequence nodes accept track", n.ID)
			}
			m = newAutomation(d, n)
		} else {
			if n.Track != "" {
				return nil, fmt.Errorf("node %q: only sequence nodes accept track", n.ID)
			}
			// Node-index-derived seeds make identical patches reproducible while
			// keeping separate noise generators decorrelated.
			// A v2 patched input's knob is an offset with its own range (see
			// knob), so the module is built with that input's default instead.
			m, err = dsp.NewWithOptions(n.Type, unpatchedParams(d, n, patched), nodeOptions(d, i, n))
		}
		if err != nil {
			return nil, fmt.Errorf("node %q: %w", n.ID, err)
		}
		u := unit{id: n.ID, module: m, inputs: make([]float64, len(m.Inputs())), outputs: make([]float64, len(m.Outputs()))}
		for j, port := range m.Inputs() {
			u.inputs[j] = port.Default
		}
		ids[n.ID] = i
		p.units = append(p.units, u)
	}
	resolve := func(ref string, input bool) (endpoint, error) {
		name, port, ok := strings.Cut(ref, ".")
		i, exists := ids[name]
		if !ok || !exists {
			return endpoint{}, fmt.Errorf("unknown endpoint %q (use node.port)", ref)
		}
		if input {
			for j, candidate := range p.units[i].module.Inputs() {
				if candidate.Name == port {
					return endpoint{i, j}, nil
				}
			}
		} else {
			for j, candidate := range p.units[i].module.Outputs() {
				if candidate == port {
					return endpoint{i, j}, nil
				}
			}
		}
		direction := "output"
		if input {
			direction = "input"
		}
		return endpoint{}, fmt.Errorf("unknown %s port %q", direction, ref)
	}
	indegree := make([]int, len(p.units))
	children := make([][]int, len(p.units))
	occupied := make(map[endpoint]bool)
	for _, c := range d.Connections {
		from, err := resolve(c.From, false)
		if err != nil {
			return nil, err
		}
		to, err := resolve(c.To, true)
		if err != nil {
			return nil, err
		}
		if occupied[to] {
			return nil, fmt.Errorf("multiple cables into %q; use a mixer", c.To)
		}
		occupied[to] = true
		scale, offset := c.Trim()
		port := p.units[to.node].module.Inputs()[to.port]
		k, err := knob(d, to.node, port)
		if err != nil {
			return nil, err
		}
		lo, hi := port.Min, port.Max
		if port.Late {
			lo, hi = math.Inf(-1), math.Inf(1) // only nonfinite sums are reset
		}
		p.units[to.node].cables = append(p.units[to.node].cables, cable{from.node, from.port, to.port, scale, offset, k, lo, hi})
		indegree[to.node]++
		children[from.node] = append(children[from.node], to.node)
	}
	queue := make([]int, 0, len(p.units))
	for i, n := range indegree {
		if n == 0 {
			queue = append(queue, i)
		}
	}
	for head := 0; head < len(queue); head++ {
		i := queue[head]
		p.order = append(p.order, i)
		for _, j := range children[i] {
			indegree[j]--
			if indegree[j] == 0 {
				queue = append(queue, j)
			}
		}
	}
	if len(p.order) != len(p.units) {
		return nil, fmt.Errorf("patch contains a cycle; use a delay module's internal feedback")
	}
	var err error
	p.left, err = resolve(d.Output.Left, false)
	if err != nil {
		return nil, err
	}
	p.right, err = resolve(d.Output.Right, false)
	if err != nil {
		return nil, err
	}
	return p, nil
}

// knob is the knob part of a patched input: in a version 2 document the
// node's explicit param for that input, otherwise 0. Patched, the knob is an
// offset, allowed within dsp.PatchedKnobRange (±(max − min), widened to the
// input's own range: a patched lowpass cutoff knob may be 0 or negative, and a
// pulse duty knob of 0.99 stays valid). Version 1 cables replace the knob, so a v1 document behaves as
// score.Migrate makes it.
func knob(d *score.Document, node int, port dsp.Port) (float64, error) {
	if d.Version < 2 {
		return 0, nil
	}
	v, explicit := d.Nodes[node].Params[port.Name]
	if !explicit {
		return 0, nil
	}
	if lo, hi := dsp.PatchedKnobRange(port); math.IsNaN(v) || v < lo || v > hi {
		return 0, fmt.Errorf("node %q: patched input %q knob must be within [%g, %g]", d.Nodes[node].ID, port.Name, lo, hi)
	}
	return v, nil
}

// unpatchedParams is n.Params without the knobs of v2 patched inputs, which
// knob validates and applies instead. It copies only when there are some.
func unpatchedParams(d *score.Document, n score.Node, patched map[string]bool) map[string]float64 {
	if d.Version < 2 {
		return n.Params
	}
	var out map[string]float64
	for name := range n.Params {
		if patched[n.ID+"."+name] {
			if out == nil {
				out = make(map[string]float64, len(n.Params))
				for k, v := range n.Params {
					out[k] = v
				}
			}
			delete(out, name)
		}
	}
	if out == nil {
		return n.Params
	}
	return out
}

func (p *Patch) tick() (float64, float64) {
	for _, i := range p.order {
		u := &p.units[i]
		for _, c := range u.cables {
			// x*1+0 is x, so untrimmed, unsummed cables render exactly as in v1.
			v := p.units[c.source].outputs[c.output]*c.scale + c.offset
			if c.knob != 0 {
				v = clamp(v+c.knob, c.lo, c.hi)
			}
			u.inputs[c.input] = v
		}
		u.module.Tick(u.inputs, u.outputs)
	}
	return p.units[p.left.node].outputs[p.left.port] * p.gain, p.units[p.right.node].outputs[p.right.port] * p.gain
}

type sequence struct {
	// events is what plays: the compiled song, or in live cue mode the
	// current clip pass (see perform.go). song keeps the compiled song.
	events, song []score.Event
	index        int
	// started counts events whose onset has passed. The last of them keeps
	// its pitch effects evolving through gate-off and release until the next
	// onset; scorePitch is false while live input owns the frequency.
	started    int
	scorePitch bool
	sample     int64
	frequency  float64
	velocity   float64
	track      string
	// Live input (see Voice). free: the transport is stopped, so the score is
	// silent and the cursor holds still. mute: this track's score is silent.
	free, mute, liveActive, liveTrigger bool
	liveHold                            int
	liveFrequency, liveVelocity         float64
	// Offline render options (render.go). hold: no new score notes and the
	// cursors stop, but the last note's pitch effects run on through its
	// release (a range's tail). restart: the next frame retriggers a note
	// already sounding (a repeat pass that begins inside a note).
	hold, restart bool
	// perf is live cue mode state (nil in song playback). carry is the last
	// started event of a replaced pass, for release pitch and slides.
	perf  *performer
	carry *score.Event
}

// lastStarted is the most recent event whose onset has passed, or nil.
func (s *sequence) lastStarted() *score.Event {
	if s.started > 0 {
		return &s.events[s.started-1]
	}
	return s.carry
}

func (*sequence) Inputs() []dsp.Port { return nil }
func (*sequence) Outputs() []string  { return []string{"freq", "gate", "velocity", "trigger"} }
func (s *sequence) Tick(_ []float64, out []float64) {
	if !s.free && !s.hold {
		if s.perf != nil {
			s.perform()
		}
		for s.index < len(s.events) && s.events[s.index].End <= s.sample {
			s.index++
		}
		for s.started < len(s.events) && s.events[s.started].Start <= s.sample {
			s.started++
		}
	}
	out[1], out[3] = 0, 0
	if s.liveActive || s.liveHold > 0 {
		s.frequency, s.velocity = s.liveFrequency, s.liveVelocity
		s.scorePitch = false
		out[1] = 1
		if s.liveTrigger {
			out[3] = 1
			s.liveTrigger = false
		}
		if s.liveHold > 0 {
			s.liveHold--
		}
	} else if !s.free && !s.mute && !s.hold && s.index < len(s.events) && s.sample >= s.events[s.index].Start {
		e := &s.events[s.index]
		s.frequency = e.PitchAt(s.sample)
		s.velocity = e.Velocity
		s.scorePitch = true
		out[1] = 1
		if s.sample == e.Start || s.restart {
			out[3] = 1
		}
	} else if last := s.lastStarted(); !s.free && !s.mute && s.scorePitch && last != nil && last.FX != nil {
		// Release and rests: animated pitch runs on from the last note.
		s.frequency = last.PitchAt(s.sample)
	}
	s.restart = false
	out[0] = s.frequency
	out[2] = s.velocity
	if !s.free {
		s.sample++
	}
}

// WriteDOT emits a portable Graphviz view of the patch, without needing Graphviz
// installed to render audio. Compile first to validate the graph.
func WriteDOT(w io.Writer, d *score.Document) error {
	var b strings.Builder
	b.WriteString("digraph patch {\n  rankdir=LR;\n  node [shape=box];\n")
	for _, n := range d.Nodes {
		fmt.Fprintf(&b, "  %q [label=%q];\n", n.ID, n.ID+"\n"+n.Type)
	}
	for _, c := range d.Connections {
		from, fp, _ := strings.Cut(c.From, ".")
		to, tp, _ := strings.Cut(c.To, ".")
		fmt.Fprintf(&b, "  %q -> %q [label=%q];\n", from, to, fp+" → "+tp)
	}
	fmt.Fprintf(&b, "  \"$output\" [label=\"Stereo output\",shape=oval];\n")
	for _, r := range []string{d.Output.Left, d.Output.Right} {
		name, port, _ := strings.Cut(r, ".")
		fmt.Fprintf(&b, "  %q -> \"$output\" [label=%q];\n", name, port)
	}
	b.WriteString("}\n")
	_, err := io.WriteString(w, b.String())
	return err
}

func finite(x float64) bool { return !math.IsNaN(x) && !math.IsInf(x, 0) }

// clamp is the modules' input clamp (dsp.bound): nonfinite values become 0
// first. Strictly inside the range it returns x unchanged, without math.Max/Min.
func clamp(x, lo, hi float64) float64 {
	if x > lo && x < hi {
		return x
	}
	if !finite(x) {
		x = 0
	}
	return math.Max(lo, math.Min(hi, x))
}
