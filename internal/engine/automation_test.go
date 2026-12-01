package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"reflect"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// autoScore: 8 kHz, 120 BPM (4000 samples per beat), 8 beats and a 0.5 s
// tail. An automation node sweeps a lowpass on a sequenced saw (left) and
// its level lane is the right channel itself, so the PCM shows lane values.
func autoScore() *score.Document {
	d := testScore()
	d.Beats, d.TailSeconds, d.Output.Gain = 8, .5, 1
	d.Tracks = []score.Track{{ID: "lead", Patterns: map[string][]score.Step{"p": {
		{Note: "A3", Beats: .5}, {Note: "C4", Beats: .75}, {Note: ".", Beats: .25}, {Note: "E4", Beats: .5},
	}}, Order: score.Order("p", "p", "p", "p")}}
	d.Nodes = []score.Node{
		{ID: "seq", Type: "sequence", Track: "lead"},
		{ID: "osc", Type: "saw"},
		{ID: "env", Type: "adsr", Params: map[string]float64{"attack": .002, "decay": .05, "sustain": .5, "release": .05}},
		{ID: "amp", Type: "vca"},
		{ID: "filter", Type: "lowpass"},
		{ID: "auto", Type: "automation", Lanes: []score.Lane{
			{ID: "cutoff", Min: 100, Max: 3500, Points: []score.Point{{Beat: 0, Value: 300}, {Beat: 2, Value: 3000, Curve: "smooth"}, {Beat: 4, Value: 3000, Curve: "step"}, {Beat: 5, Value: 800, Curve: "exp"}, {Beat: 7, Value: 2000}}},
			{ID: "level", Min: 0, Max: 1, Points: []score.Point{{Beat: .5, Value: .1}, {Beat: 3, Value: .9, Curve: "exp"}, {Beat: 5.25, Value: .4, Curve: "step"}, {Beat: 6.5, Value: .6}}},
		}},
	}
	d.Connections = []score.Connection{
		{From: "seq.freq", To: "osc.freq"}, {From: "seq.gate", To: "env.gate"}, {From: "seq.trigger", To: "env.trigger"},
		{From: "osc.out", To: "amp.in"}, {From: "env.out", To: "amp.gain"}, {From: "amp.out", To: "filter.in"},
		{From: "auto.cutoff", To: "filter.cutoff"},
	}
	d.Output = score.Output{Left: "filter.out", Right: "auto.level", Gain: 1}
	return d
}

// laneRun ticks a fresh patch n times and returns unit's outputs per sample.
func laneRun(t *testing.T, d *score.Document, unit, n int) [][]float64 {
	t.Helper()
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	out := make([][]float64, n)
	for i := range out {
		p.tick()
		out[i] = append([]float64(nil), p.units[unit].outputs...)
	}
	return out
}

