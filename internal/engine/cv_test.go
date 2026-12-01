package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// cvScore: a constant source cabled (with an optional trim) into amp.gain,
// whose knob is given (nil = no explicit param). amp.in is 1, so the output is
// exactly the gain the VCA sees.
func cvScore(version int, knob *float64, source float64, scale, offset *float64) *score.Document {
	amp := score.Node{ID: "amp", Type: "vca", Params: map[string]float64{}}
	if knob != nil {
		amp.Params["gain"] = *knob
	}
	return &score.Document{Version: version, Title: "cv", SampleRate: 8000, BPM: 120, Beats: 0.5, Seed: 1,
		Nodes: []score.Node{{ID: "one", Type: "constant", Params: map[string]float64{"value": 1}},
			{ID: "cv", Type: "constant", Params: map[string]float64{"value": source}}, amp},
		Connections: []score.Connection{{From: "one.out", To: "amp.in"}, {From: "cv.out", To: "amp.gain", Scale: scale, Offset: offset}},
		Output:      score.Output{Left: "amp.out", Right: "amp.out", Gain: 1}}
}

func firstSample(t *testing.T, d *score.Document) float64 {
	t.Helper()
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	left, _ := p.tick()
	return left
}

func TestKnobAndCableSum(t *testing.T) {
	for _, c := range []struct {
		name          string
		version       int
		knob          *float64
		source        float64
		scale, offset *float64
		want          float64
	}{
		{"v2 knob + cable", 2, ptr(0.5), 0.25, nil, nil, 0.75},
		{"v2 knob + trimmed cable", 2, ptr(-1), 0.25, ptr(4), ptr(0.5), -1 + 0.25*4 + 0.5},
		{"v2 no knob is centred", 2, nil, 0.25, nil, nil, 0.25},
		{"v2 explicit zero knob", 2, ptr(0), 0.25, ptr(2), nil, 0.5},
		{"v2 sum clamps high", 2, ptr(10), 10, nil, nil, 16},
		{"v2 sum clamps low", 2, ptr(-10), -10, nil, nil, -16},
		{"v2 knob pulls an out-of-range cable back", 2, ptr(-5), 19, nil, nil, 14},
		{"v1 cable replaces the knob", 1, ptr(0.5), 0.25, nil, nil, 0.25},
	} {
		if got := firstSample(t, cvScore(c.version, c.knob, c.source, c.scale, c.offset)); math.Abs(got-c.want) > 1e-12 {
			t.Errorf("%s: got %g, want %g", c.name, got, c.want)
		}
	}
	// The clamp happens after the sum, not to the cable alone: 19 alone would
	// clamp to 16, and 16 − 5 = 11 is wrong.
	// Unpatched inputs are unchanged: the knob or the port default.
	d := cvScore(2, ptr(0.5), 0, nil, nil)
	d.Connections = d.Connections[:1]
	if got := firstSample(t, d); got != 0.5 {
		t.Fatalf("unpatched knob: %g", got)
	}
	delete(d.Nodes[2].Params, "gain")
	if got := firstSample(t, d); got != 1 {
		t.Fatalf("unpatched default: %g", got)
	}
}

func TestSummedProbeShowsTheClampedSum(t *testing.T) {
	s := mustStream(t, cvScore(2, ptr(10), 10, nil, nil))
	mustProbe(t, s, node("y1", "amp", "gain", "input"))
	_, probe := readProbes(t, s, 2)
	if probe[1] != 16 {
		t.Fatalf("probe %v", probe)
	}
}

func TestSummingDoesNotAllocatePerSample(t *testing.T) {
	p, err := Compile(cvScore(2, ptr(0.5), 0.25, ptr(2), ptr(0.1)))
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(1000, func() { p.tick() }); n != 0 {
		t.Fatalf("tick allocates %g times", n)
	}
}

