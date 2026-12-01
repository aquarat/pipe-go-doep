package engine

import (
	"context"
	"math"
	"reflect"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

func num(x float64) *float64 { return &x }
func whole(x int) *int       { return &x }

// fxScore is effectsScore with every step effect, chain transposes and a groove.
func fxScore() *score.Document {
	d := effectsScore()
	d.Seed = 11
	t := &d.Tracks[0]
	t.Groove = &score.Groove{Grid: .25, Weights: []float64{7, 5}}
	t.Patterns["a"] = []score.Step{
		{Note: "A3", Beats: .125, FX: &score.StepFX{Chance: num(.6)}},
		{Note: "C4", Beats: .25, Gate: num(1), FX: &score.StepFX{Arp: []int{0, 3, 7, 12}, ArpSpeed: num(.03125), Retrigger: whole(3)}},
		{Note: ".", Beats: .125},
		{Note: "G3", Beats: .5, FX: &score.StepFX{Slide: num(.2), VibratoDepth: num(.4), VibratoRate: num(7), Delay: num(.0625), Cut: num(.3)}},
	}
	t.Patterns["b"] = []score.Step{
		{Note: "E4", Beats: .5, FX: &score.StepFX{Every: whole(2), EveryOffset: whole(1), Slide: num(.1)}},
		{Note: "D4", Beats: .5, FX: &score.StepFX{VibratoDepth: num(1)}},
	}
	t.Order = nil
	for i := 0; i < 10; i++ {
		t.Order = append(t.Order, score.OrderEntry{Pattern: "a", Transpose: i % 3 * 5}, score.OrderEntry{Pattern: "b", Transpose: -i % 2 * 7})
	}
	return d
}

// sequenceFreq returns the sequence node's freq and gate outputs per sample.
func sequenceFreq(t *testing.T, d *score.Document, frames int) ([]float64, []float64) {
	t.Helper()
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	freq, gate := make([]float64, frames), make([]float64, frames)
	for i := range freq {
		p.tick()
		freq[i], gate[i] = p.units[0].outputs[0], p.units[0].outputs[1]
	}
	return freq, gate
}

func TestSequenceAppliesPitchEffectsPerSample(t *testing.T) {
	d := testScore()
	d.SampleRate, d.BPM, d.Beats = 8000, 120, 4
	d.Tracks = []score.Track{{ID: "melody", Patterns: map[string][]score.Step{"a": {
		{Note: "A4", Beats: 1, Gate: num(.5), FX: &score.StepFX{Arp: []int{0, 12}, ArpSpeed: num(.25)}},
		{Note: ".", Beats: 1},
		{Note: "A4", Beats: 1, FX: &score.StepFX{Slide: num(.5)}},
	}}, Order: score.Order("a")}}
	d.Nodes = []score.Node{{ID: "seq", Type: "sequence", Track: "melody"}}
	d.Connections = nil
	d.Output = score.Output{Left: "seq.gate", Right: "seq.gate"}
	freq, gate := sequenceFreq(t, d, 16000)
	events, _ := d.CompileTrack("melody")
	for i := range freq {
		// Before the second note the arp's pitch runs on through gate-off and
		// the rest; from it on, the slide event owns the pitch.
		e := &events[0]
		if int64(i) >= events[1].Start {
			e = &events[1]
		}
		if want := e.PitchAt(int64(i)); freq[i] != want {
			t.Fatalf("freq at %d = %g, want %g", i, freq[i], want)
		}
	}
	if gate[1999] != 1 || gate[2000] != 0 || freq[2500] != 440 || freq[3500] != 880 {
		t.Fatalf("gate/release pitch wrong: gate %v %v freq %v %v", gate[1999], gate[2000], freq[2500], freq[3500])
	}
	// The slide starts from the pitch sounding just before it.
	if freq[8000] != freq[7999] || freq[9000] >= freq[8000] || freq[12000] != 440 {
		t.Fatalf("slide %v %v %v %v", freq[7999], freq[8000], freq[9000], freq[12000])
	}
}

func TestLiveVoiceStillOwnsPitchOverAnimatedScore(t *testing.T) {
	d := effectsScore()
	for i := range d.Tracks[0].Patterns["a"] {
		d.Tracks[0].Patterns["a"][i].FX = &score.StepFX{VibratoDepth: num(2)}
	}
	s := mustStream(t, d)
	// A3 sounds on samples 0..424 with vibrato; its gate is off on 425..499.
	for i := 0; i < 100; i++ {
		seqFrame(t, s, false)
	}
	live := 440 * math.Exp2(-7.0/12)
	mustVoices(t, s, map[string]Voice{"melody": {Active: true, Note: 62, Velocity: 1, Retrigger: true}})
	for i := 100; i < 450; i++ {
		if frame := seqFrame(t, s, false); !near(frame[0], live) {
			t.Fatalf("live note lost to score vibrato at %d: %v", i, frame)
		}
	}
	// Released during the score's gate-off: the live pitch holds for its
	// release rather than jumping to the score note's vibrato.
	mustVoices(t, s, map[string]Voice{"melody": {Note: 62}})
	for i := 450; i < 500; i++ {
		if frame := seqFrame(t, s, false); frame[1] != 0 || !near(frame[0], live) {
			t.Fatalf("score vibrato took over a live release at %d: %v", i, frame)
		}
	}
	// The next score note owns the pitch again.
	if frame := seqFrame(t, s, false); frame[1] != 1 || near(frame[0], live) {
		t.Fatalf("score did not resume: %v", frame)
	}
}

func TestLiveStreamWithFXMatchesRenderAndSeek(t *testing.T) {
	d := fxScore()
	if _, err := d.CompileTrack("melody"); err != nil {
		t.Fatal(err)
	}
	s := mustStream(t, d)
	reference := collect(t, s)
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	for frame := int64(0); frame < s.Frames(); frame++ {
		left, right := p.tick()
		for ch, sample := range []float64{left, right} {
			if reference[int(frame)*2+ch] != float32(math.Max(-1, math.Min(1, sample))) {
				t.Fatalf("live read differs from offline at frame %d", frame)
			}
		}
	}
	seeker := mustStream(t, d)
	for _, frame := range []int64{72003, 4011, 64000, 0, 3999, 4000, 4001, 12003, 93900, 2048, 64000, 4011, 72003, 0} {
		if err := seeker.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		pcm := mustRead(t, seeker, 2011)
		if !reflect.DeepEqual(pcm, reference[int(frame)*2:int(frame)*2+len(pcm)]) {
			t.Fatalf("non-exact seek with fx at %d", frame)
		}
	}
	if count, _ := seeker.CheckpointUsage(); count == 0 {
		t.Fatal("no checkpoints exercised")
	}
	// A checkpoint taken mid-slide restores the cursor and held pitch exactly.
	a := mustStream(t, d)
	mustRead(t, a, 5000)
	b := &Stream{}
	*b = *a
	b.patch = a.patch.clone()
	if !reflect.DeepEqual(mustRead(t, a, 3000), mustRead(t, b, 3000)) {
		t.Fatal("patch clone diverged")
	}
}

func TestFXScoreUsesEveryEffect(t *testing.T) {
	d := fxScore()
	events, err := d.CompileTrack("melody")
	if err != nil {
		t.Fatal(err)
	}
	plain := effectsScore()
	base, _ := plain.CompileTrack("melody")
	var arp, slide, vibrato bool
	for _, e := range events {
		if e.FX != nil {
			arp = arp || len(e.FX.Arp) > 0
			slide = slide || e.FX.SlideFrom > 0
			vibrato = vibrato || e.FX.VibratoDepth > 0
		}
	}
	if !arp || !slide || !vibrato || len(events) == len(base) {
		t.Fatalf("fx fixture does not exercise effects: arp %v slide %v vibrato %v events %d", arp, slide, vibrato, len(events))
	}
}

func TestTickWithFXDoesNotAllocate(t *testing.T) {
	p, err := Compile(fxScore())
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(20000, func() { p.tick() }); n != 0 {
		t.Fatalf("tick allocates %v times", n)
	}
}