func TestAutomationCurvesAtExactSamples(t *testing.T) {
	d := testScore()
	d.Beats = 8
	d.Nodes = []score.Node{{ID: "auto", Type: "automation", Lanes: []score.Lane{
		{ID: "v", Min: -10, Max: 10, Points: []score.Point{
			{Beat: 1, Value: 2}, {Beat: 2, Value: 4, Curve: "step"}, {Beat: 3, Value: -2, Curve: "smooth"},
			{Beat: 4, Value: 6, Curve: "exp"}, {Beat: 5, Value: 1, Curve: "exp"}, {Beat: 6, Value: 0}}},
		{ID: "empty", Min: 3, Max: 5},
		{ID: "single", Min: 0, Max: 10, Points: []score.Point{{Beat: 2, Value: 7, Curve: "smooth"}}},
	}}}
	d.Connections = nil
	d.Output = score.Output{Left: "auto.v", Right: "auto.empty", Gain: 1}
	got := laneRun(t, d, 0, 30000)
	// Independent per-segment formulas (beats are 4000 samples).
	want := func(n int) float64 {
		f := float64(n%4000) / 4000
		switch {
		case n < 4000:
			return 2 // before the first point: its value
		case n < 8000:
			return 2 + 2*f
		case n < 12000:
			return 4 // step holds
		case n < 16000:
			return -2 + 8*(1-math.Cos(math.Pi*f))/2
		case n < 20000:
			return 6 * math.Pow(1.0/6, f)
		case n < 24000:
			return 1 - f // exp to 0 falls back to linear
		}
		return 0 // after the last point: its value
	}
	for n, v := range got {
		if math.Abs(v[0]-want(n)) > 1e-12 || v[1] != 3 || v[2] != 7 {
			t.Fatalf("sample %d: %v, want v=%g empty=3 single=7", n, v, want(n))
		}
	}
	for n, v := range map[int]float64{3999: 2, 4000: 2, 6000: 3, 7999: 2 + 2*3999.0/4000, 8000: 4, 11999: 4, 12000: -2, 14000: 2, 16000: 6, 18000: math.Sqrt(6), 20000: 1, 22000: .5, 24000: 0, 29999: 0} {
		if math.Abs(got[n][0]-v) > 1e-12 {
			t.Errorf("sample %d: %g, want %g", n, got[n][0], v)
		}
	}
	// Bit for bit the reference formula of score.LaneSegment.
	points := d.Nodes[0].Lanes[0].Points
	for i := 0; i+1 < len(points); i++ {
		for n := int(points[i].Beat * 4000); n < int(points[i+1].Beat*4000); n++ {
			if f := float64(n%4000) / 4000; got[n][0] != score.LaneSegment(points[i].Curve, points[i].Value, points[i+1].Value, f) {
				t.Fatalf("sample %d differs from score.LaneSegment", n)
			}
		}
	}
	// Point onsets are exact: the first sample of each segment is the point's value.
	for n, v := range map[int]float64{4000: 2, 8000: 4, 12000: -2, 16000: 6, 20000: 1, 24000: 0} {
		if got[n][0] != v {
			t.Errorf("onset %d: %g, want exactly %g", n, got[n][0], v)
		}
	}
}

// Points convert with score.BeatSample, as notes do: a step point on a
// note's beat switches on the note's onset sample even when beat×60/bpm×rate
// rounds differently (BPM 70.4, beat .6875; see render_range_test.go).
func TestAutomationPointsAlignWithNotes(t *testing.T) {
	d := testScore()
	d.BPM, d.Beats, d.TailSeconds = 70.4, 4, 0
	d.Tracks = []score.Track{{ID: "a", Patterns: map[string][]score.Step{"p": {{Note: ".", Beats: .6875}, {Note: "C4", Beats: .5}, {Note: ".", Beats: 1.0625}, {Note: "D4", Beats: 1}}}, Order: score.Order("p")}}
	d.Nodes = []score.Node{{ID: "s", Type: "sequence", Track: "a"}, {ID: "auto", Type: "automation", Lanes: []score.Lane{
		{ID: "x", Min: 0, Max: 2, Points: []score.Point{{Beat: 0, Value: 0, Curve: "step"}, {Beat: .6875, Value: 1, Curve: "step"}, {Beat: 2.25, Value: 2}}},
	}}}
	d.Connections = nil
	d.Output = score.Output{Left: "s.gate", Right: "auto.x", Gain: 1}
	events, err := d.CompileTrack("a")
	if err != nil {
		t.Fatal(err)
	}
	frames := int(d.BeatSample(d.Beats))
	gates, lanes := laneRun(t, d, 0, frames), laneRun(t, d, 1, frames)
	for i, e := range events {
		level := float64(i + 1)
		if gates[e.Start][1] != 1 || gates[e.Start-1][1] != 0 || lanes[e.Start][0] != level || lanes[e.Start-1][0] != level-1 {
			t.Errorf("note %d at %d: gate %g→%g, lane %g→%g", i, e.Start, gates[e.Start-1][1], gates[e.Start][1], lanes[e.Start-1][0], lanes[e.Start][0])
		}
	}
	if math.Round(.6875*60/d.BPM*float64(d.SampleRate)) == float64(events[0].Start) {
		t.Fatal("fixture no longer exercises the rounding difference")
	}
}