// A v1 document with a knob and a cable on one input renders the same parsed
// (migrated to v2), compiled directly as v1, and after a round trip through
// Downgrade; and its JSON comes out as v2 without the dead knob.
func TestV1KnobAndCableMigrates(t *testing.T) {
	v1 := cvScore(1, ptr(0.5), 0.25, ptr(2), nil)
	raw, err := json.Marshal(v1)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := score.Parse(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Version != 2 || len(parsed.Nodes[2].Params) != 0 {
		t.Fatalf("not migrated: version %d params %v", parsed.Version, parsed.Nodes[2].Params)
	}
	want := renderBytes(t, v1, RenderOptions{})
	if got := renderBytes(t, parsed, RenderOptions{}); !bytes.Equal(got, want) {
		t.Fatal("migrated v1 document renders differently")
	}
	// v2 → v1 → v2: a v2 knob folds into the cable offset and back.
	v2 := cvScore(2, ptr(0.5), 0.25, ptr(2), ptr(0.125))
	summed := renderBytes(t, v2, RenderOptions{})
	down := cvScore(2, ptr(0.5), 0.25, ptr(2), ptr(0.125))
	if err := score.Downgrade(down); err != nil {
		t.Fatal(err)
	}
	if down.Version != 1 || *down.Connections[1].Offset != 0.625 || len(down.Nodes[2].Params) != 0 {
		t.Fatalf("downgrade: %+v %+v", down.Connections[1], down.Nodes[2])
	}
	// These values add exactly, so even the bits agree here.
	if !bytes.Equal(renderBytes(t, down, RenderOptions{}), summed) {
		t.Fatal("downgraded v2 document renders differently")
	}
	score.Migrate(down)
	if !bytes.Equal(renderBytes(t, down, RenderOptions{}), summed) {
		t.Fatal("re-migrated document renders differently")
	}
}

// The bundled examples are v2. Reading neon-dojo as the v1 document it was at
// 88ecdb4 (cutoff knob 3200 under a cable) must render the same samples. The
// full comparison against a build of 88ecdb4 is in the decision record.
func TestExampleRendersMatchItsV1Form(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "examples", "neon-dojo.json"))
	if err != nil {
		t.Fatal(err)
	}
	v2, err := score.Parse(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	var v1 score.Document
	if err := json.Unmarshal(b, &v1); err != nil {
		t.Fatal(err)
	}
	v1.Version = 1
	for i := range v1.Nodes {
		if v1.Nodes[i].ID == "melody_filter" {
			v1.Nodes[i].Params = map[string]float64{"cutoff": 3200}
		}
	}
	options := RenderOptions{StartBeat: 8, EndBeat: 16}
	if !bytes.Equal(renderBytes(t, &v1, options), renderBytes(t, v2, options)) {
		t.Fatal("v1 and v2 forms of neon-dojo differ")
	}
}

// A knob edit on a patched input is a parameter change: the patch and its
// state stay, and the knob part ramps over 8 ms like an unpatched knob.
func TestLiveKnobEditOnPatchedInputRamps(t *testing.T) {
	d := cvScore(2, ptr(0.25), 0.25, nil, nil)
	d.Beats = 4
	s := mustStream(t, d)
	mustRead(t, s, 100)
	amp := s.patch.units[2].module
	d.Nodes[2].Params["gain"] = 0.5
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if s.patch.units[2].module != amp || s.Position() != 100 {
		t.Fatal("knob edit rebuilt the patch")
	}
	out := mustRead(t, s, 80)
	ramp := int(math.Round(8000 * .008))
	if out[0] <= 0.5 || out[0] >= 0.75 || out[2*(ramp-1)] != 0.75 || out[2*ramp] != 0.75 {
		t.Fatalf("knob did not ramp: first %g, end %g", out[0], out[2*(ramp-1)])
	}
	for i := 1; i < ramp; i++ {
		if out[2*i] < out[2*(i-1)] {
			t.Fatal("ramp is not monotonic")
		}
	}
	// Removing the knob (centring it) is also a parameter change.
	delete(d.Nodes[2].Params, "gain")
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if out := mustRead(t, s, 80); s.patch.units[2].module != amp || out[2*79] != 0.25 {
		t.Fatalf("centred knob: %g", out[2*79])
	}
}

