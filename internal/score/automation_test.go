package score

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func automationFixture() *Document {
	d := fixture()
	d.Nodes = append(d.Nodes, Node{ID: "auto", Type: "automation", Lanes: []Lane{
		{ID: "cutoff", Min: 200, Max: 8000, Points: []Point{{Beat: 0, Value: 400}, {Beat: 16, Value: 6000, Curve: "smooth"}, {Beat: 24, Value: 6000, Curve: "step"}}},
		{ID: "empty", Min: -1, Max: 1},
	}})
	d.Connections = append(d.Connections, Connection{From: "auto.cutoff", To: "osc.freq"})
	d.Connections = d.Connections[1:]
	return d
}

func TestAutomationLanesRoundTrip(t *testing.T) {
	b, err := json.Marshal(automationFixture())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"lanes":[{"id":"cutoff","min":200,"max":8000,"points":[{"beat":0,"value":400},{"beat":16,"value":6000,"curve":"smooth"}`) || strings.Count(string(b), `"lanes"`) != 1 {
		t.Fatalf("lanes JSON: %s", b)
	}
	d, err := Parse(strings.NewReader(string(b)))
	if err != nil {
		t.Fatal(err)
	}
	if l := d.Nodes[2].Lanes; len(l) != 2 || l[0].Points[2].Curve != CurveStep || len(l[1].Points) != 0 {
		t.Fatalf("parsed lanes %+v", l)
	}
	// Points may be omitted or null; unknown fields anywhere in a lane are rejected.
	valid := string(b)
	for _, ok := range []string{
		strings.Replace(valid, `"min":-1,"max":1,"points":null`, `"min":-1,"max":1`, 1),
		strings.Replace(valid, `"min":-1,"max":1,"points":null`, `"min":-1,"max":1,"points":[]`, 1),
	} {
		if _, err := Parse(strings.NewReader(ok)); err != nil {
			t.Errorf("rejected %v", err)
		}
	}
	for name, bad := range map[string]string{
		"unknown lane field":  strings.Replace(valid, `"id":"cutoff"`, `"id":"cutoff","typo":1`, 1),
		"unknown point field": strings.Replace(valid, `"beat":16,`, `"beat":16,"typo":1,`, 1),
		"points not array":    strings.Replace(valid, `"points":null`, `"points":"x"`, 1),
		"lanes not array":     strings.Replace(valid, `"lanes":[`, `"lanes":{"x":[`, 1),
		"huge number":         strings.Replace(valid, `"value":400`, `"value":1e400`, 1),
		"curve not string":    strings.Replace(valid, `"curve":"smooth"`, `"curve":3`, 1),
	} {
		if _, err := Parse(strings.NewReader(bad)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestAutomationLaneValidation(t *testing.T) {
	if err := automationFixture().Validate(); err != nil {
		t.Fatal(err)
	}
	lanes := func(n int, points int) []Lane {
		out := make([]Lane, n)
		for i := range out {
			out[i] = Lane{ID: "l" + strings.Repeat("x", i), Min: 0, Max: 1, Points: make([]Point, points)}
			for j := range out[i].Points {
				out[i].Points[j].Beat = float64(j)
			}
		}
		return out
	}
	for name, edit := range map[string]func(*Document){
		"8 lanes":      func(d *Document) { d.Nodes[2].Lanes = lanes(8, 0); d.Connections = d.Connections[:0] },
		"4096 points":  func(d *Document) { d.Nodes[2].Lanes[1].Points = lanes(1, 4096)[0].Points },
		"16384 points": func(d *Document) { d.Nodes[2].Lanes = lanes(4, 4096); d.Connections = d.Connections[:0] },
		"exp to zero": func(d *Document) {
			d.Nodes[2].Lanes[1].Points = []Point{{Beat: 0, Value: 0, Curve: "exp"}, {Beat: 1, Value: 1}}
		},
		"linear explicit": func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Curve = "linear" },
		"edges of range": func(d *Document) {
			d.Nodes[2].Lanes[1] = Lane{ID: "e", Min: -1e6, Max: 1e6, Points: []Point{{Beat: 0, Value: -1e6}, {Beat: 1e6, Value: 1e6}}}
		},
		"point past the song end": func(d *Document) { d.Nodes[2].Lanes[0].Points[2].Beat = 4000 },
	} {
		d := automationFixture()
		edit(d)
		if err := d.Validate(); err != nil {
			t.Errorf("%s rejected: %v", name, err)
		}
	}
	for name, edit := range map[string]func(*Document){
		"lanes on sine":       func(d *Document) { d.Nodes[1].Lanes = []Lane{{ID: "x", Min: 0, Max: 1}} },
		"empty lanes on sine": func(d *Document) { d.Nodes[1].Lanes = []Lane{} },
		"no lanes":            func(d *Document) { d.Nodes[2].Lanes = nil },
		"9 lanes":             func(d *Document) { d.Nodes[2].Lanes = lanes(9, 0) },
		"params":              func(d *Document) { d.Nodes[2].Params = map[string]float64{"gain": 1} },
		"track":               func(d *Document) { d.Nodes[2].Track = "melody" },
		"duplicate id":        func(d *Document) { d.Nodes[2].Lanes[1].ID = "cutoff" },
		"empty id":            func(d *Document) { d.Nodes[2].Lanes[1].ID = "" },
		"dotted id":           func(d *Document) { d.Nodes[2].Lanes[1].ID = "a.b" },
		"long id":             func(d *Document) { d.Nodes[2].Lanes[1].ID = strings.Repeat("a", 65) },
		"min equals max":      func(d *Document) { d.Nodes[2].Lanes[1].Min = 1 },
		"min above max":       func(d *Document) { d.Nodes[2].Lanes[1].Min = 2 },
		"min NaN":             func(d *Document) { d.Nodes[2].Lanes[1].Min = math.NaN() },
		"max +Inf":            func(d *Document) { d.Nodes[2].Lanes[1].Max = math.Inf(1) },
		"max beyond 1e6":      func(d *Document) { d.Nodes[2].Lanes[1].Max = 1e6 + 1 },
		"min beyond -1e6":     func(d *Document) { d.Nodes[2].Lanes[1].Min = -1e6 - 1 },
		"4097 points":         func(d *Document) { d.Nodes[2].Lanes[1].Points = lanes(1, 4097)[0].Points },
		"16385 points": func(d *Document) {
			d.Nodes[2].Lanes = append(lanes(4, 4096), lanes(1, 1)[0])
			d.Nodes[2].Lanes[4].ID = "extra"
		},
		"16385 across nodes": func(d *Document) {
			d.Nodes[2].Lanes = lanes(4, 4096)
			d.Nodes = append(d.Nodes, Node{ID: "more", Type: "automation", Lanes: lanes(1, 1)})
		},
		"unsorted":             func(d *Document) { d.Nodes[2].Lanes[0].Points[1].Beat = 30 },
		"equal beats":          func(d *Document) { d.Nodes[2].Lanes[0].Points[1].Beat = 0 },
		"negative beat":        func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Beat = -1 },
		"beat NaN":             func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Beat = math.NaN() },
		"beat beyond the cap":  func(d *Document) { d.Nodes[2].Lanes[0].Points[2].Beat = 1e6 + 1 },
		"beat +Inf":            func(d *Document) { d.Nodes[2].Lanes[0].Points[2].Beat = math.Inf(1) },
		"value below min":      func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Value = 199 },
		"value above max":      func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Value = 8001 },
		"value NaN":            func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Value = math.NaN() },
		"unknown curve":        func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Curve = "cubic" },
		"curve case sensitive": func(d *Document) { d.Nodes[2].Lanes[0].Points[0].Curve = "Step" },
	} {
		d := automationFixture()
		edit(d)
		if err := d.Validate(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestLaneSegmentShapes(t *testing.T) {
	for _, c := range []struct {
		curve      string
		a, b, f, v float64
	}{
		{"", 2, 4, .5, 3}, {CurveLinear, 2, 4, .25, 2.5}, {CurveStep, 2, 4, .99, 2},
		{CurveSmooth, -2, 6, .5, 2}, {CurveSmooth, 0, 1, .25, (1 - math.Cos(math.Pi/4)) / 2},
		{CurveExp, 1, 100, .5, 10}, {CurveExp, 0, 1, .5, .5}, {CurveExp, -4, 4, .25, -2}, {CurveExp, 6, 0, .5, 3},
	} {
		if got := LaneSegment(c.curve, c.a, c.b, c.f); math.Abs(got-c.v) > 1e-12 {
			t.Errorf("%q %g→%g at %g: %g, want %g", c.curve, c.a, c.b, c.f, got, c.v)
		}
	}
}