func TestAutomationRenderLiveSeekAndCheckpointsAgree(t *testing.T) {
	d := autoScore()
	s := mustStream(t, d)
	reference := collect(t, s)
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	level := laneRun(t, d, 5, int(s.Frames()))
	for frame := range level {
		left, right := p.tick()
		clamp := func(x float64) float32 { return float32(math.Max(-1, math.Min(1, x))) }
		if reference[2*frame] != clamp(left) || reference[2*frame+1] != clamp(right) || right != level[frame][1] {
			t.Fatalf("frame %d: live %v/%v, patch %g/%g, lane %g", frame, reference[2*frame], reference[2*frame+1], left, right, level[frame][1])
		}
	}
	wav := samples(renderBytes(t, d, RenderOptions{}))
	for i, x := range reference {
		if math.Abs(float64(wav[i])-math.Round(float64(x)*32767)) > 1 {
			t.Fatalf("WAV mismatch sample %d", i)
		}
	}
	if count, _ := s.CheckpointUsage(); count == 0 {
		t.Fatal("no checkpoints were taken")
	}
	// Seeks restore checkpoints (clones) or replay; both land exactly.
	for _, frame := range []int64{24123, 3999, 4000, 20000, 0, 12001, 35000, 8000, 24123} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		pcm := mustRead(t, s, 1013)
		if !reflect.DeepEqual(pcm, reference[2*frame:2*frame+int64(len(pcm))]) {
			t.Fatalf("seek to %d differs", frame)
		}
	}
	// A checkpoint is independent of the stream that took it.
	cp := s.checkpoints[0]
	before := *cp.patch.automations()[0]
	if err := s.Seek(context.Background(), cp.position); err != nil {
		t.Fatal(err)
	}
	mustRead(t, s, 5000)
	if after := *cp.patch.automations()[0]; !reflect.DeepEqual(before, after) {
		t.Fatal("reading moved a checkpoint's automation cursor")
	}
}

func TestAutomationLanesOnlyEditKeepsStreamState(t *testing.T) {
	d := autoScore()
	s, control := mustStream(t, d), mustStream(t, d)
	skip(t, s, 9001)
	skip(t, control, 9001)
	modules := make([]any, len(s.patch.units))
	for i, u := range s.patch.units {
		modules[i] = u.module
	}
	edited := autoScore()
	edited.Nodes[5].Lanes[1] = score.Lane{ID: "level", Min: -1, Max: 1, Points: []score.Point{{Beat: 2, Value: -.5}, {Beat: 3, Value: .5, Curve: "smooth"}}}
	edited.Nodes[5].Lanes[0].Points[1].Value = 1000
	if err := s.Update(context.Background(), edited); err != nil {
		t.Fatal(err)
	}
	if s.Position() != 9001 {
		t.Fatal("lanes edit moved the position")
	}
	for i, u := range s.patch.units {
		if u.module != modules[i] {
			t.Fatalf("lanes edit rebuilt unit %s", u.id)
		}
		// Oscillator phase, envelope stage, filter memory: all as before the edit.
		if u.id != "auto" && !reflect.DeepEqual(u.module, control.patch.units[i].module) {
			t.Fatalf("lanes edit changed %s state", u.id)
		}
	}
	// The edited curve applies from the next frame at the same position.
	want := laneRun(t, edited, 5, 9001+500)
	pcm := mustRead(t, s, 500)
	for i := 0; i < 500; i++ {
		if pcm[2*i+1] != float32(want[9001+i][1]) {
			t.Fatalf("frame %d: lane %g, want %g", 9001+i, pcm[2*i+1], want[9001+i][1])
		}
	}
	// Seeks drop the live trajectory and render the edited document.
	fresh := mustStream(t, edited)
	for _, frame := range []int64{9001, 100, 20000} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		if err := fresh.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(mustRead(t, s, 777), mustRead(t, fresh, 777)) {
			t.Fatalf("seek after lanes edit differs at %d", frame)
		}
	}
	// Adding or renaming a lane changes the outputs: a structural rebuild.
	edited.Nodes[5].Lanes = append(edited.Nodes[5].Lanes, score.Lane{ID: "spare", Min: 0, Max: 1})
	osc := s.patch.units[1].module
	if err := s.Update(context.Background(), edited); err != nil {
		t.Fatal(err)
	}
	if s.patch.units[1].module == osc || len(s.patch.units[5].outputs) != 3 {
		t.Fatal("adding a lane did not rebuild")
	}
	if !sameStructure(autoScore(), autoScore()) {
		t.Fatal("identical documents differ in structure")
	}
	renamed := autoScore()
	renamed.Nodes[5].Lanes[1].ID = "lvl"
	renamed.Output.Right = "auto.lvl"
	if sameStructure(autoScore(), renamed) {
		t.Fatal("renaming a lane is not structural")
	}
}