// Every control that became an input in v2 accepts an audio-rate cable: a
// 1 kHz sine, trimmed to sweep its range, renders finite, deterministic audio
// that differs from the unmodulated patch.
func TestConvertedInputsAcceptAudioRateCV(t *testing.T) {
	for _, c := range []struct {
		kind, input   string
		scale, offset float64
		trigger       string // input fed by a 4 Hz pulse so envelopes run
	}{
		{"adsr", "attack", .01, .011, "gate"}, {"adsr", "decay", .05, .06, "gate"},
		{"adsr", "sustain", .4, .5, "gate"}, {"adsr", "release", .05, .06, "gate"},
		{"ahd", "attack", .01, .011, "trigger"}, {"ahd", "hold", .02, .02, "trigger"}, {"ahd", "decay", .05, .06, "trigger"},
		{"mixer", "gain_a", 2, 0, ""}, {"mixer", "gain_d", 2, 0, ""},
		{"table", "step", .002, .003, "trigger"},
		{"wavetable", "bits", 7, 8, ""},
		{"sine", "tune", 12, 0, ""}, {"pulse", "tune", 12, 0, ""}, {"triangle", "tune", 12, 0, ""}, {"saw", "tune", 12, 0, ""}, {"wavetable", "tune", 12, 0, ""},
	} {
		build := func(modulated bool) *score.Document {
			d := &score.Document{Version: 2, Title: "cv", SampleRate: 8000, BPM: 120, Beats: 2, Seed: 1,
				Nodes: []score.Node{{ID: "cv", Type: "sine", Params: map[string]float64{"freq": 1000}},
					{ID: "clock", Type: "pulse", Params: map[string]float64{"freq": 4}},
					{ID: "dut", Type: c.kind, Params: map[string]float64{}}, {ID: "tone", Type: "saw", Params: map[string]float64{"freq": 220}},
					{ID: "amp", Type: "vca"}},
				Output: score.Output{Left: "amp.out", Right: "amp.out", Gain: .5}}
			switch c.kind {
			case "adsr", "ahd":
				d.Connections = append(d.Connections, score.Connection{From: "tone.out", To: "amp.in"}, score.Connection{From: "dut.out", To: "amp.gain"})
			case "mixer":
				d.Connections = append(d.Connections, score.Connection{From: "tone.out", To: "dut.a"}, score.Connection{From: "tone.out", To: "dut.d"}, score.Connection{From: "dut.out", To: "amp.in"})
			case "table":
				d.Connections = append(d.Connections, score.Connection{From: "dut.freq", To: "tone.freq"}, score.Connection{From: "tone.out", To: "amp.in"})
				d.Nodes[2].Rows = []score.Row{{Transpose: 0}, {Transpose: 7}, {Transpose: 12}}
			default:
				d.Connections = append(d.Connections, score.Connection{From: "dut.out", To: "amp.in"})
			}
			if c.trigger != "" {
				d.Connections = append(d.Connections, score.Connection{From: "clock.out", To: "dut." + c.trigger})
			}
			if modulated {
				d.Connections = append(d.Connections, score.Connection{From: "cv.out", To: "dut." + c.input, Scale: ptr(c.scale), Offset: ptr(c.offset)})
			}
			return d
		}
		plain, modulated := renderBytes(t, build(false), RenderOptions{}), renderBytes(t, build(true), RenderOptions{})
		if bytes.Equal(plain, modulated) {
			t.Errorf("%s.%s: audio-rate CV had no effect", c.kind, c.input)
		}
		if again := renderBytes(t, build(true), RenderOptions{}); !bytes.Equal(again, modulated) {
			t.Errorf("%s.%s: not deterministic", c.kind, c.input)
		}
		// Live blocks and a seek reproduce the offline render.
		s := mustStream(t, build(true))
		if err := s.Seek(context.Background(), 3001); err != nil {
			t.Fatal(err)
		}
		if err := s.Seek(context.Background(), 0); err != nil {
			t.Fatal(err)
		}
		live := collect(t, s)
		pcm := samples(modulated)
		for i, v := range live {
			if want := float32(pcm[i]) / 32767; math.Abs(float64(v-want)) > 1.0/32767*1.01 {
				t.Fatalf("%s.%s: live sample %d %g vs render %g", c.kind, c.input, i, v, want)
			}
		}
	}
}

