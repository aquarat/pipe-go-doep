package dsp

import (
	"math"
	"reflect"
	"strings"
	"testing"
)

func setupWith(t *testing.T, kind string, params map[string]float64, o Options) (Module, []float64, []float64) {
	t.Helper()
	m, err := NewWithOptions(kind, params, o)
	if err != nil {
		t.Fatal(err)
	}
	in := make([]float64, len(m.Inputs()))
	for i, p := range m.Inputs() {
		in[i] = p.Default
	}
	return m, in, make([]float64, len(m.Outputs()))
}

var arpRows = []Row{{0, 1}, {12, .5}, {7, .25}, {-12, 0}}

// rows runs a table and records the row index (via ratio) on each sample.
func tableRows(m Module, in, out []float64, n int) []int {
	rows := make([]int, n)
	for i := range rows {
		m.Tick(in, out)
		rows[i] = -1
		for r, row := range arpRows {
			if math.Abs(out[1]-math.Exp2(float64(row.Transpose)/12)) < 1e-12 {
				rows[i] = r
			}
		}
	}
	return rows
}

func TestTableStepsToTheSampleAndLoops(t *testing.T) {
	// 1 ms at 8 kHz = 8 samples per row; loop back to row 1 after row 3.
	m, in, out := setupWith(t, "table", map[string]float64{"step": .001, "loop": 1}, Options{SampleRate: 8000, Rows: arpRows})
	if got := tableRows(m, in, out, 20); !reflect.DeepEqual(got, make([]int, 20)) {
		t.Fatalf("table moved before its first trigger: %v", got)
	}
	in[0], in[1] = 220, 1
	got := tableRows(m, in, out, 48)
	for i, row := range got {
		want := []int{0, 1, 2, 3, 1, 2}[i/8]
		if row != want {
			t.Fatalf("sample %d row %d, want %d (%v)", i, row, want, got)
		}
	}
	closeTo(t, out[0], 220*math.Exp2(7./12), 1e-9)
	closeTo(t, out[2], .25, 0)
	// Holding trigger high does not restart; a new rising edge does, on that sample.
	in[1] = 0
	tableRows(m, in, out, 3)
	in[1] = 1
	if got := tableRows(m, in, out, 9); got[0] != 0 || got[7] != 0 || got[8] != 1 {
		t.Fatalf("retrigger did not restart at row 0: %v", got)
	}
}

func TestTableHoldLengthAndFractionalSteps(t *testing.T) {
	m, in, out := setupWith(t, "table", map[string]float64{"step": .001, "loop": -1, "length": 2}, Options{SampleRate: 8000, Rows: arpRows})
	in[1] = 1
	got := tableRows(m, in, out, 40)
	for i, row := range got {
		if want := min(i/8, 1); row != want {
			t.Fatalf("hold/length: sample %d row %d, want %d", i, row, want)
		}
	}
	// 48.5 samples per row: row k starts at round-half-up(k × 48.5), with no drift.
	m, in, out = setupWith(t, "table", map[string]float64{"step": 48.5 / 48000, "loop": 0}, Options{SampleRate: 48000, Rows: arpRows})
	in[1] = 1
	got = tableRows(m, in, out, 48500)
	for k := 1; k < 1000; k++ {
		start := int(math.Floor(float64(k)*48.5 + .5))
		if got[start] != k%4 || got[start-1] != (k-1)%4 {
			t.Fatalf("row %d does not start on sample %d", k, start)
		}
	}
}

