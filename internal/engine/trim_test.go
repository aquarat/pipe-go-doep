package engine

import (
	"context"
	"math"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

func trimScore(scale, offset *float64) *score.Document {
	return &score.Document{Version: 1, Title: "trim", SampleRate: 8000, BPM: 120, Beats: 0.5, Seed: 1,
		Nodes: []score.Node{{ID: "cv", Type: "constant", Params: map[string]float64{"value": 0.25}},
			{ID: "amp", Type: "vca", Params: map[string]float64{"gain": 1}}},
		Connections: []score.Connection{{From: "cv.out", To: "amp.in", Scale: scale, Offset: offset}},
		Output:      score.Output{Left: "amp.out", Right: "amp.out", Gain: 1}}
}

func ptr(x float64) *float64 { return &x }

func TestCableTrimScalesAndOffsetsTheSource(t *testing.T) {
	for _, c := range []struct {
		scale, offset *float64
		want          float64
	}{
		{nil, nil, 0.25},
		{ptr(2), nil, 0.5},
		{nil, ptr(-0.1), 0.15},
		{ptr(-2), ptr(0.75), 0.25},
		{ptr(0), ptr(0.3), 0.3},
	} {
		p, err := Compile(trimScore(c.scale, c.offset))
		if err != nil {
			t.Fatal(err)
		}
		left, right := p.tick()
		if math.Abs(left-c.want) > 1e-12 || left != right {
			t.Fatalf("scale %v offset %v: got %g want %g", c.scale, c.offset, left, c.want)
		}
	}
}

func TestCableTrimDoesNotAllocatePerSample(t *testing.T) {
	p, err := Compile(trimScore(ptr(3), ptr(1)))
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(1000, func() { p.tick() }); n != 0 {
		t.Fatalf("tick allocates %g times", n)
	}
}

// A trim-only edit is a parameter change: the live stream keeps its state and
// position and applies the new trim at once, and seeking renders the new trim.
func TestLiveTrimUpdateIsNotStructural(t *testing.T) {
	d := testScore()
	s := mustStream(t, d)
	mustRead(t, s, 300)
	osc := s.patch.units[1].module
	d.Connections[0].Scale, d.Connections[0].Offset = ptr(0.5), ptr(0.01)
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if s.Position() != 300 || s.patch.units[1].module != osc {
		t.Fatal("trim update rebuilt the patch")
	}
	if c := s.patch.units[0].cables[0]; c.scale != 0.5 || c.offset != 0.01 {
		t.Fatalf("trim not applied: %+v", c)
	}
	fresh := mustStream(t, d)
	if err := s.Seek(context.Background(), 100); err != nil {
		t.Fatal(err)
	}
	if err := fresh.Seek(context.Background(), 100); err != nil {
		t.Fatal(err)
	}
	a, b := mustRead(t, s, 64), mustRead(t, fresh, 64)
	for i := range a {
		if a[i] != b[i] {
			t.Fatalf("seek after trim edit differs at %d", i)
		}
	}
	// Moving a cable is still structural.
	if sameStructure(s.document, func() *score.Document {
		e := *d
		e.Connections = []score.Connection{{From: "osc.out", To: "amp.gain"}}
		return &e
	}()) {
		t.Fatal("rerouted cable treated as a parameter change")
	}
}
