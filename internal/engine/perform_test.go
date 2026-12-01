package engine

import (
	"context"
	"math"
	"reflect"
	"strings"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// cueScore: 8 kHz, 120 BPM, so 4000 samples per beat. lead plays a (1 beat)
// and b (2 beats); bass plays x and y (2 beats each).
func cueScore() *score.Document {
	d := testScore()
	d.Beats, d.TailSeconds = 8, 0
	d.Tracks = []score.Track{
		{ID: "lead", Patterns: map[string][]score.Step{
			"a": {{Note: "A4", Beats: 1}},
			"b": {{Note: "C5", Beats: .5}, {Note: "E5", Beats: .5}, {Note: "G5", Beats: 1}},
		}, Order: score.Order("a", "a", "b", "a", "b")},
		{ID: "bass", Patterns: map[string][]score.Step{
			"x": {{Note: "A2", Beats: 2}},
			"y": {{Note: "E2", Beats: 2}},
		}, Order: score.Order("x", "y", "x", "y")},
	}
	d.Nodes = []score.Node{
		{ID: "lead_seq", Type: "sequence", Track: "lead"}, {ID: "bass_seq", Type: "sequence", Track: "bass"},
		{ID: "osc", Type: "sine"}, {ID: "amp", Type: "vca"},
	}
	d.Connections = []score.Connection{{From: "lead_seq.freq", To: "osc.freq"}, {From: "osc.out", To: "amp.in"}, {From: "lead_seq.gate", To: "amp.gain"}}
	d.Output = score.Output{Left: "amp.out", Right: "amp.out", Gain: .5}
	return d
}

// seqRun reads n single frames and returns each frame's outputs of the
// sequence unit at index unit: freq, gate, velocity, trigger.
func seqRun(t *testing.T, s *Stream, unit, n int) [][]float64 {
	t.Helper()
	out := make([][]float64, n)
	for i := range out {
		mustRead(t, s, 1)
		out[i] = append([]float64(nil), s.patch.units[unit].outputs...)
	}
	return out
}

func hz(midi float64) float64 { return 440 * math.Exp2((midi-69)/12) }

func skip(t *testing.T, s *Stream, frames int) {
	t.Helper()
	for frames > 0 {
		n := min(frames, MaxBlockFrames)
		mustRead(t, s, n)
		frames -= n
	}
}

func mustCue(t *testing.T, s *Stream, cues ...Cue) {
	t.Helper()
	if err := s.Cue(cues); err != nil {
		t.Fatal(err)
	}
}

func entry(i int) *int { return &i }

func TestEnteringLiveModeIsSeamless(t *testing.T) {
	d := fxScore()
	reference := collect(t, mustStream(t, d))
	for _, at := range []int{1, 3999, 4000, 12345, 70001} {
		s := mustStream(t, d)
		skip(t, s, at)
		s.SetPerformance(true)
		rest := int(s.Frames()) - at
		var pcm []float32
		for rest > 0 {
			n := min(rest, 1999)
			pcm = append(pcm, mustRead(t, s, n)...)
			rest -= n
		}
		if !reflect.DeepEqual(pcm, reference[at*2:]) {
			t.Fatalf("entering live mode at %d changed the song", at)
		}
		if !s.Performing() || s.Position() != s.Frames() {
			t.Fatal("bad live state")
		}
		// Live mode plays on past the song's end.
		if len(mustRead(t, s, 64)) != 128 || s.Position() != s.Frames()+64 {
			t.Fatal("live mode stopped at the song's end")
		}
	}
}

func TestPatternCueFiresAtPatternEnd(t *testing.T) {
	s := mustStream(t, cueScore())
	skip(t, s, 1000)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Transpose: 2})
	clips := s.Clips()
	if clips[0].Track != "lead" || clips[0].Mode != ClipOrder || clips[0].Pattern != "a" || clips[0].Start != 0 || clips[0].End != 4000 || clips[0].Pending == nil || clips[0].Pending.Frame != 4000 || clips[0].Pending.Quantize != "pattern" {
		t.Fatalf("clips before firing: %+v %+v", clips[0], clips[0].Pending)
	}
	frames := seqRun(t, s, 0, 3000+8000+10)
	at := func(sample int) []float64 { return frames[sample-1000] }
	if at(3999)[0] != 440 || at(4000)[3] != 1 || at(4000)[0] != hz(74) {
		t.Fatalf("cue did not fire at the pattern end: %v %v", at(3999), at(4000))
	}
	// The pattern loops (2 beats = 8000 samples) with its transpose.
	if at(12000)[3] != 1 || at(12000)[0] != hz(74) || at(6000)[0] != hz(78) || at(8000)[0] != hz(81) {
		t.Fatalf("pattern did not loop: %v %v %v", at(12000), at(6000), at(8000))
	}
	clips = s.Clips()
	if clips[0].Mode != ClipPattern || clips[0].Pattern != "b" || clips[0].Transpose != 2 || clips[0].Loop != 1 || clips[0].Start != 12000 || clips[0].End != 20000 || clips[0].Pending != nil {
		t.Fatalf("clips after firing: %+v", clips[0])
	}
	// bass kept playing its order meanwhile.
	if clips[1].Track != "bass" || clips[1].Mode != ClipOrder || clips[1].Entry != 1 || clips[1].Pattern != "y" {
		t.Fatalf("bass: %+v", clips[1])
	}
}