// tune transposes by semitones; patched, knob + cable form a 1V/oct-like sum.
func TestOscillatorTuneSemitones(t *testing.T) {
	crossings := func(d *score.Document) int {
		p, err := Compile(d)
		if err != nil {
			t.Fatal(err)
		}
		n, previous := 0, 0.0
		for i := 0; i < 8000; i++ {
			left, _ := p.tick()
			if previous <= 0 && left > 0 {
				n++
			}
			previous = left
		}
		return n
	}
	tone := func(knob *float64, cable float64) *score.Document {
		osc := score.Node{ID: "osc", Type: "sine", Params: map[string]float64{"freq": 220}}
		if knob != nil {
			osc.Params["tune"] = *knob
		}
		return &score.Document{Version: 2, Title: "tune", SampleRate: 8000, BPM: 120, Beats: 2, Seed: 1,
			Nodes:       []score.Node{{ID: "cv", Type: "constant", Params: map[string]float64{"value": cable}}, osc},
			Connections: []score.Connection{{From: "cv.out", To: "osc.tune"}},
			Output:      score.Output{Left: "osc.out", Right: "osc.out", Gain: 1}}
	}
	for _, c := range []struct {
		knob  *float64
		cable float64
		want  int
	}{{nil, 0, 220}, {nil, 12, 440}, {nil, -12, 110}, {ptr(7), 5, 440}, {ptr(24), 7, 1320}, {ptr(-48), -12, 14}} {
		// 220 × 2^(−60/12) clamps to −48 semitones: 13.75 Hz.
		if got := crossings(tone(c.knob, c.cable)); math.Abs(float64(got-c.want)) > 1 {
			t.Errorf("knob %v cable %g: %d Hz, want %d", c.knob, c.cable, got, c.want)
		}
	}
}

