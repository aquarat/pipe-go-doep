package score

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

func integer(x int) *int { return &x }

func midiHz(n float64) float64 { return 440 * math.Exp2((n-69)/12) }

// fxFixture is a one-track score at 8 kHz and 120 BPM: 4000 samples per beat.
func fxFixture(steps ...Step) *Document {
	d := fixture()
	d.Beats = 16
	d.Tracks[0].Patterns["a"] = steps
	return d
}

func compile(t *testing.T, d *Document) []Event {
	t.Helper()
	events, err := d.CompileTrack("melody")
	if err != nil {
		t.Fatal(err)
	}
	return events
}

func TestOrderEntryJSONBothForms(t *testing.T) {
	var order []OrderEntry
	if err := json.Unmarshal([]byte(`["a", {"pattern": "b", "transpose": -5}, {"pattern": "c"}, {"pattern": "d", "transpose": 0}]`), &order); err != nil {
		t.Fatal(err)
	}
	want := []OrderEntry{{"a", 0}, {"b", -5}, {"c", 0}, {"d", 0}}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("entry %d = %+v, want %+v", i, order[i], want[i])
		}
	}
	b, err := json.Marshal(order)
	if err != nil {
		t.Fatal(err)
	}
	// Zero transpose is written as a plain name so old scores keep their shape.
	if string(b) != `["a",{"pattern":"b","transpose":-5},"c","d"]` {
		t.Fatalf("marshalled %s", b)
	}
	var again []OrderEntry
	if err := json.Unmarshal(b, &again); err != nil || len(again) != 4 || again[1] != want[1] {
		t.Fatalf("round trip %v %+v", err, again)
	}
	for _, bad := range []string{`[1]`, `[{"pattern": "a", "typo": 1}]`, `[{"pattern": "a", "transpose": 1.5}]`, `[["a"]]`, `[true]`, `[null]`} {
		if err := json.Unmarshal([]byte(bad), &order); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

func TestParseRoundTripsFXGrooveAndChains(t *testing.T) {
	src := `{"version":1,"sample_rate":8000,"bpm":120,"beats":8,"seed":7,
	"tracks":[{"id":"melody","transpose":0,"groove":{"grid":0.25,"weights":[7,5]},
	"patterns":{"a":[{"note":"C4","beats":1,"fx":{"arp":[0,4,7],"arp_speed":0.125,"slide":0.25,"vibrato_depth":0.5,"vibrato_rate":5,"retrigger":2,"delay":0.25,"cut":0.5,"chance":0.5,"every":2,"every_offset":1}}]},
	"order":["a",{"pattern":"a","transpose":7}]}],
	"nodes":[{"id":"seq","type":"sequence","track":"melody"}],"connections":[],
	"output":{"left":"seq.freq","right":"seq.freq","gain":0}}`
	d, err := Parse(strings.NewReader(src))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	again, err := Parse(strings.NewReader(string(b)))
	if err != nil {
		t.Fatal(err)
	}
	fx := again.Tracks[0].Patterns["a"][0].FX
	if fx == nil || len(fx.Arp) != 3 || *fx.EveryOffset != 1 || *fx.Retrigger != 2 || again.Tracks[0].Order[1] != (OrderEntry{"a", 7}) || again.Tracks[0].Groove.Weights[1] != 5 {
		t.Fatalf("round trip lost data: %s", b)
	}
	for name, mutation := range map[string][2]string{
		"unknown fx key":     {`"cut":0.5`, `"cut":0.5,"typo":1`},
		"unknown groove key": {`"grid":0.25`, `"grid":0.25,"swing":1`},
		"fractional every":   {`"every":2`, `"every":2.5`},
		"fractional arp":     {`[0,4,7]`, `[0,4.5,7]`},
	} {
		if _, err := Parse(strings.NewReader(strings.Replace(src, mutation[0], mutation[1], 1))); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestFXGrooveAndChainValidation(t *testing.T) {
	step := func(fx StepFX) func(*Document) {
		return func(d *Document) { d.Tracks[0].Patterns["a"][0].FX = &fx }
	}
	for name, edit := range map[string]func(*Document){
		"empty arp":          step(StepFX{Arp: []int{}}),
		"long arp":           step(StepFX{Arp: make([]int, 9)}),
		"arp offset":         step(StepFX{Arp: []int{0, 49}}),
		"arp speed low":      step(StepFX{ArpSpeed: number(0.0009)}),
		"arp speed high":     step(StepFX{ArpSpeed: number(4.1)}),
		"slide negative":     step(StepFX{Slide: number(-1)}),
		"slide nan":          step(StepFX{Slide: number(math.NaN())}),
		"vibrato depth":      step(StepFX{VibratoDepth: number(12.5)}),
		"vibrato rate":       step(StepFX{VibratoRate: number(51)}),
		"retrigger zero":     step(StepFX{Retrigger: integer(0)}),
		"retrigger high":     step(StepFX{Retrigger: integer(65)}),
		"delay negative":     step(StepFX{Delay: number(-0.1)}),
		"delay step length":  step(StepFX{Delay: number(1)}),
		"cut zero":           step(StepFX{Cut: number(0)}),
		"cut inf":            step(StepFX{Cut: number(math.Inf(1))}),
		"chance high":        step(StepFX{Chance: number(1.01)}),
		"every zero":         step(StepFX{Every: integer(0)}),
		"every high":         step(StepFX{Every: integer(65)}),
		"offset not < every": step(StepFX{Every: integer(4), EveryOffset: integer(4)}),
		"offset alone":       step(StepFX{EveryOffset: integer(1)}),
		"offset negative":    step(StepFX{Every: integer(2), EveryOffset: integer(-1)}),
		"bad fx on rest": func(d *Document) {
			d.Tracks[0].Patterns["a"] = []Step{{Note: ".", Beats: 1, FX: &StepFX{Retrigger: integer(0)}}}
		},
		"groove grid":    func(d *Document) { d.Tracks[0].Groove = &Groove{Grid: 0, Weights: []float64{1}} },
		"groove grid hi": func(d *Document) { d.Tracks[0].Groove = &Groove{Grid: 65, Weights: []float64{1}} },
		"groove none":    func(d *Document) { d.Tracks[0].Groove = &Groove{Grid: 1} },
		"groove many":    func(d *Document) { d.Tracks[0].Groove = &Groove{Grid: 1, Weights: make([]float64, 17)} },
		"groove weight":  func(d *Document) { d.Tracks[0].Groove = &Groove{Grid: 1, Weights: []float64{1, 0.001}} },
		"chain range":    func(d *Document) { d.Tracks[0].Order = []OrderEntry{{"a", 49}} },
		"chain range lo": func(d *Document) { d.Tracks[0].Order = []OrderEntry{{"a", -49}} },
		// A4 (69) + 12 track + 47 chain = 128.
		"chain midi high": func(d *Document) { d.Tracks[0].Transpose = 12; d.Tracks[0].Order = []OrderEntry{{"a", 47}} },
		"chain midi low": func(d *Document) {
			d.Tracks[0].Patterns["a"] = []Step{{Note: "C0", Beats: 1}, {Note: "C5", Beats: 1}}
			d.Tracks[0].Order = []OrderEntry{{"a", 0}, {"a", -13}}
		},
	} {
		t.Run(name, func(t *testing.T) {
			d := fixture()
			edit(d)
			if err := d.Validate(); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	ok := fixture()
	ok.Tracks[0].Transpose = 12
	ok.Tracks[0].Order = []OrderEntry{{"a", 46}, {"a", -48}}
	ok.Tracks[0].Patterns["a"][0].FX = &StepFX{Arp: []int{-48, 48, 0, 0, 0, 0, 0, 0}, ArpSpeed: number(0.001), Slide: number(5000), VibratoDepth: number(12), VibratoRate: number(0), Retrigger: integer(64), Delay: number(0.999), Cut: number(5000), Chance: number(0), Every: integer(64), EveryOffset: integer(63)}
	ok.Tracks[0].Groove = &Groove{Grid: 64, Weights: []float64{0.01, 100, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1}}
	if err := ok.Validate(); err != nil {
		t.Fatalf("boundary values rejected: %v", err)
	}
	// A chain that would be out of range on a rest-only pattern is harmless.
	rest := fixture()
	rest.Tracks[0].Patterns["r"] = []Step{{Note: ".", Beats: 1}}
	rest.Tracks[0].Order = append(rest.Tracks[0].Order, OrderEntry{"r", 48})
	if err := rest.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestRetriggerCountsTowardEventLimit(t *testing.T) {
	d := fixture()
	repeatPattern(d, "A4", 1024, MaxEvents/1024/4)
	d.Tracks[0].Patterns["a"][0].FX = &StepFX{Retrigger: integer(4)}
	if err := d.Validate(); err != nil {
		t.Fatalf("below limit rejected: %v", err)
	}
	for i := range d.Tracks[0].Patterns["a"] {
		d.Tracks[0].Patterns["a"][i].FX = &StepFX{Retrigger: integer(5)}
	}
	if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "retrigger") {
		t.Fatalf("retrigger expansion not counted: %v", err)
	}
	// Retrigger on rests is ignored and does not count.
	for i := range d.Tracks[0].Patterns["a"] {
		d.Tracks[0].Patterns["a"][i].Note = "."
	}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestRetriggerDelayAndCutTiming(t *testing.T) {
	// One-beat step = 4000 samples; gate 1 so the step sounds for all of it.
	events := compile(t, fxFixture(
		Step{Note: "A4", Beats: 1, Gate: number(1), FX: &StepFX{Retrigger: integer(4)}},
		Step{Note: "A4", Beats: 1, FX: &StepFX{Delay: number(0.25)}},                    // gate end 0.85
		Step{Note: "A4", Beats: 1, FX: &StepFX{Delay: number(0.25), Cut: number(0.25)}}, // ends at 0.5
		Step{Note: "A4", Beats: 1, FX: &StepFX{Cut: number(2)}},                         // later than gate: no effect
		Step{Note: "A4", Beats: 1, FX: &StepFX{Delay: number(0.9)}},                     // starts after gate end: silent
		Step{Note: "A4", Beats: 1, Gate: number(0.5), FX: &StepFX{Retrigger: integer(3), Delay: number(0.2)}},
	))
	want := [][2]int64{{0, 1000}, {1000, 2000}, {2000, 3000}, {3000, 4000}, {5000, 7400}, {9000, 10000}, {12000, 15400}, {20800, 21200}, {21200, 21600}, {21600, 22000}}
	if len(events) != len(want) {
		t.Fatalf("got %d events: %+v", len(events), events)
	}
	for i, w := range want {
		if events[i].Start != w[0] || events[i].End != w[1] || events[i].Frequency != 440 {
			t.Errorf("event %d = %d..%d, want %d..%d", i, events[i].Start, events[i].End, w[0], w[1])
		}
	}
	// Retrigger hits that crowd onsets get an actionable error.
	d := fxFixture(Step{Note: "A4", Beats: 0.001, FX: &StepFX{Retrigger: integer(3)}})
	if _, err := d.CompileTrack("melody"); err == nil || !strings.Contains(err.Error(), "reduce retrigger") {
		t.Fatalf("crowded retrigger: %v", err)
	}
}

func TestChanceIsDeterministicAndSeeded(t *testing.T) {
	d := fxFixture(Step{Note: "A4", Beats: 0.0625, Gate: number(0.5), FX: &StepFX{Chance: number(0.5)}})
	d.Tracks[0].Order = Order(make([]string, 256)...)
	for i := range d.Tracks[0].Order {
		d.Tracks[0].Order[i].Pattern = "a"
	}
	first, second := compile(t, d), compile(t, d)
	if len(first) != len(second) {
		t.Fatal("chance not deterministic")
	}
	for i := range first {
		if first[i] != second[i] {
			t.Fatal("chance not deterministic")
		}
	}
	if len(first) < 96 || len(first) > 160 {
		t.Fatalf("chance 0.5 played %d of 256", len(first))
	}
	d.Seed = 99
	other := compile(t, d)
	same := len(other) == len(first)
	for i := 0; same && i < len(first); i++ {
		same = first[i] == other[i]
	}
	if same {
		t.Fatal("seed does not change chance outcomes")
	}
	d.Tracks[0].Patterns["a"][0].FX.Chance = number(0)
	if len(compile(t, d)) != 0 {
		t.Fatal("chance 0 played")
	}
	d.Tracks[0].Patterns["a"][0].FX.Chance = number(1)
	if len(compile(t, d)) != 256 {
		t.Fatal("chance 1 skipped")
	}
}

func TestEveryCountsPassesOfEachPattern(t *testing.T) {
	d := fxFixture(Step{Note: "A4", Beats: 1, FX: &StepFX{Every: integer(3), EveryOffset: integer(1)}})
	d.Tracks[0].Patterns["b"] = []Step{{Note: "C4", Beats: 1}}
	// Passes of "a": 0 1 2 3 4 5 6 (b entries do not count; transpose does not matter).
	d.Tracks[0].Order = []OrderEntry{{"a", 0}, {"b", 0}, {"a", 2}, {"a", 0}, {"b", 0}, {"a", 0}, {"a", 0}, {"a", 0}, {"a", 0}}
	events := compile(t, d)
	var starts []int64
	for _, e := range events {
		if e.Frequency != midiHz(60) {
			starts = append(starts, e.Start/4000)
		}
	}
	// "a" passes 1 and 4 are at beats 2 (entry 2) and 6 (entry 6).
	if len(starts) != 2 || starts[0] != 2 || starts[1] != 6 {
		t.Fatalf("every/offset played at beats %v", starts)
	}
	if events[1].Frequency != midiHz(71) {
		t.Fatalf("chain transpose not applied: %g", events[1].Frequency)
	}
}

func TestGrooveWarpKeepsCycleBoundaries(t *testing.T) {
	// Swing 2:1 on eighth notes: off-beats land at 2/3 of the beat.
	steps := make([]Step, 8)
	for i := range steps {
		steps[i] = Step{Note: "A4", Beats: 0.5, Gate: number(1)}
	}
	d := fxFixture(steps...)
	d.Tracks[0].Groove = &Groove{Grid: 0.5, Weights: []float64{2, 1}}
	events := compile(t, d)
	for i, e := range events {
		want := int64(i/2) * 4000
		if i%2 == 1 {
			want += 2667 // round(4000 * 2/3)
		}
		if e.Start != want {
			t.Errorf("event %d starts at %d, want %d", i, e.Start, want)
		}
		if i > 0 && events[i-1].End != e.Start {
			t.Errorf("gate-1 legato broken at %d", i)
		}
	}
	w := newWarp(d.Tracks[0].Groove)
	for k := 0; k < 1000; k++ {
		if got := w.at(float64(k)); got != float64(k) {
			t.Fatalf("cycle boundary %d warped to %v", k, got)
		}
	}
	// Monotonic within a cycle, and an uneven 3-slot groove still closes its cycle.
	w = newWarp(&Groove{Grid: 0.1, Weights: []float64{7, 5, 3.3}})
	last := -1.0
	for b := 0.0; b < 3; b += 0.01 {
		got := w.at(b)
		if got < last {
			t.Fatalf("warp not monotonic at %v", b)
		}
		last = got
	}
	if got := w.at(0.3 * 7); math.Abs(got-2.1) > 1e-12 {
		t.Fatalf("cycle 7 boundary warped to %v", got)
	}
}

func TestPitchEffectsAtSampleLevel(t *testing.T) {
	// 4000 samples per beat; arp entries every 0.25 beat = 1000 samples.
	d := fxFixture(
		Step{Note: "A4", Beats: 1, Gate: number(1), FX: &StepFX{Arp: []int{0, 12, 7}, ArpSpeed: number(0.25), Retrigger: integer(2)}},
		Step{Note: "A5", Beats: 1, FX: &StepFX{Slide: number(0.5)}},
		Step{Note: "A4", Beats: 1, FX: &StepFX{VibratoDepth: number(1), VibratoRate: number(2)}},
	)
	events := compile(t, d)
	if len(events) != 4 || events[0].FX != events[1].FX {
		t.Fatalf("retrigger hits must share one pitch FX: %+v", events)
	}
	for _, c := range []struct {
		sample int64
		hz     float64
	}{{0, 440}, {999, 440}, {1000, 880}, {1999, 880}, {2000, midiHz(76)}, {3000, 440}, {3999, 440}} {
		e := &events[0]
		if c.sample >= 2000 {
			e = &events[1] // Second hit: arp phase runs on from the step onset.
		}
		if got := e.PitchAt(c.sample); math.Abs(got-c.hz) > 1e-9 {
			t.Errorf("arp at %d = %g, want %g", c.sample, got, c.hz)
		}
	}
	slide := events[2]
	// Slides from the arp's pitch at the sample before onset (440 Hz, entry 0 at 3999).
	if slide.FX.SlideFrom != 440 || slide.FX.SlideSamples != 2000 {
		t.Fatalf("slide %+v", slide.FX)
	}
	for _, c := range []struct {
		sample int64
		semis  float64
	}{{4000, 69}, {4500, 72}, {5000, 75}, {5999, 69 + 12*1999.0/2000}, {6000, 81}, {7000, 81}} {
		if got := slide.PitchAt(c.sample); math.Abs(got-midiHz(c.semis)) > 1e-9 {
			t.Errorf("slide at %d = %g, want %g", c.sample, got, midiHz(c.semis))
		}
	}
	vib := events[3]
	for _, s := range []int64{8000, 8500, 9000, 9001, 11000, 15000} {
		dt := float64(s - 8000)
		want := 440 * math.Exp2(math.Sin(2*math.Pi*2*dt/8000)/12)
		if got := vib.PitchAt(s); math.Abs(got-want) > 1e-9 {
			t.Errorf("vibrato at %d = %g, want %g", s, got, want)
		}
	}
	// Peak depth is one semitone.
	if got := vib.PitchAt(9000); math.Abs(got-midiHz(70)) > 1e-9 {
		t.Errorf("vibrato peak %g", got)
	}
	// No previous note: no glide.
	first := compile(t, fxFixture(Step{Note: "A4", Beats: 1, FX: &StepFX{Slide: number(1)}}))
	if first[0].PitchAt(0) != 440 || first[0].PitchAt(100) != 440 {
		t.Fatal("first note glided")
	}
	// Plain steps keep a nil FX so the engine holds frequency as before.
	if plain := compile(t, fxFixture(Step{Note: "A4", Beats: 1, FX: &StepFX{Retrigger: integer(2)}})); plain[0].FX != nil {
		t.Fatal("non-pitch fx compiled pitch data")
	}
}

func TestChainTransposeAddsToTrackTranspose(t *testing.T) {
	d := fxFixture(Step{Note: "C4", Beats: 1})
	d.Tracks[0].Transpose = -12
	d.Tracks[0].Order = []OrderEntry{{"a", 0}, {"a", 5}, {"a", -48}}
	events := compile(t, d)
	for i, want := range []float64{48, 53, 0} {
		if math.Abs(events[i].Frequency-midiHz(want)) > 1e-9 {
			t.Errorf("entry %d = %g Hz, want MIDI %g", i, events[i].Frequency, want)
		}
	}
}

func TestTidepoolExampleShowsEveryFeature(t *testing.T) {
	b, err := os.ReadFile("../../examples/tidepool-chains.json")
	if err != nil {
		t.Fatal(err)
	}
	d, err := Parse(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, track := range d.Tracks {
		seen["groove"] = seen["groove"] || track.Groove != nil
		for _, e := range track.Order {
			seen["chain"] = seen["chain"] || e.Transpose != 0
		}
		for _, pattern := range track.Patterns {
			for _, s := range pattern {
				if f := s.FX; f != nil {
					seen["arp"] = seen["arp"] || f.Arp != nil
					seen["slide"] = seen["slide"] || f.Slide != nil
					seen["vibrato"] = seen["vibrato"] || f.VibratoDepth != nil
					seen["retrigger"] = seen["retrigger"] || f.Retrigger != nil
					seen["chance"] = seen["chance"] || f.Chance != nil
					seen["every"] = seen["every"] || f.Every != nil
				}
			}
		}
		if _, err := d.CompileTrack(track.ID); err != nil {
			t.Fatal(err)
		}
	}
	for _, feature := range []string{"groove", "chain", "arp", "slide", "vibrato", "retrigger", "chance", "every"} {
		if !seen[feature] {
			t.Errorf("example does not use %s", feature)
		}
	}
}

func TestGrooveEndUsesWarpedOnset(t *testing.T) {
	// Grid 0.5, weights [1, 3]: off-beats move earlier, to 0.25 into each beat.
	// The song ends mid-cycle at 1.5 beats; the step written at 1.5 is warped
	// to 1.25, inside the song, so it plays (clipped at the end).
	steps := make([]Step, 4)
	for i := range steps {
		steps[i] = Step{Note: "A4", Beats: .5}
	}
	d := fxFixture(steps...)
	d.Beats = 1.5
	d.Tracks[0].Groove = &Groove{Grid: .5, Weights: []float64{1, 3}}
	events := compile(t, d)
	want := [][2]int64{{0, 850}, {1000, 3550}, {4000, 4850}, {5000, 6000}} // Default gate 0.85.
	if len(events) != len(want) {
		t.Fatalf("got %d events: %+v", len(events), events)
	}
	for i, w := range want {
		if events[i].Start != w[0] || events[i].End != w[1] {
			t.Errorf("event %d = %d..%d, want %d..%d", i, events[i].Start, events[i].End, w[0], w[1])
		}
	}
	// Late-swung grooves still stop at the end: [3, 1] pushes 1.5 to 1.75.
	d.Tracks[0].Groove.Weights = []float64{3, 1}
	if n := len(compile(t, d)); n != 3 {
		t.Fatalf("late groove: %d events", n)
	}
}

func TestGrooveInverseWarp(t *testing.T) {
	for _, g := range []*Groove{nil, {Grid: .5, Weights: []float64{2, 1, 1}}, {Grid: .1, Weights: []float64{7, 5, 3.3}}} {
		w := newWarp(g)
		for b := 0.0; b < 20; b += 0.013 {
			if got := w.inverse(w.at(b)); math.Abs(got-b) > 1e-9 {
				t.Fatalf("groove %+v: inverse(at(%v)) = %v", g, b, got)
			}
		}
	}
	d := fxFixture(Step{Note: "A4", Beats: 1})
	d.Tracks[0].Groove = &Groove{Grid: .5, Weights: []float64{2, 1, 1}}
	for _, sample := range []int64{0, 1, 2667, 16000, 16500, 99999} {
		if got := d.TrackBeatSample(&d.Tracks[0], d.TrackSampleBeat(&d.Tracks[0], sample)); got != sample {
			t.Fatalf("sample %d round-trips to %d", sample, got)
		}
	}
}