func TestGridNowStopAndIdleCues(t *testing.T) {
	s := mustStream(t, cueScore())
	skip(t, s, 5000)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Transpose: 1, Quantize: "2"})
	if p := s.Clips()[0].Pending; p.Frame != 8000 {
		t.Fatalf("2-beat grid from 5000 should fire at 8000: %+v", p)
	}
	frames := seqRun(t, s, 0, 3001)
	if frames[2999][3] != 0 || frames[3000][3] != 1 || frames[3000][0] != hz(73) {
		t.Fatalf("grid cue: %v %v", frames[2999], frames[3000])
	}
	// now: fires on the first frame of the next read, mid-pattern.
	mustCue(t, s, Cue{Track: "lead", Pattern: "a", Quantize: "now"})
	if p := s.Clips()[0].Pending; p.Frame != 8001 {
		t.Fatalf("now: %+v", p)
	}
	// The onset one sample after the grid note is nudged to keep the
	// two-sample trigger spacing.
	if f := seqRun(t, s, 0, 2); f[0][3] != 0 || f[1][3] != 1 || f[1][0] != 440 {
		t.Fatalf("now cue: %v", f)
	}
	// Stop at the end of the pattern (a started at 8001, 1 beat: ends 12001).
	mustCue(t, s, Cue{Track: "lead", Stop: true})
	if p := s.Clips()[0].Pending; p.Frame != 12001 || p.Mode != ClipStopped {
		t.Fatalf("stop: %+v", p)
	}
	frames = seqRun(t, s, 0, 7999) // samples 8003..16001
	if frames[12000-8003][1] != 0 || frames[11000-8003][1] != 1 || s.Clips()[0].Mode != ClipStopped {
		t.Fatalf("stop: %v %+v", frames[12000-8003], s.Clips()[0])
	}
	for _, f := range frames[12001-8003:] {
		if f[1] != 0 || f[3] != 0 {
			t.Fatal("stopped track sounded")
		}
	}
	// A pattern cue on a stopped track waits for the next 4-beat bar.
	mustCue(t, s, Cue{Track: "lead", Pattern: "a"})
	if p := s.Clips()[0].Pending; p.Frame != 32000 || p.Quantize != "pattern" {
		t.Fatalf("idle cue: %+v at %d", p, s.Position())
	}
}

