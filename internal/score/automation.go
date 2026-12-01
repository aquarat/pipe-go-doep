package score

import (
	"fmt"
	"math"
)

// Automation limits: lanes per automation node, points per lane and points
// per document across every lane. MaxPointBeat bounds where a point may sit
// (well past any song, so live cue mode can automate beyond the end) and
// keeps its sample index far inside int64.
const (
	MaxLanes          = 8
	MaxLanePoints     = 4096
	MaxDocumentPoints = 16384
	MaxLaneValue      = 1e6
	MaxPointBeat      = 1e6
)

// Segment curves: how a point's value moves to the next point's value.
const (
	CurveLinear = "linear" // straight line (the default, also written "")
	CurveStep   = "step"   // hold this value until the next point
	CurveSmooth = "smooth" // cosine ease in and out
	CurveExp    = "exp"    // exponential (constant ratio per beat); linear unless both values are > 0
)

// Lane is one automation output of an automation node, named by ID (its
// output port). Points are on the global song clock in beats (no groove).
type Lane struct {
	ID     string  `json:"id"`
	Min    float64 `json:"min"`
	Max    float64 `json:"max"`
	Points []Point `json:"points"`
}

// Point is a breakpoint. Curve shapes the segment from this point to the next.
type Point struct {
	Beat  float64 `json:"beat"`
	Value float64 `json:"value"`
	Curve string  `json:"curve,omitempty"`
}

// validateLanes checks the automation-only lanes field and returns the
// node's point count for the document-wide limit. Automation nodes need
// 1..MaxLanes lanes; every other type rejects lanes.
func (n Node) validateLanes() (int, error) {
	if n.Type != "automation" {
		if n.Lanes != nil {
			return 0, fmt.Errorf("only automation nodes accept lanes (node %q)", n.ID)
		}
		return 0, nil
	}
	if len(n.Params) != 0 {
		return 0, fmt.Errorf("automation node %q has no parameters; its values are lanes", n.ID)
	}
	if len(n.Lanes) < 1 || len(n.Lanes) > MaxLanes {
		return 0, fmt.Errorf("automation node %q needs 1..%d lanes", n.ID, MaxLanes)
	}
	seen := make(map[string]bool, len(n.Lanes))
	points := 0
	for i, l := range n.Lanes {
		if !identifier.MatchString(l.ID) || seen[l.ID] {
			return 0, fmt.Errorf("automation node %q lane %d: invalid or duplicate lane id %q", n.ID, i, l.ID)
		}
		seen[l.ID] = true
		if !bounded(l.Min, -MaxLaneValue, MaxLaneValue) || !bounded(l.Max, -MaxLaneValue, MaxLaneValue) || l.Min >= l.Max {
			return 0, fmt.Errorf("automation node %q lane %q: min and max must be finite, in -1e6..1e6, with min < max", n.ID, l.ID)
		}
		if len(l.Points) > MaxLanePoints {
			return 0, fmt.Errorf("automation node %q lane %q has more than %d points", n.ID, l.ID, MaxLanePoints)
		}
		points += len(l.Points)
		for j, p := range l.Points {
			if !bounded(p.Beat, 0, MaxPointBeat) || (j > 0 && p.Beat <= l.Points[j-1].Beat) {
				return 0, fmt.Errorf("automation node %q lane %q point %d: beat must be finite, in 0..%g and greater than the previous point's", n.ID, l.ID, j, float64(MaxPointBeat))
			}
			if !bounded(p.Value, l.Min, l.Max) {
				return 0, fmt.Errorf("automation node %q lane %q point %d: value must be within min..max (%g..%g)", n.ID, l.ID, j, l.Min, l.Max)
			}
			switch p.Curve {
			case "", CurveLinear, CurveStep, CurveSmooth, CurveExp:
			default:
				return 0, fmt.Errorf("automation node %q lane %q point %d: curve must be linear, step, smooth or exp", n.ID, l.ID, j)
			}
		}
	}
	return points, nil
}

// LaneSegment evaluates the segment curve from value a (at fraction 0) to b
// (at 1). It is the reference the engine's per-sample evaluation matches.
func LaneSegment(curve string, a, b, fraction float64) float64 {
	switch curve {
	case CurveStep:
		return a
	case CurveSmooth:
		return a + (b-a)*(1-math.Cos(math.Pi*fraction))/2
	case CurveExp:
		// In the log domain: b/a and a·exp(…) overflow for extreme valid
		// values (1e-310 → 1e6), log(b) − log(a) and exp(log a + …) do not.
		if a > 0 && b > 0 {
			if fraction == 0 {
				return a
			}
			return math.Exp(math.Log(a) + fraction*(math.Log(b)-math.Log(a)))
		}
	}
	return a + (b-a)*fraction
}
