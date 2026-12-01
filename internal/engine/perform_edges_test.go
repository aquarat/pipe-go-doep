package engine

// Regression tests from the independent review of live cue mode.

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// A pending pattern-end cue survives an edit that deletes the playing
// pattern: the track stops, so the cue waits for the next bar and fires.
func TestPendingCueFiresAfterPlayingPatternDeleted(t *testing.T) {
	d := cueScore()
	s := mustStream(t, d)
	s.SetPerformance(true)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Quantize: "now"})
	skip(t, s, 1000)
	mustCue(t, s, Cue{Track: "lead", Pattern: "a"}) // at the end of b's pass (8000)
	delete(d.Tracks[0].Patterns, "b")
	d.Tracks[0].Order = score.Order("a")
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	c := s.Clips()[0]
	if c.Mode != ClipStopped || c.Pending == nil || c.Pending.Frame != 16000 {
		t.Fatalf("after edit: %+v %+v", c, c.Pending)
	}
	skip(t, s, 15001)
	if c := s.Clips()[0]; c.Mode != ClipPattern || c.Pattern != "a" || c.Start != 16000 || c.Pending != nil {
		t.Fatalf("cue did not fire at the bar: %+v", c)
	}
}

// Grid cues are rescheduled on the new tempo after an edit.
func TestPendingGridCueFollowsTempoChange(t *testing.T) {
	d := cueScore()
	s := mustStream(t, d)
	s.SetPerformance(true)
	skip(t, s, 1000)
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Quantize: "4"}) // beat 4 = frame 16000 at 120 BPM
	d.BPM = 60                                                     // beat 4 is now frame 32000
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if p := s.Clips()[0].Pending; p == nil || p.Frame != 32000 {
		t.Fatalf("pending after tempo change: %+v", p)
	}
	skip(t, s, 31000)
	if c := s.Clips()[0]; c.Pending == nil || c.Mode == ClipPattern {
		t.Fatalf("fired early: %+v", c)
	}
	skip(t, s, 1)
	if c := s.Clips()[0]; c.Mode != ClipPattern || c.Start != 32000 {
		t.Fatalf("at 32000: %+v", c)
	}
}

type countdownCtx struct {
	context.Context
	n int
}

func (c *countdownCtx) Err() error {
	c.n--
	if c.n < 0 {
		return context.Canceled
	}
	return nil
}

// A seek cancelled part-way through its replay leaves a consistent live mode.
func TestFailedSeekKeepsLiveModeConsistent(t *testing.T) {
	s := mustStream(t, cueScore())
	s.SetPerformance(true)
	skip(t, s, 20000)
	if err := s.Seek(&countdownCtx{Context: context.Background(), n: 3}, 30000); err == nil {
		t.Fatal("seek was not cancelled")
	}
	if !s.Performing() || len(s.Clips()) != 2 {
		t.Fatalf("inconsistent after failed seek: %v %+v", s.Performing(), s.Clips())
	}
	mustCue(t, s, Cue{Track: "lead", Pattern: "a"})
	if s.Clips()[0].Pending == nil {
		t.Fatal("cue after failed seek not queued")
	}
	// A rejected seek (bad frame) changes nothing.
	before := s.Clips()
	if err := s.Seek(context.Background(), s.Frames()+1); err == nil || !reflect.DeepEqual(before, s.Clips()) {
		t.Fatalf("rejected seek changed live state: %v", err)
	}
}

// With a groove whose cycle is not a whole number of beats, grid and now cues
// start the new clip exactly where the old one is cut.
func TestGroovedGridAndNowCuesHaveNoGap(t *testing.T) {
	d := cueScore()
	d.Tracks[0].Groove = &score.Groove{Grid: .5, Weights: []float64{2, 1, 1}} // cycle 1.5 beats
	s := mustStream(t, d)
	s.SetPerformance(true)
	skip(t, s, 1000)
	mustCue(t, s, Cue{Track: "lead", Pattern: "a", Quantize: "4"})
	fire := s.Clips()[0].Pending.Frame
	frames := seqRun(t, s, 0, 20000)
	if f := frames[fire-1000]; f[3] != 1 || f[1] != 1 {
		t.Fatalf("no onset at the grid cue's frame %d: %v", fire, f)
	}
	if c := s.Clips()[0]; c.Start != fire {
		t.Fatalf("pass starts at %d, cue fired at %d", c.Start, fire)
	}
	at := s.Position()
	mustCue(t, s, Cue{Track: "lead", Pattern: "b", Quantize: "now"})
	if f := seqRun(t, s, 0, 3); f[0][3] != 1 && f[2][3] != 1 {
		t.Fatalf("now cue on a grooved track did not start at once: %v", f)
	}
	if c := s.Clips()[0]; c.Start < at || c.Start > at+2 {
		t.Fatalf("now cue pass starts at %d, cued at %d", c.Start, at)
	}
}

// Patterns too short to loop in real time are rejected with a clear message.
func TestTinyPatternClipsAreRejected(t *testing.T) {
	d := cueScore()
	d.Tracks[0].Patterns["t"] = []score.Step{{Note: "A4", Beats: 0.000001}}
	d.Tracks[0].Patterns["ok"] = []score.Step{{Note: "A4", Beats: float64(MinLoopFrames) / 4000}} // exactly 64 frames
	s := mustStream(t, d)
	s.SetPerformance(true)
	if err := s.Cue([]Cue{{Track: "lead", Pattern: "t"}}); err == nil || !strings.Contains(err.Error(), "too short to loop") {
		t.Fatalf("tiny pattern: %v", err)
	}
	mustCue(t, s, Cue{Track: "lead", Pattern: "ok", Quantize: "now"})
	skip(t, s, 640)
	if c := s.Clips()[0]; c.Mode != ClipPattern || c.Loop != 9 || c.End != 640 {
		t.Fatalf("64-frame loop: %+v", c)
	}
	// An edit that shrinks a playing loop below the minimum stops it.
	d.Tracks[0].Patterns["ok"] = []score.Step{{Note: "A4", Beats: 0.001}}
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if c := s.Clips()[0]; c.Mode != ClipStopped {
		t.Fatalf("shrunk loop still playing: %+v", c)
	}
}

// Entering live mode at the start plays the song to its end unchanged.
func TestLiveModeMatchesSongToItsEnd(t *testing.T) {
	d := cueScore()
	d.Beats = 6
	d.Tracks[0].Patterns["a"] = []score.Step{{Note: "A4", Beats: 1, Gate: num(1)}}
	song := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	s.SetPerformance(true)
	var pcm []float32
	for len(pcm) < len(song) {
		pcm = append(pcm, mustRead(t, s, min(1000, (len(song)-len(pcm))/2))...)
	}
	if !reflect.DeepEqual(song, pcm) {
		t.Fatal("live mode differs from the song")
	}
}