func TestSceneCueStartsTracksTogether(t *testing.T) {
	s := mustStream(t, cueScore())
	skip(t, s, 2500)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Entry: entry(3), Quantize: "4"}, Cue{Track: "bass", Entry: entry(2), Quantize: "4"})
	lead := seqRun(t, s, 0, 21000-2500)
	clips := s.Clips()
	if clips[0].Mode != ClipOrder || clips[0].Entry != 4 || clips[1].Mode != ClipOrder || clips[1].Entry != 2 || clips[1].Start != 16000 {
		t.Fatalf("scene: %+v", clips)
	}
	if f := lead[16000-2500]; f[3] != 1 || f[0] != 440 {
		t.Fatalf("lead entry 3 did not start at 16000: %v", f)
	}
	// Entry 3 (a, 1 beat) then entry 4 (b) at 20000.
	if f := lead[20000-2500]; f[3] != 1 || f[0] != hz(72) {
		t.Fatalf("lead did not continue its order: %v", f)
	}
	// After entry 4 (ends at 28000) the order clip stops.
	seqRun(t, s, 0, 7100)
	if c := s.Clips()[0]; c.Mode != ClipStopped || c.Start != 28000 {
		t.Fatalf("order clip should stop after the last entry: %+v", c)
	}
}

func TestFXInClipsUseLoopCounts(t *testing.T) {
	d := cueScore()
	d.Tracks[0].Patterns["e"] = []score.Step{{Note: "A4", Beats: 1, FX: &score.StepFX{Every: whole(2), EveryOffset: whole(1)}}}
	d.Tracks[0].Patterns["c"] = []score.Step{{Note: "A4", Beats: .25, FX: &score.StepFX{Chance: num(.5)}}}
	s := mustStream(t, d)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "e", Quantize: "now"})
	frames := seqRun(t, s, 0, 16000)
	for loop := 0; loop < 4; loop++ {
		if played := frames[loop*4000][3] == 1; played != (loop%2 == 1) {
			t.Fatalf("every 2 offset 1 on loop %d: played %v", loop, played)
		}
	}
	// Chance rolls per loop: deterministic, but not the same every loop.
	run := func() []float64 {
		s := mustStream(t, d)
		s.SetPerformance(true)
		mustCue(t, s, Cue{Track: "lead", Pattern: "c", Quantize: "now"})
		var triggers []float64
		for _, f := range seqRun(t, s, 0, 64000) {
			triggers = append(triggers, f[3])
		}
		return triggers
	}
	a, b := run(), run()
	if !reflect.DeepEqual(a, b) {
		t.Fatal("chance in clips is not deterministic")
	}
	hits := 0
	for _, x := range a {
		hits += int(x)
	}
	if hits == 0 || hits == 64 {
		t.Fatalf("chance 0.5 over 64 loops hit %d times", hits)
	}
}

func TestLeavingLiveModeReturnsToTheSong(t *testing.T) {
	d := cueScore()
	s := mustStream(t, d)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Quantize: "now"}, Cue{Track: "bass", Stop: true, Quantize: "now"})
	skip(t, s, 10000)
	s.SetPerformance(false)
	if s.Performing() || s.Clips() != nil {
		t.Fatal("still performing")
	}
	song := mustStream(t, d)
	skip(t, song, 10000)
	got, want := seqRun(t, s, 0, 6000), seqRun(t, song, 0, 6000)
	for i := range got {
		// Gate and trigger follow the song at once; the held frequency
		// joins the song at its next note.
		if got[i][1] != want[i][1] || got[i][3] != want[i][3] {
			t.Fatalf("frame %d after leaving: %v want %v", 10000+i, got[i], want[i])
		}
	}
	if !reflect.DeepEqual(got[5999], want[5999]) {
		t.Fatalf("not back on the song: %v %v", got[5999], want[5999])
	}
	// Leaving past the end of the song finishes the stream.
	s.SetPerformance(true)
	skip(t, s, int(s.Frames()-s.Position())+100)
	s.SetPerformance(false)
	if len(mustRead(t, s, 10)) != 0 {
		t.Fatal("song did not end after leaving live mode past its end")
	}
}