func TestAutomationRangeAndRepeats(t *testing.T) {
	d := autoScore()
	full := samples(renderBytes(t, d, RenderOptions{}))
	start, end := d.BeatSample(2.5), d.BeatSample(5.5)
	length, tail := int(end-start), int(d.TailSeconds*float64(d.SampleRate))
	got := samples(renderBytes(t, d, RenderOptions{StartBeat: 2.5, EndBeat: 5.5, Repeats: 3}))
	if len(got) != 2*(3*length+tail) {
		t.Fatalf("%d samples", len(got))
	}
	for pass := 0; pass < 3; pass++ {
		for i := 0; i < length; i++ {
			if g, w := got[2*(pass*length+i)+1], full[2*(int(start)+i)+1]; g != w {
				t.Fatalf("pass %d frame %d: lane %d, want %d", pass, i, g, w)
			}
		}
	}
	// The tail after a range that ends early holds the last rendered value.
	hold := full[2*(int(end)-1)+1]
	for i := 3 * length; i < 3*length+tail; i++ {
		if got[2*i+1] != hold {
			t.Fatalf("tail frame %d: %d, want held %d", i, got[2*i+1], hold)
		}
	}
	// A range to the song end keeps playing the lanes through the tail.
	toEnd := samples(renderBytes(t, d, RenderOptions{StartBeat: 6, Repeats: 2}))
	from, n := int(d.BeatSample(6)), int(d.BeatSample(8)-d.BeatSample(6))
	for i := 0; i < n+tail; i++ {
		if toEnd[2*(n+i)+1] != full[2*(from+i)+1] {
			t.Fatalf("second pass/tail frame %d differs", i)
		}
	}
}

func TestAutomationLiveModePastSongEnd(t *testing.T) {
	d := autoScore()
	song := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	s.SetPerformance(true)
	var pcm []float32
	for len(pcm) < len(song)+2*6000 {
		pcm = append(pcm, mustRead(t, s, 1000)...)
	}
	if !reflect.DeepEqual(pcm[:len(song)], song) {
		t.Fatal("live mode differs from the song")
	}
	last := float32(.6)
	for i := len(song) / 2; i < len(pcm)/2; i++ {
		if pcm[2*i+1] != last {
			t.Fatalf("frame %d past the end: %g, want the last value %g", i, pcm[2*i+1], last)
		}
	}
	// A structural edit past the end jumps the lanes to the live position.
	edited := autoScore()
	edited.Nodes[5].Lanes[1].Points = append(edited.Nodes[5].Lanes[1].Points, score.Point{Beat: 100, Value: 1})
	edited.Nodes[5].Lanes = append(edited.Nodes[5].Lanes, score.Lane{ID: "spare", Min: 0, Max: 1})
	position := s.Position()
	if err := s.Update(context.Background(), edited); err != nil {
		t.Fatal(err)
	}
	frame := mustRead(t, s, 1)
	want := laneRun(t, edited, 5, int(position)+1)[position][1]
	if s.Position() != position+1 || frame[1] != float32(want) {
		t.Fatalf("after structural live edit: %g, want %g", frame[1], want)
	}
}

func TestAutomationMonitorHoldsValueAtPlayhead(t *testing.T) {
	d := autoScore()
	reference := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	const at = 13337
	if err := s.Seek(context.Background(), at); err != nil {
		t.Fatal(err)
	}
	free, err := s.ReadFree(context.Background(), 900)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 900; i++ {
		if free[2*i+1] != reference[2*at+1] {
			t.Fatalf("monitor frame %d: %g, want the value at the playhead %g", i, free[2*i+1], reference[2*at+1])
		}
	}
	if s.Position() != at {
		t.Fatal("monitor mode moved the position")
	}
	// Playing on continues the lanes from the playhead.
	pcm := mustRead(t, s, 300)
	for i := 0; i < 300; i++ {
		if pcm[2*i+1] != reference[2*(at+i)+1] {
			t.Fatalf("after monitoring, frame %d: %g want %g", at+i, pcm[2*i+1], reference[2*(at+i)+1])
		}
	}
}

func TestAutomationTickDoesNotAllocate(t *testing.T) {
	p, err := Compile(autoScore())
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(20000, func() { p.tick() }); n != 0 {
		t.Fatalf("%v allocations per tick", n)
	}
}

