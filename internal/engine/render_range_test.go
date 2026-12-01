package engine

import (
	"context"
	"math"
	"reflect"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// A range that starts exactly on a note must give that note a trigger on every
// repeat pass. With BPM 70.4 at 8 kHz, beat 0.6875 is frame 4688 in
// RenderOptions.plan (beat*60/bpm*rate) but sample 4687 in CompileTrack
// (beat*samplesPerBeat), so the onset falls in the warm-up and every repeat
// pass starts with the gate already high and no trigger pulse.
func TestRegressionRangeStartOnNoteKeepsTrigger(t *testing.T) {
	d := testScore()
	d.BPM, d.Beats, d.TailSeconds = 70.4, 2, 0
	d.Tracks = []score.Track{{ID: "a", Patterns: map[string][]score.Step{"p": {{Note: ".", Beats: .6875}, {Note: "C4", Beats: .5}, {Note: ".", Beats: .8125}}}, Order: score.Order("p")}}
	d.Nodes = []score.Node{{ID: "s", Type: "sequence", Track: "a"}, {ID: "env", Type: "ahd", Params: map[string]float64{"attack": 0, "hold": .01, "decay": .01}}}
	d.Connections = []score.Connection{{From: "s.trigger", To: "env.trigger"}}
	d.Output = score.Output{Left: "env.out", Right: "s.trigger", Gain: 1}
	events, _ := d.CompileTrack("a")
	rate := float64(d.SampleRate)
	start := int64(math.Round(.6875 * 60 / d.BPM * rate))
	t.Logf("event start %d, range start frame %d", events[0].Start, start)
	got := samples(renderBytes(t, d, RenderOptions{StartBeat: .6875, EndBeat: 1.5, Repeats: 3}))
	length := int(math.Round(1.5*60/d.BPM*rate)) - int(start)
	for pass := 0; pass < 3; pass++ {
		peak := int16(0)
		for i := pass * length; i < (pass+1)*length; i++ {
			peak = max(peak, got[2*i])
		}
		if peak == 0 {
			t.Errorf("pass %d: the AHD never fires: the note's trigger was lost", pass)
		}
	}
}

// rewind(n) on a fresh sequence must equal the sequence state after n ticks.
func TestRegressionRewindMatchesTicking(t *testing.T) {
	for _, d := range []*score.Document{effectsScore(), modulatorScore(), fxScore()} {
		p, err := Compile(d)
		if err != nil {
			t.Fatal(err)
		}
		q, _ := Compile(d)
		a, b := p.sequences(), q.sequences()
		out := make([]float64, 4)
		for n := int64(0); n < int64(d.Beats*60/d.BPM*float64(d.SampleRate)); n++ {
			if n%97 == 0 {
				for i := range a {
					b[i].rewind(n)
					x, y := *a[i], *b[i]
					x.index, y.index, x.events, y.events = 0, 0, nil, nil
					if !reflect.DeepEqual(x, y) {
						t.Fatalf("sample %d: ticked %+v\nrewound %+v", n, *a[i], *b[i])
					}
				}
			}
			for _, s := range a {
				s.Tick(nil, out)
			}
		}
	}
}

func TestRegressionCombinedSeekAndUpdate(t *testing.T) {
	d := modulatorScore()
	f := fxScore()
	d.Tracks = f.Tracks
	d.Seed = 5
	sc, off := -0.5, 1.0
	d.Connections[2].Scale, d.Connections[2].Offset = &sc, &off // arp.freq -> osc.freq
	ref := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	for _, frame := range []int64{30011, 777, 4096, 0, 45000, 12345, 30011} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		pcm := mustRead(t, s, 3001)
		if !reflect.DeepEqual(pcm, ref[int(frame)*2:int(frame)*2+len(pcm)]) {
			t.Fatalf("seek %d diverges", frame)
		}
	}
	// A trim-only update, then seek: must equal a fresh stream of the new doc.
	e := *d
	e.Connections = append([]score.Connection(nil), d.Connections...)
	sc2 := 2.0
	e.Connections[2].Scale = &sc2
	if err := s.Update(context.Background(), &e); err != nil {
		t.Fatal(err)
	}
	ref2 := collect(t, mustStream(t, &e))
	if err := s.Seek(context.Background(), 20000); err != nil {
		t.Fatal(err)
	}
	pcm := mustRead(t, s, 3001)
	if !reflect.DeepEqual(pcm, ref2[40000:40000+len(pcm)]) {
		t.Fatal("seek after trim update diverges")
	}
}

func TestRegressionRangeTailKeepsVibrato(t *testing.T) {
	d := testScore()
	d.Beats, d.TailSeconds = 4, .5
	d.Tracks = []score.Track{{ID: "a", Patterns: map[string][]score.Step{"p": {{Note: "A4", Beats: 4, FX: &score.StepFX{VibratoDepth: num(2)}}}}, Order: score.Order("p")}}
	k := 1.0 / 1000
	d.Nodes = []score.Node{{ID: "s", Type: "sequence", Track: "a"}, {ID: "c", Type: "constant"}}
	d.Connections = []score.Connection{{From: "s.freq", To: "c.value", Scale: &k}}
	d.Output = score.Output{Left: "c.out", Right: "c.out", Gain: 1}
	got := samples(renderBytes(t, d, RenderOptions{EndBeat: 2}))
	rangeEnd := int(math.Round(2 * 60 / d.BPM * float64(d.SampleRate)))
	distinct := map[int16]bool{}
	for i := rangeEnd; i < len(got)/2; i++ {
		distinct[got[2*i]] = true
	}
	if len(distinct) < 2 {
		t.Errorf("released note's vibrato freezes in the range tail (%d distinct freq values over %d frames); the full song keeps it moving through release", len(distinct), len(got)/2-rangeEnd)
	}
}
