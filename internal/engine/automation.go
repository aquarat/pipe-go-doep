package engine

import (
	"math"
	"sort"

	"github.com/aquarat/pipe-go-doep/internal/dsp"
	"github.com/aquarat/pipe-go-doep/internal/score"
)

// The automation node plays breakpoint lanes on the song clock, one output
// per lane, like a sequence plays notes: its position is the stream sample,
// so offline render, live playback, seek and checkpoints agree to the sample.
// See docs/modules.md ("automation").

// curve codes for the per-sample path (no string compares while ticking).
const (
	curveLinear uint8 = iota
	curveStep
	curveSmooth
	curveExp
)

// lane is one compiled lane. Immutable once compiled; clones share it.
type lane struct {
	start []int64 // point onsets, samples, nondecreasing
	value []float64
	curve []uint8 // segment i runs from point i to point i+1
	// Exp segments in the log domain: log(value[i]) and log(value[i+1]) −
	// log(value[i]), which stay finite for every valid value.
	log, ratio []float64
	empty      float64 // the value of a lane without points (its min)
}

// automation is the module. Plain values plus immutable lanes, so a struct
// copy is an exact clone.
type automation struct {
	lanes []lane
	names []string
	// next[i] counts lane i's points with start <= sample: the segment cursor.
	next   [score.MaxLanes]int
	sample int64
	// free: the transport is stopped (monitor mode). hold: a render range's
	// tail. Either way the position stays put and the outputs hold the value
	// at the playhead.
	free, hold bool
}

func compileLanes(d *score.Document, lanes []score.Lane) ([]lane, []string) {
	out, names := make([]lane, len(lanes)), make([]string, len(lanes))
	for i, l := range lanes {
		c := lane{start: make([]int64, len(l.Points)), value: make([]float64, len(l.Points)), curve: make([]uint8, len(l.Points)), log: make([]float64, len(l.Points)), ratio: make([]float64, len(l.Points)), empty: l.Min}
		for j, p := range l.Points {
			c.start[j], c.value[j] = d.BeatSample(p.Beat), p.Value
			switch p.Curve {
			case score.CurveStep:
				c.curve[j] = curveStep
			case score.CurveSmooth:
				c.curve[j] = curveSmooth
			case score.CurveExp:
				// Non-positive ends fall back to linear, as score.LaneSegment.
				if j+1 < len(l.Points) && p.Value > 0 && l.Points[j+1].Value > 0 {
					c.curve[j], c.log[j], c.ratio[j] = curveExp, math.Log(p.Value), math.Log(l.Points[j+1].Value)-math.Log(p.Value)
				}
			}
		}
		out[i], names[i] = c, l.ID
	}
	return out, names
}

func newAutomation(d *score.Document, n score.Node) *automation {
	a := &automation{}
	a.lanes, a.names = compileLanes(d, n.Lanes)
	return a
}

func (*automation) Inputs() []dsp.Port  { return nil }
func (a *automation) Outputs() []string { return a.names }

// seek puts every cursor at sample by binary search (seek, rewind, edits).
func (a *automation) seek(sample int64) {
	a.sample = sample
	for i := range a.lanes {
		start := a.lanes[i].start
		a.next[i] = sort.Search(len(start), func(j int) bool { return start[j] > sample })
	}
}

func (a *automation) Tick(_ []float64, out []float64) {
	t := a.sample
	for i := range a.lanes {
		l := &a.lanes[i]
		n := a.next[i]
		for n < len(l.start) && l.start[n] <= t {
			n++
		}
		a.next[i] = n
		switch {
		case len(l.start) == 0:
			out[i] = l.empty
		case n == 0:
			out[i] = l.value[0]
		case n == len(l.start):
			out[i] = l.value[n-1]
		default:
			// start[n-1] <= t < start[n], so the span is positive.
			from, to := l.value[n-1], l.value[n]
			f := float64(t-l.start[n-1]) / float64(l.start[n]-l.start[n-1])
			switch l.curve[n-1] {
			case curveStep:
				out[i] = from
			case curveSmooth:
				out[i] = from + (to-from)*(1-math.Cos(math.Pi*f))/2
			case curveExp:
				if f == 0 {
					out[i] = from // exactly the point's value, as score.LaneSegment
				} else {
					out[i] = math.Exp(l.log[n-1] + f*l.ratio[n-1])
				}
			default:
				out[i] = from + (to-from)*f
			}
		}
	}
	if !a.free && !a.hold {
		a.sample++
	}
}

// automations lists the patch's automation modules.
func (p *Patch) automations() []*automation {
	var out []*automation
	for _, u := range p.units {
		if a, ok := u.module.(*automation); ok {
			out = append(out, a)
		}
	}
	return out
}

// sameLanes reports whether two automation nodes expose the same outputs, so
// an edit between them is a parameter change (points, ranges, curves).
func sameLanes(a, b score.Node) bool {
	if len(a.Lanes) != len(b.Lanes) {
		return false
	}
	for i := range a.Lanes {
		if a.Lanes[i].ID != b.Lanes[i].ID {
			return false
		}
	}
	return true
}