func TestTableTempoSyncAndValidation(t *testing.T) {
	// A sixteenth at 120 BPM and 48 kHz is exactly 6000 samples.
	m, in, out := setupWith(t, "table", map[string]float64{"step_beats": .25, "step": 10}, Options{SampleRate: 48000, BPM: 120, Rows: arpRows})
	in[1] = 1
	got := tableRows(m, in, out, 18001)
	if got[5999] != 0 || got[6000] != 1 || got[11999] != 1 || got[12000] != 2 || got[18000] != 3 {
		t.Fatal("step_beats is not tempo-synced to the sample")
	}
	if _, err := New("table", map[string]float64{"step_beats": 1}, 48000, 0); err == nil || !strings.Contains(err.Error(), "tempo") {
		t.Fatalf("step_beats without a tempo: %v", err)
	}
	// No rows means one identity row; the input pitch passes through, clamped.
	m, in, out = setupWith(t, "table", nil, Options{SampleRate: 48000})
	in[0] = 330
	m.Tick(in, out)
	if out[0] != 330 || out[1] != 1 || out[2] != 1 {
		t.Fatalf("identity table: %v", out)
	}
	in[0] = math.NaN()
	m.Tick(in, out)
	if out[0] != 0 {
		t.Fatal("nonfinite frequency was not zeroed")
	}
	for _, tc := range []struct {
		params map[string]float64
		rows   []Row
	}{
		{map[string]float64{"length": 5}, arpRows}, {map[string]float64{"loop": 4}, arpRows},
		{map[string]float64{"loop": 1, "length": 1}, arpRows}, {map[string]float64{"loop": -2}, arpRows},
		{map[string]float64{"length": 1.5}, arpRows}, {map[string]float64{"step": 0}, arpRows},
		{nil, []Row{}}, {nil, make([]Row, 17)}, {nil, []Row{{49, 1}}}, {nil, []Row{{0, 1.1}}}, {nil, []Row{{0, math.NaN()}}},
	} {
		if _, err := NewWithOptions("table", tc.params, Options{SampleRate: 48000, Rows: tc.rows}); err == nil {
			t.Errorf("accepted %v with %d rows", tc.params, len(tc.rows))
		}
	}
	if _, err := NewWithOptions("sine", nil, Options{SampleRate: 48000, Rows: arpRows}); err == nil {
		t.Error("sine accepted rows")
	}
	if _, err := NewWithOptions("sine", nil, Options{SampleRate: 48000, BPM: math.NaN()}); err == nil {
		t.Error("accepted a NaN tempo")
	}
}

func lfoRun(t *testing.T, params map[string]float64, o Options, n int, input func(i int, in []float64)) []float64 {
	t.Helper()
	m, in, out := setupWith(t, "lfo", params, o)
	got := make([]float64, n)
	for i := range got {
		if input != nil {
			input(i, in)
		}
		m.Tick(in, out)
		got[i] = out[0]
	}
	return got
}

func TestLFOShapes(t *testing.T) {
	// 1000 Hz at 8 kHz: eight samples per cycle, evaluated before advancing.
	o := Options{SampleRate: 8000}
	for shape, want := range map[int][]float64{
		1: {0, .5, 1, .5, 0, -.5, -1, -.5, 0},
		2: {1, .75, .5, .25, 0, -.25, -.5, -.75, 1},
		3: {-1, -.75, -.5, -.25, 0, .25, .5, .75, -1},
		4: {1, 1, 1, 1, -1, -1, -1, -1, 1},
	} {
		got := lfoRun(t, map[string]float64{"rate": 1000, "shape": float64(shape)}, o, 9, nil)
		for i := range want {
			closeTo(t, got[i], want[i], 1e-12)
		}
	}
	got := lfoRun(t, map[string]float64{"rate": 1000, "depth": 100, "offset": 440}, o, 8, nil)
	for i, y := range got {
		closeTo(t, y, 440+100*math.Sin(2*math.Pi*float64(i)/8), 1e-9)
	}
	got = lfoRun(t, map[string]float64{"rate": 0}, o, 4, nil)
	if got[3] != 0 {
		t.Fatal("rate 0 should hold the phase")
	}
}

