package engine

import (
	"context"
	"math"
	"reflect"
	"testing"
)

// seqFrame reads one frame and returns the sequence node's outputs for it:
// freq, gate, velocity, trigger.
func seqFrame(t *testing.T, s *Stream, free bool) []float64 {
	t.Helper()
	var err error
	if free {
		_, err = s.ReadFree(context.Background(), 1)
	} else {
		_, err = s.Read(context.Background(), 1)
	}
	if err != nil {
		t.Fatal(err)
	}
	return append([]float64(nil), s.patch.units[0].outputs...)
}

func mustVoices(t *testing.T, s *Stream, voices map[string]Voice) {
	t.Helper()
	if err := s.SetVoices(voices); err != nil {
		t.Fatal(err)
	}
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestFreeReadPlaysLiveVoiceWithoutMovingTheScore(t *testing.T) {
	d := effectsScore()
	reference := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	if err := s.Seek(context.Background(), 4000); err != nil {
		t.Fatal(err)
	}
	// With no voice the score's gate stays closed in free mode (effect tails
	// such as the delay still ring out).
	for i := 0; i < 2000; i++ {
		if out := seqFrame(t, s, true); out[1] != 0 || out[3] != 0 {
			t.Fatalf("free read without a voice played the score at %d: %v", i, out)
		}
	}
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true, Active: true, Note: 69, Velocity: .5, Retrigger: true}})
	first := seqFrame(t, s, true)
	if !near(first[0], 440) || first[1] != 1 || first[2] != .5 || first[3] != 1 {
		t.Fatalf("first live frame: %v", first)
	}
	if next := seqFrame(t, s, true); next[1] != 1 || next[3] != 0 {
		t.Fatalf("trigger must be a single-frame pulse: %v", next)
	}
	loud, err := s.ReadFree(context.Background(), 4000)
	if err != nil {
		t.Fatal(err)
	}
	peak := 0.0
	for _, v := range loud {
		peak = math.Max(peak, math.Abs(float64(v)))
	}
	if peak < .01 {
		t.Fatalf("live voice is silent (peak %g)", peak)
	}
	if s.Position() != 4000 {
		t.Fatalf("free read moved the score to %d", s.Position())
	}
	// Leaving live input and seeking restores the exact score.
	mustVoices(t, s, nil)
	if err := s.Seek(context.Background(), 4000); err != nil {
		t.Fatal(err)
	}
	if pcm := mustRead(t, s, 3000); !reflect.DeepEqual(pcm, reference[8000:8000+len(pcm)]) {
		t.Fatal("score after free play and seek is not exact")
	}
}

func TestLiveVoiceOverridesAndMutesTheScoreDuringPlayback(t *testing.T) {
	d := effectsScore()
	control := mustStream(t, d)
	s := mustStream(t, d)
	// Mute: the score's gate never opens, but the position advances.
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true}})
	for i := 0; i < 2000; i++ {
		seqFrame(t, control, false)
		if out := seqFrame(t, s, false); out[1] != 0 || out[3] != 0 {
			t.Fatalf("muted score gate at frame %d: %v", i, out)
		}
	}
	if s.Position() != 2000 {
		t.Fatalf("position %d", s.Position())
	}
	// A held note overrides the score; release hands back to it in time.
	mustVoices(t, s, map[string]Voice{"melody": {Active: true, Note: 60, Velocity: 1, Retrigger: true}})
	for i := 0; i < 500; i++ {
		seqFrame(t, control, false)
		out := seqFrame(t, s, false)
		if out[1] != 1 || math.Abs(out[0]-261.6255653) > 1e-6 {
			t.Fatalf("held note at frame %d: %v", i, out)
		}
	}
	mustVoices(t, s, map[string]Voice{"melody": {Note: 60, Velocity: 1}})
	for i := 0; i < 3000; i++ {
		want := seqFrame(t, control, false)
		got := seqFrame(t, s, false)
		if got[1] != want[1] || got[3] != want[3] || (want[1] == 1 && got[0] != want[0]) {
			t.Fatalf("score after release differs at frame %d: %v vs %v", i, got, want)
		}
	}
	if count, _ := s.CheckpointUsage(); count != 0 {
		t.Fatalf("live history must not be checkpointed, have %d", count)
	}
}

func TestTappedNoteSoundsForTheMinimumGate(t *testing.T) {
	s := mustStream(t, effectsScore())
	// Pressed and released before the engine saw it.
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true, Note: 72, Velocity: .8, Retrigger: true}})
	hold := int(math.Ceil(MinLiveGate * float64(s.SampleRate())))
	for i := 0; i < hold+20; i++ {
		out := seqFrame(t, s, true)
		if wantGate := i < hold; (out[1] == 1) != wantGate || (out[3] == 1) != (i == 0) {
			t.Fatalf("frame %d: %v", i, out)
		}
	}
	// The retrigger is consumed: later reads do not replay it.
	if out := seqFrame(t, s, true); out[1] != 0 {
		t.Fatal("tap replayed")
	}
}

func TestVoicesSurviveSeekAndUpdates(t *testing.T) {
	d := effectsScore()
	s := mustStream(t, d)
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true, Active: true, Note: 57, Velocity: 1, Retrigger: true}})
	seqFrame(t, s, false)
	if err := s.Seek(context.Background(), 9000); err != nil {
		t.Fatal(err)
	}
	if out := seqFrame(t, s, false); out[1] != 1 || !near(out[0], 220) {
		t.Fatalf("after seek: %v", out)
	}
	d.Nodes[1].Params["duty"] = .4 // parameter update
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if out := seqFrame(t, s, false); out[1] != 1 {
		t.Fatalf("after parameter update: %v", out)
	}
	d.BPM = 100 // structural update
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if out := seqFrame(t, s, false); out[1] != 1 || !near(out[0], 220) {
		t.Fatalf("after structural update: %v", out)
	}
	if got := s.Voices()["melody"]; !got.Active || got.Retrigger {
		t.Fatalf("voices: %+v", got)
	}
}

func TestInvalidVoicesChangeNothing(t *testing.T) {
	s := mustStream(t, effectsScore())
	mustVoices(t, s, map[string]Voice{"melody": {Active: true, Note: 60, Velocity: 1}})
	for _, bad := range []map[string]Voice{
		{"melody": {Note: math.NaN()}},
		{"melody": {Note: 140}},
		{"melody": {Note: 60, Velocity: 1.5}},
		{"melody": {Note: 60, Velocity: -1}},
	} {
		if err := s.SetVoices(bad); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	many := map[string]Voice{}
	for i := 0; i <= MaxVoices; i++ {
		many[string(rune('a'+i%26))+string(rune('a'+i/26))] = Voice{}
	}
	if err := s.SetVoices(many); err == nil {
		t.Fatal("accepted too many voices")
	}
	if got := s.Voices(); len(got) != 1 || !got["melody"].Active {
		t.Fatalf("voices changed: %+v", got)
	}
}