// Automation lanes are ordinary cable sources: in v2 a lane into a patched
// input adds to its knob (and the sum clamps); a v1 document holding an
// automation node is migrated like any other (its cable replaced the knob).
func TestAutomationIntoSummedInput(t *testing.T) {
	doc := func(version int, knob *float64) *score.Document {
		d := cvScore(version, knob, 0, nil, nil)
		d.Nodes[1] = score.Node{ID: "cv", Type: "automation", Lanes: []score.Lane{{ID: "gain", Min: -1, Max: 1,
			Points: []score.Point{{Beat: 0, Value: -0.5}, {Beat: 0.5, Value: 0.5}}}}}
		d.Connections[1].From = "cv.gain"
		return d
	}
	p, err := Compile(doc(2, ptr(0.25)))
	if err != nil {
		t.Fatal(err)
	}
	first, _ := p.tick()
	if math.Abs(first-(-0.25)) > 1e-12 {
		t.Fatalf("knob 0.25 + lane −0.5 = %g", first)
	}
	// v1 with a knob under the lane's cable: parsed, migrated, same render.
	v1 := doc(1, ptr(0.25))
	raw, err := json.Marshal(v1)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := score.Parse(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Version != 2 || len(parsed.Nodes[2].Params) != 0 {
		t.Fatalf("v1 automation document not migrated: %+v", parsed.Nodes[2])
	}
	if !bytes.Equal(renderBytes(t, parsed, RenderOptions{}), renderBytes(t, v1, RenderOptions{})) {
		t.Fatal("migrated v1 automation document renders differently")
	}
}

// A patched input's knob is an offset within ±(max − min), widened to the
// input's own range; unpatched params keep their normal ranges.
func TestPatchedKnobRange(t *testing.T) {
	build := func(cutoff float64, patched bool) *score.Document {
		d := &score.Document{Version: 2, Title: "range", SampleRate: 8000, BPM: 120, Beats: 0.5, Seed: 1,
			Nodes: []score.Node{{ID: "cv", Type: "constant", Params: map[string]float64{"value": 1000}},
				{ID: "lp", Type: "lowpass", Params: map[string]float64{"cutoff": cutoff}}},
			Output: score.Output{Left: "lp.out", Right: "lp.out", Gain: 1}}
		if patched {
			d.Connections = []score.Connection{{From: "cv.out", To: "lp.cutoff"}}
		}
		return d
	}
	span := .45*8000 - 1
	for _, c := range []struct {
		cutoff  float64
		patched bool
		ok      bool
	}{{0, true, true}, {-500, true, true}, {-span, true, true}, {span, true, true}, {-span - 1, true, false}, {span + 1, true, true}, {span + 2, true, false},
		{0, false, false}, {1, false, true}, {3600, false, true}, {3601, false, false}} {
		if _, err := Compile(build(c.cutoff, c.patched)); (err == nil) != c.ok {
			t.Errorf("cutoff %g patched %v: err %v", c.cutoff, c.patched, err)
		}
	}
	// v1 documents keep v1 validation (and ignore the knob).
	d := build(-500, true)
	d.Version = 1
	if _, err := Compile(d); err == nil {
		t.Error("v1 accepted an out-of-range knob")
	}
	p, err := Compile(build(-500, true))
	if err != nil {
		t.Fatal(err)
	}
	p.tick()
	if got := p.units[1].inputs[1]; got != 500 {
		t.Fatalf("cutoff 1000 − 500 = %g", got)
	}
}

// Regression: a knob valid unpatched stays valid once the input is patched
// (the patched range is ±(max − min) widened to the input's range).
func TestKnobAtRangeTopStaysValidWhenPatched(t *testing.T) {
	for _, c := range []struct {
		typ, port, out string
		v              float64
	}{{"pulse", "duty", "out", .99}, {"lowpass", "cutoff", "out", 3600}, {"wavetable", "bits", "out", 16}, {"table", "step", "level", 10}, {"pulse", "duty", "out", -.98}} {
		d := &score.Document{Version: 2, Title: "top", SampleRate: 8000, BPM: 120, Beats: .5, Seed: 1,
			Nodes:  []score.Node{{ID: "src", Type: "constant"}, {ID: "m", Type: c.typ, Params: map[string]float64{c.port: c.v}}},
			Output: score.Output{Left: "m." + c.out, Right: "m." + c.out, Gain: .5}}
		d.Connections = []score.Connection{{From: "src.out", To: "m." + c.port}}
		if _, err := Compile(d); err != nil {
			t.Errorf("%s.%s = %g patched: %v", c.typ, c.port, c.v, err)
		}
	}
	d := cvScore(2, ptr(32.0001), 0, nil, nil) // vca gain range −16..16: span 32
	if _, err := Compile(d); err == nil {
		t.Error("accepted a knob beyond the patched range")
	}
}

// Regression: an oscillator's freq knob + cable is not clamped before tune
// scales it, so knob k renders exactly like a cable offset of k (Downgrade).
func TestFreqKnobIsClampedAfterTune(t *testing.T) {
	mk := func() *score.Document {
		return &score.Document{Version: 2, Title: "tune", SampleRate: 8000, BPM: 120, Beats: 1, Seed: 1,
			Nodes: []score.Node{{ID: "src", Type: "constant", Params: map[string]float64{"value": 3550}},
				{ID: "osc", Type: "saw", Params: map[string]float64{"freq": 100, "tune": -12}}},
			Connections: []score.Connection{{From: "src.out", To: "osc.freq"}},
			Output:      score.Output{Left: "osc.out", Right: "osc.out", Gain: .5}}
	}
	knobbed, down := mk(), mk()
	if err := score.Downgrade(down); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(renderBytes(t, knobbed, RenderOptions{}), renderBytes(t, down, RenderOptions{})) {
		t.Fatal("freq knob + tune differs from its downgraded offset")
	}
	// The same as an unsummed 3650 Hz cable, which the module clamps only
	// after tune: 1825 Hz, not 3600 Hz an octave down.
	plain := mk()
	plain.Nodes[0].Params["value"] = 3650
	delete(plain.Nodes[1].Params, "freq")
	if !bytes.Equal(renderBytes(t, knobbed, RenderOptions{}), renderBytes(t, plain, RenderOptions{})) {
		t.Fatal("freq knob + cable was clamped before tune")
	}
}