func TestLFOSyncsToTempoWithoutDrift(t *testing.T) {
	// One cycle per beat at 120 BPM and 48 kHz: 24000 samples, square edges exact.
	got := lfoRun(t, map[string]float64{"shape": 4, "sync_beats": 1, "rate": 1000}, Options{SampleRate: 48000, BPM: 120}, 240001, nil)
	for k := 0; k < 10; k++ {
		at := k * 24000
		if got[at] != 1 || got[at+11999] != 1 || got[at+12000] != -1 || got[at+23999] != -1 {
			t.Fatalf("cycle %d edges are not on the beat grid", k)
		}
	}
	if got[240000] != 1 {
		t.Fatal("tenth beat drifted")
	}
	// 3/4 beat at 97 BPM and 44.1 kHz = 6.428... s: still exact cycle starts by count.
	period := .75 * 60 / 97 * 44100
	got = lfoRun(t, map[string]float64{"shape": 3, "sync_beats": .75}, Options{SampleRate: 44100, BPM: 97}, 200000, nil)
	for k := 1; float64(k)*period < 199999; k++ {
		start := int(math.Ceil(float64(k) * period))
		if got[start] > got[start-1] {
			t.Fatalf("saw cycle %d did not restart at sample %d", k, start)
		}
	}
	if _, err := New("lfo", map[string]float64{"sync_beats": 1}, 48000, 0); err == nil {
		t.Fatal("sync_beats without a tempo was accepted")
	}
}

func TestLFOTriggerModes(t *testing.T) {
	o := Options{SampleRate: 8000}
	pulseAt := func(at ...int) func(int, []float64) {
		return func(i int, in []float64) {
			in[1] = 0
			for _, a := range at {
				if i == a || i == a+1 {
					in[1] = 1
				}
			}
		}
	}
	// Free mode ignores triggers.
	free := lfoRun(t, map[string]float64{"rate": 1000, "shape": 3}, o, 16, pulseAt(5))
	closeTo(t, free[5], .25, 1e-12)
	// Retrigger resets the phase on the rising sample only.
	re := lfoRun(t, map[string]float64{"rate": 1000, "shape": 3, "mode": 1}, o, 16, pulseAt(5))
	for i, want := range []float64{-1, -.75, -.5, -.25, 0, -1, -.75, -.5} {
		closeTo(t, re[i], want, 1e-12)
	}
	// Once: waits at phase 0, runs one cycle, then holds the end of the cycle.
	once := lfoRun(t, map[string]float64{"rate": 1000, "shape": 3, "mode": 2}, o, 30, pulseAt(10, 22))
	for i := 0; i < 10; i++ {
		closeTo(t, once[i], -1, 0)
	}
	for i, want := range []float64{-1, -.75, -.5, -.25, 0, .25, .5, .75, 1, 1, 1, 1, -1, -.75} {
		closeTo(t, once[10+i], want, 1e-12)
	}
	// Synced once mode lasts exactly one synced cycle (1 beat = 4000 samples).
	syncOnce := lfoRun(t, map[string]float64{"shape": 3, "mode": 2, "sync_beats": 1}, Options{SampleRate: 8000, BPM: 120}, 4300, pulseAt(100))
	if syncOnce[4099] >= 1 || syncOnce[4100] != 1 || syncOnce[4299] != 1 {
		t.Fatal("synced one-shot cycle has the wrong length")
	}
}

func TestLFORandomShapesAreSeeded(t *testing.T) {
	run := func(shape int, seed uint64) []float64 {
		return lfoRun(t, map[string]float64{"rate": 1000, "shape": float64(shape)}, Options{SampleRate: 8000, Seed: seed}, 8000, nil)
	}
	for _, shape := range []int{5, 6} {
		a, b, c := run(shape, 7), run(shape, 7), run(shape, 8)
		if !reflect.DeepEqual(a, b) {
			t.Fatalf("shape %d is not deterministic", shape)
		}
		if reflect.DeepEqual(a, c) {
			t.Fatalf("shape %d ignores the seed", shape)
		}
		changes := 0
		for i, y := range a {
			if y < -1 || y > 1 {
				t.Fatalf("shape %d out of range: %g", shape, y)
			}
			if i > 0 && shape == 6 && math.Abs(y-a[i-1]) > .25/8+1e-12 {
				t.Fatalf("drunk walk jumped at %d", i)
			}
			if i > 0 && shape == 5 && y != a[i-1] {
				changes++
				if i%8 != 0 {
					t.Fatalf("random step changed mid-cycle at %d", i)
				}
			}
		}
		if shape == 5 && changes < 900 {
			t.Fatalf("random step barely changes: %d", changes)
		}
	}
}