func TestAutomationRejectsParamsAndUnknownLanes(t *testing.T) {
	d := autoScore()
	d.Nodes[5].Params = map[string]float64{"x": 1}
	if _, err := Compile(d); err == nil {
		t.Fatal("automation params accepted")
	}
	d = autoScore()
	d.Connections = append(d.Connections, score.Connection{From: "auto.missing", To: "amp.gain"})
	d.Connections = append(d.Connections[:4], d.Connections[5:]...) // free amp.gain
	if _, err := Compile(d); err == nil {
		t.Fatal("cable from a missing lane accepted")
	}
}

// Regression: exp segments between extreme valid values stayed finite only
// in the log domain; b/a overflowed to +Inf (NaN at f=0, Inf later).
func TestAutomationExpExtremesStayFinite(t *testing.T) {
	for _, c := range [][2]float64{{1e-310, 1e6}, {1e6, 1e-320}, {5e-324, 1e6}, {1e-300, 1e-300}} {
		for _, f := range []float64{0, 1e-9, .25, .5, .99, 1 - 1e-12} {
			v := score.LaneSegment(score.CurveExp, c[0], c[1], f)
			if !finite(v) || v < min(c[0], c[1])*(1-1e-9) || v > max(c[0], c[1])*(1+1e-9) {
				t.Errorf("LaneSegment(exp, %g, %g, %g) = %g", c[0], c[1], f, v)
			}
		}
		if score.LaneSegment(score.CurveExp, c[0], c[1], 0) != c[0] {
			t.Errorf("exp from %g does not start on its value", c[0])
		}
	}
	d := testScore()
	d.Beats = 2
	d.Nodes = []score.Node{{ID: "auto", Type: "automation", Lanes: []score.Lane{
		{ID: "up", Min: 0, Max: 1e6, Points: []score.Point{{Beat: 0, Value: 1e-310, Curve: "exp"}, {Beat: 1, Value: 1e6}}},
		{ID: "down", Min: 0, Max: 1e6, Points: []score.Point{{Beat: 0, Value: 1e6, Curve: "exp"}, {Beat: 1, Value: 1e-320}}},
	}}}
	d.Connections = nil
	d.Output = score.Output{Left: "auto.up", Right: "auto.down", Gain: 1e-6}
	got := laneRun(t, d, 0, 8000)
	for n, v := range got {
		points := d.Nodes[0].Lanes
		for i := range v {
			want := points[i].Points[1].Value
			if n < 4000 {
				want = score.LaneSegment(score.CurveExp, points[i].Points[0].Value, points[i].Points[1].Value, float64(n)/4000)
			}
			if !finite(v[i]) || v[i] != want {
				t.Fatalf("lane %d sample %d: %g, want %g", i, n, v[i], want)
			}
		}
	}
	renderBytes(t, d, RenderOptions{})
}

// Regression: a range tail held the value at the end sample, which is not
// rendered; a step point on the end beat (a bar line) leaked the next
// section's value into the tail. The tail holds the last rendered value.
func TestAutomationRangeTailHoldsLastRenderedValue(t *testing.T) {
	d := testScore()
	d.Beats, d.TailSeconds = 8, .25
	d.Nodes = []score.Node{{ID: "auto", Type: "automation", Lanes: []score.Lane{
		{ID: "v", Min: 0, Max: 1, Points: []score.Point{{Beat: 0, Value: .25, Curve: "step"}, {Beat: 4, Value: .75, Curve: "step"}}},
	}}}
	d.Connections = nil
	d.Output = score.Output{Left: "auto.v", Right: "auto.v", Gain: 1}
	got := samples(renderBytes(t, d, RenderOptions{EndBeat: 4, Repeats: 2}))
	want := int16(math.Round(.25 * 32767))
	for i, x := range got {
		if x != want {
			t.Fatalf("sample %d: %d, want %d (the section's value; beat 4 is the next section)", i, x, want)
		}
	}
}

// Regression: only sequence nodes take a track, automation included.
func TestAutomationRejectsTrack(t *testing.T) {
	d := autoScore()
	d.Nodes[5].Track = "lead"
	if err := d.Validate(); err == nil {
		t.Fatal("Validate accepted a track on an automation node")
	}
	if _, err := Compile(d); err == nil {
		t.Fatal("Compile accepted a track on an automation node")
	}
	b, _ := json.Marshal(d)
	if _, err := score.Parse(bytes.NewReader(b)); err == nil {
		t.Fatal("Parse accepted a track on an automation node")
	}
}