func TestLiveModeDeterministicWithSameCues(t *testing.T) {
	d := fxScore()
	run := func() []float32 {
		s := mustStream(t, d)
		var pcm []float32
		pcm = append(pcm, mustRead(t, s, 3000)...)
		s.SetPerformance(true)
		mustCue(t, s, Cue{Track: "melody", Pattern: "b", Transpose: 3, Quantize: "1"})
		pcm = append(pcm, mustRead(t, s, 7000)...)
		mustCue(t, s, Cue{Track: "melody", Entry: entry(5)})
		pcm = append(pcm, mustRead(t, s, 8000)...)
		pcm = append(pcm, mustRead(t, s, 8000)...)
		pcm = append(pcm, mustRead(t, s, 4000)...)
		mustCue(t, s, Cue{Track: "melody", Pattern: "a", Quantize: "now"})
		for i := 0; i < 15; i++ {
			pcm = append(pcm, mustRead(t, s, 6000)...)
		}
		return pcm
	}
	a, b := run(), run()
	if !reflect.DeepEqual(a, b) {
		t.Fatal("same cue sequence rendered differently")
	}
	if len(a) != 2*120000 {
		t.Fatalf("live mode output %d samples", len(a))
	}
}

func TestCueValidationAndAtomicity(t *testing.T) {
	s := mustStream(t, cueScore())
	if err := s.Cue([]Cue{{Track: "lead", Pattern: "a"}}); err == nil || !strings.Contains(err.Error(), "live mode") {
		t.Fatalf("cue outside live mode: %v", err)
	}
	s.SetPerformance(true)
	for name, c := range map[string]Cue{
		"unknown track":   {Track: "nope", Pattern: "a"},
		"unknown pattern": {Track: "lead", Pattern: "z"},
		"two actions":     {Track: "lead", Pattern: "a", Stop: true},
		"no action":       {Track: "lead"},
		"entry range":     {Track: "lead", Entry: entry(5)},
		"entry negative":  {Track: "lead", Entry: entry(-1)},
		"transpose":       {Track: "lead", Pattern: "a", Transpose: 49},
		"midi range":      {Track: "bass", Pattern: "x", Transpose: -48},
		"transpose stop":  {Track: "lead", Stop: true, Transpose: 1},
		"quantize":        {Track: "lead", Pattern: "a", Quantize: "3"},
	} {
		if err := s.Cue([]Cue{{Track: "bass", Stop: true}, c}); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	for _, c := range s.Clips() {
		if c.Pending != nil {
			t.Fatal("rejected cue batch partly applied")
		}
	}
	if err := s.Cue(make([]Cue, MaxCues+1)); err == nil {
		t.Fatal("too many cues accepted")
	}
}

func TestStructuralUpdateKeepsClipsAndSeekRestartsSong(t *testing.T) {
	d := cueScore()
	s := mustStream(t, d)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Quantize: "now"})
	skip(t, s, 10000)
	mustCue(t, s, Cue{Track: "bass", Pattern: "y", Quantize: "8"})
	d.Tracks[0].Patterns["b"][0].Note = "D5"
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	clips := s.Clips()
	if !s.Performing() || s.Position() != 10000 || clips[0].Pattern != "b" || clips[0].Start != 8000 || clips[1].Pending == nil || clips[1].Pending.Frame != 32000 {
		t.Fatalf("update lost live state: %v %d %+v", s.Performing(), s.Position(), clips)
	}
	// The edited pattern plays on its loop grid: next loop at 16000.
	if f := seqRun(t, s, 0, 6001)[6000]; f[3] != 1 || f[0] != hz(74) {
		t.Fatalf("edited loop: %v", f)
	}
	// Deleting the playing pattern stops the track.
	delete(d.Tracks[0].Patterns, "b")
	d.Tracks[0].Order = score.Order("a")
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if s.Clips()[0].Mode != ClipStopped {
		t.Fatalf("deleted pattern still playing: %+v", s.Clips()[0])
	}
	if err := s.Seek(context.Background(), 2000); err != nil {
		t.Fatal(err)
	}
	if c := s.Clips(); !s.Performing() || c[0].Mode != ClipOrder || c[1].Pending != nil {
		t.Fatalf("seek in live mode: %+v", c)
	}
}