func TestAHDTimingAndCurves(t *testing.T) {
	// 4 samples attack, 2 hold, 4 decay at 8 kHz.
	m, in, out := setupWith(t, "ahd", map[string]float64{"attack": .0005, "hold": .00025, "decay": .0005}, Options{SampleRate: 8000})
	m.Tick(in, out)
	closeTo(t, out[0], 0, 0)
	in[0] = 1
	for _, want := range []float64{.25, .5, .75, 1, 1, 1, .75, .5, .25, 0, 0} {
		m.Tick(in, out)
		closeTo(t, out[0], want, 1e-12)
	}
	// Zero attack and hold: the trigger sample emits the peak.
	m, in, out = setupWith(t, "ahd", map[string]float64{"attack": 0, "decay": .0005, "curve": 1}, Options{SampleRate: 8000})
	in[0] = 1
	var got []float64
	for i := 0; i < 6; i++ {
		m.Tick(in, out)
		got = append(got, out[0])
	}
	closeTo(t, got[0], 1, 0)
	for i, x := range []float64{.25, .5, .75} {
		want := (math.Pow(1000, -x) - .001) / .999
		closeTo(t, got[i+1], want, 1e-12)
	}
	if got[4] != 0 || got[5] != 0 || got[1] > .2 {
		t.Fatalf("exponential decay shape: %v", got)
	}
	// Retrigger mid-decay attacks from the current level, once per rising edge.
	m, in, out = setupWith(t, "ahd", map[string]float64{"attack": .0005, "decay": .0005}, Options{SampleRate: 8000})
	in[0] = 1
	for i := 0; i < 6; i++ {
		m.Tick(in, out)
	}
	closeTo(t, out[0], .5, 1e-12)
	in[0] = 0
	m.Tick(in, out)
	in[0] = 1
	for _, want := range []float64{.25 + .75/4, .25 + .75/2} {
		m.Tick(in, out)
		closeTo(t, out[0], want, 1e-12)
	}
	for _, bad := range []map[string]float64{{"attack": -1}, {"hold": 61}, {"decay": math.Inf(1)}, {"curve": 2}, {"curve": .5}} {
		if _, err := New("ahd", bad, 8000, 0); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
}

func TestModulatorsCloneMidRunAndRampLive(t *testing.T) {
	for _, tc := range []struct {
		kind   string
		params map[string]float64
	}{
		{"table", map[string]float64{"step": .0013, "loop": 1}},
		{"lfo", map[string]float64{"shape": 6, "rate": 37, "mode": 1}},
		{"lfo", map[string]float64{"shape": 5, "sync_beats": .5}},
		{"ahd", map[string]float64{"attack": .01, "hold": .02, "decay": .3, "curve": 1}},
	} {
		m, in, out := setupWith(t, tc.kind, tc.params, Options{SampleRate: 8000, BPM: 133, Seed: 9, Rows: rowsFor(tc.kind)})
		drive := func(m Module, i int, out []float64) {
			for j, p := range m.Inputs() {
				if p.Name == "trigger" && i%1500 < 3 {
					in[j] = 1
				} else if p.Name == "trigger" {
					in[j] = 0
				}
			}
			m.Tick(in, out)
		}
		for i := 0; i < 2719; i++ {
			drive(m, i, out)
		}
		c := Clone(m)
		want := make([]float64, len(out))
		for i := 2719; i < 9000; i++ {
			drive(m, i, out)
			drive(c, i, want)
			if !reflect.DeepEqual(out, want) {
				t.Fatalf("%s clone differs at %d", tc.kind, i)
			}
		}
	}
	// Live edits: table rows switch, the current row keeps its start; the
	// step and AHD times are inputs and follow them on the next tick.
	m, in, out := setupWith(t, "table", map[string]float64{"step": .001}, Options{SampleRate: 8000, Rows: arpRows})
	target, _ := NewWithOptions("table", map[string]float64{"step": .002, "length": 1}, Options{SampleRate: 8000, Rows: []Row{{5, .5}, {0, 1}}})
	in[1] = 1
	for i := 0; i < 20; i++ {
		m.Tick(in, out)
	}
	RampParameters(m, CaptureParameters(m), CaptureParameters(target), 1)
	in[2] = .002
	m.Tick(in, out)
	if tb := m.(*table); tb.row != 0 || tb.step != 16 || out[2] != .5 {
		t.Fatalf("table live edit: row %d step %g level %g", tb.row, tb.step, out[2])
	}
	e, _ := New("ahd", nil, 8000, 0)
	next, _ := New("ahd", map[string]float64{"attack": 0, "hold": .5, "decay": 1, "curve": 1}, 8000, 0)
	RampParameters(e, CaptureParameters(e), CaptureParameters(next), .5)
	e.Tick([]float64{0, .0025, .25, .6}, out[:1])
	if a := e.(*ahd); a.attack != 20 || a.hold != 2000 || a.decay != 4800 || !a.exponential {
		t.Fatalf("ahd ramp: %+v", *a)
	}
}

func rowsFor(kind string) []Row {
	if kind == "table" {
		return arpRows
	}
	return nil
}

// Regression: a step CV that shrinks mid-row below the time the row has
// already run ends that row once, then steps at the new rate (it used to
// advance one row per sample until the stale due caught up).
func TestTableStepShrinkMidRowEndsTheRowOnce(t *testing.T) {
	m, err := NewWithOptions("table", map[string]float64{"step": 1}, Options{SampleRate: 8000, Rows: []Row{{Level: 0}, {Level: 1}}})
	if err != nil {
		t.Fatal(err)
	}
	in, out := []float64{440, 1, 1}, make([]float64, 3)
	m.Tick(in, out)
	in[1] = 0
	for i := 0; i < 7200; i++ { // 0.9 s into a 1 s row
		m.Tick(in, out)
	}
	in[2] = .00125 // 10-sample rows
	changes, last := 0, out[2]
	for i := 0; i < 200; i++ {
		m.Tick(in, out)
		if out[2] != last {
			changes++
		}
		last = out[2]
	}
	if changes < 19 || changes > 21 {
		t.Fatalf("%d row changes in 200 samples, want 20", changes)
	}
	// The same through a live step_beats ramp.
	s, _ := NewWithOptions("table", map[string]float64{"step_beats": 2}, Options{SampleRate: 8000, BPM: 120, Rows: []Row{{Level: 0}, {Level: 1}}})
	target, _ := NewWithOptions("table", map[string]float64{"step_beats": .01}, Options{SampleRate: 8000, BPM: 120, Rows: []Row{{Level: 0}, {Level: 1}}})
	in = []float64{440, 1, .05}
	s.Tick(in, out)
	in[1] = 0
	for i := 0; i < 7000; i++ {
		s.Tick(in, out)
	}
	RampParameters(s, CaptureParameters(s), CaptureParameters(target), 1)
	changes, last = 0, out[2]
	for i := 0; i < 400; i++ {
		s.Tick(in, out)
		if out[2] != last {
			changes++
		}
		last = out[2]
	}
	if changes < 9 || changes > 11 { // 40-sample rows
		t.Fatalf("live ramp: %d row changes in 400 samples, want 10", changes)
	}
}

// PatchedKnobRange covers ±(max − min) and the input's own range.
func TestPatchedKnobRange(t *testing.T) {
	for _, c := range []struct{ min, max, lo, hi float64 }{{.01, .99, -.98, .99}, {1, 3600, -3599, 3600}, {1, 16, -15, 16}, {-1, 1, -2, 2}, {.001, 10, -9.999, 10}} {
		lo, hi := PatchedKnobRange(Port{Min: c.min, Max: c.max})
		if math.Abs(lo-c.lo) > 1e-12 || hi != c.hi {
			t.Errorf("[%g, %g]: got [%g, %g]", c.min, c.max, lo, hi)
		}
	}
}
