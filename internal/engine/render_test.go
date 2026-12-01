package engine

import (
	"bytes"
	"context"
	"encoding/binary"
	"math"
	"strings"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

func renderBytes(t *testing.T, d *score.Document, o RenderOptions) []byte {
	t.Helper()
	var b bytes.Buffer
	stats, err := RenderWithOptions(context.Background(), d, &b, o)
	if err != nil {
		t.Fatal(err)
	}
	if want, _ := o.Frames(d); stats.Frames != want || int64(b.Len()) != 44+want*4 {
		t.Fatalf("frames %d, Frames() %d, bytes %d", stats.Frames, want, b.Len())
	}
	return b.Bytes()
}

// gateScore routes two tracks' gates straight to the output through a mixer,
// so the WAV shows exactly which score notes sound.
func gateScore() *score.Document {
	d := testScore()
	d.Beats, d.TailSeconds = 8, .5
	d.Tracks = []score.Track{
		{ID: "a", Patterns: map[string][]score.Step{"p": {{Note: "C4", Beats: .5}, {Note: ".", Beats: .5}}}, Order: score.Order("p", "p", "p", "p", "p", "p", "p", "p")},
		{ID: "b", Patterns: map[string][]score.Step{"p": {{Note: ".", Beats: .25}, {Note: "E4", Beats: 1.5}, {Note: ".", Beats: .25}}}, Order: score.Order("p", "p", "p", "p")},
	}
	d.Nodes = []score.Node{
		{ID: "sa", Type: "sequence", Track: "a"}, {ID: "sb", Type: "sequence", Track: "b"},
		{ID: "mix", Type: "mixer", Params: map[string]float64{"gain_a": .3, "gain_b": .2}},
	}
	d.Connections = []score.Connection{{From: "sa.gate", To: "mix.a"}, {From: "sb.gate", To: "mix.b"}}
	d.Output = score.Output{Left: "mix.out", Right: "mix.out", Gain: 1}
	return d
}

func samples(wav []byte) []int16 {
	out := make([]int16, (len(wav)-44)/2)
	for i := range out {
		out[i] = int16(binary.LittleEndian.Uint16(wav[44+i*2:]))
	}
	return out
}

func TestDefaultOptionsMatchRender(t *testing.T) {
	d := effectsScore()
	var plain bytes.Buffer
	if _, err := Render(context.Background(), d, &plain); err != nil {
		t.Fatal(err)
	}
	for _, o := range []RenderOptions{{}, {EndBeat: d.Beats, Repeats: 1}, {Mute: []string{}}} {
		if !bytes.Equal(renderBytes(t, d, o), plain.Bytes()) {
			t.Fatalf("%+v differs from the plain render", o)
		}
	}
	// Equal options give equal bytes.
	o := RenderOptions{Mute: []string{"melody"}, StartBeat: 3, EndBeat: 7.5, Repeats: 3}
	if !bytes.Equal(renderBytes(t, d, o), renderBytes(t, d, o)) {
		t.Fatal("render with options is not deterministic")
	}
}

func TestMuteSilencesExactlyThatTrack(t *testing.T) {
	d := gateScore()
	mix := samples(renderBytes(t, d, RenderOptions{}))
	onlyB := samples(renderBytes(t, d, RenderOptions{Mute: []string{"a"}}))
	onlyA := samples(renderBytes(t, d, RenderOptions{Mute: []string{"b"}}))
	silent := samples(renderBytes(t, d, RenderOptions{Mute: []string{"a", "b"}}))
	levelA, levelB := int16(math.Round(.3*32767)), int16(math.Round(.2*32767))
	sawA, sawB := false, false
	for i := range mix {
		if silent[i] != 0 || (onlyA[i] != 0 && onlyA[i] != levelA) || (onlyB[i] != 0 && onlyB[i] != levelB) {
			t.Fatalf("sample %d: a %d b %d none %d", i, onlyA[i], onlyB[i], silent[i])
		}
		sawA, sawB = sawA || onlyA[i] != 0, sawB || onlyB[i] != 0
		// The patch is linear, so stems sum to the mix within rounding.
		if diff := int(mix[i]) - int(onlyA[i]) - int(onlyB[i]); diff < -1 || diff > 1 {
			t.Fatalf("stems do not sum to the mix at sample %d: %d vs %d+%d", i, mix[i], onlyA[i], onlyB[i])
		}
	}
	if !sawA || !sawB {
		t.Fatal("a stem is silent")
	}
	for _, track := range []string{"a", "b"} {
		stem := StemOptions(d, RenderOptions{}, track)
		if len(stem.Mute) != 1 || stem.Mute[0] == track {
			t.Fatalf("stem %s: %+v", track, stem)
		}
	}
	if stem := StemOptions(d, RenderOptions{Mute: []string{"a"}}, "a"); len(stem.Mute) != 2 {
		t.Fatalf("a muted track's stem must be silent: %+v", stem)
	}
}

func TestRangeMatchesTheFullRender(t *testing.T) {
	d := effectsScore() // delay, noise and envelopes carry state across the range start
	full := renderBytes(t, d, RenderOptions{})[44:]
	rate := float64(d.SampleRate)
	frame := func(beat float64) int { return int(d.BeatSample(beat)) }
	for _, r := range [][2]float64{{0, 4}, {3.3, 9.75}, {12, 20}} {
		got := renderBytes(t, d, RenderOptions{StartBeat: r[0], EndBeat: r[1]})[44:]
		start, end := frame(r[0]), frame(r[1])
		if !bytes.Equal(got[:(end-start)*4], full[start*4:end*4]) {
			t.Fatalf("range %v is not the matching slice of the full render", r)
		}
		if tail := len(got)/4 - (end - start); tail != int(math.Round((d.Beats*60/d.BPM+d.TailSeconds)*rate))-frame(d.Beats) {
			t.Fatalf("range %v tail is %d frames", r, tail)
		}
	}
}

func TestRepeatsLoopTheRangeWithStateCarryingOn(t *testing.T) {
	d := gateScore()
	full := renderBytes(t, d, RenderOptions{})[44:]
	rate := float64(d.SampleRate)
	start, end := int(math.Round(1*60/d.BPM*rate)), int(math.Round(3.5*60/d.BPM*rate))
	got := renderBytes(t, d, RenderOptions{StartBeat: 1, EndBeat: 3.5, Repeats: 3})[44:]
	n := (end - start) * 4
	for pass := 0; pass < 3; pass++ {
		if !bytes.Equal(got[pass*n:(pass+1)*n], full[start*4:end*4]) {
			t.Fatalf("pass %d of the gate score differs from the range", pass)
		}
	}
	// The tail releases every note held at the range end.
	for _, b := range got[3*n:] {
		if b != 0 {
			t.Fatal("score notes sound in the tail of a range render")
		}
	}
	// With a delay the second pass hears the first pass's echoes: it is not a
	// copy, but the first pass still equals the range of the full song.
	e := effectsScore()
	eFull := renderBytes(t, e, RenderOptions{})[44:]
	start, end = int(math.Round(2*60/e.BPM*float64(e.SampleRate))), int(math.Round(6*60/e.BPM*float64(e.SampleRate)))
	twice := renderBytes(t, e, RenderOptions{StartBeat: 2, EndBeat: 6, Repeats: 2})[44:]
	n = (end - start) * 4
	if !bytes.Equal(twice[:n], eFull[start*4:end*4]) || bytes.Equal(twice[n:2*n], twice[:n]) {
		t.Fatal("repeat passes do not carry module state")
	}
	// Whole-score repeats: the tail comes once, after the last pass.
	whole := renderBytes(t, d, RenderOptions{Repeats: 2})[44:]
	scoreBytes := int(math.Round(d.Beats*60/d.BPM*rate)) * 4
	if !bytes.Equal(whole[:scoreBytes], whole[scoreBytes:2*scoreBytes]) || len(whole) != len(full)+scoreBytes {
		t.Fatal("whole-score repeats")
	}
}

func TestInvalidRenderOptions(t *testing.T) {
	d := gateScore()
	for _, c := range []struct {
		o    RenderOptions
		want string
	}{
		{RenderOptions{Mute: []string{"nope"}}, "unknown track"},
		{RenderOptions{StartBeat: 4, EndBeat: 2}, "render range"},
		{RenderOptions{StartBeat: -1}, "render range"},
		{RenderOptions{EndBeat: 9}, "render range"},
		{RenderOptions{StartBeat: math.NaN()}, "finite"},
		{RenderOptions{Repeats: -1}, "repeats"},
		{RenderOptions{Repeats: MaxRepeats + 1}, "repeats"},
		{RenderOptions{StartBeat: 1, EndBeat: 1.00001}, "shorter than one"},
	} {
		var b bytes.Buffer
		if _, err := RenderWithOptions(context.Background(), d, &b, c.o); err == nil || !strings.Contains(err.Error(), c.want) || b.Len() != 0 {
			t.Fatalf("%+v: %v (%d bytes)", c.o, err, b.Len())
		}
	}
}

func TestRangeWarmUpIsCancellable(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var b bytes.Buffer
	if _, err := RenderWithOptions(ctx, effectsScore(), &b, RenderOptions{StartBeat: 10}); err == nil || b.Len() != 0 {
		t.Fatalf("cancelled warm-up: %v %d", err, b.Len())
	}
}

// Live mute: muted reads must not leave checkpoints that a later seek would
// restore, so unmuting and seeking plays the score exactly.
func TestLiveMuteDoesNotPoisonCheckpoints(t *testing.T) {
	d := effectsScore()
	reference := collect(t, mustStream(t, d))
	s := mustStream(t, d)
	mustRead(t, s, 6000) // canonical checkpoints at 4000
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true}})
	for s.Position() < 40000 {
		mustRead(t, s, 2048)
	}
	if count, _ := s.CheckpointUsage(); count != 1 {
		t.Fatalf("muted playback saved checkpoints: %d", count)
	}
	mustVoices(t, s, map[string]Voice{"melody": {}})
	for _, frame := range []int64{5000, 0, 30000} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		got := mustRead(t, s, 4096)
		for i := range got {
			if got[i] != reference[int(frame)*2+i] {
				t.Fatalf("seek to %d after unmuting differs at %d", frame, i)
			}
		}
	}
	// Muting while stopped (free reads) also holds: no score, no checkpoints.
	mustVoices(t, s, map[string]Voice{"melody": {Mute: true}})
	if _, err := s.ReadFree(context.Background(), 512); err != nil {
		t.Fatal(err)
	}
	if err := s.Seek(context.Background(), 8000); err != nil {
		t.Fatal(err)
	}
	mustVoices(t, s, nil)
	got := mustRead(t, s, 2048)
	for i := range got {
		if got[i] != reference[8000*2+i] {
			t.Fatal("seek after a muted free read differs")
		}
	}
}

// pitchFXScore outputs one track's pitch and gate directly, with slide, arp and
// vibrato notes, so the WAV shows the sequence's exact state.
func pitchFXScore() *score.Document {
	d := gateScore()
	d.Beats, d.TailSeconds = 12, 0
	f := func(x float64) *float64 { return &x }
	d.Tracks = []score.Track{{ID: "a", Patterns: map[string][]score.Step{"p": {
		{Note: "C4", Beats: .75},
		{Note: ".", Beats: .25},
		{Note: "G4", Beats: 1, FX: &score.StepFX{Slide: f(.5), Arp: []int{0, 4, 7}, VibratoDepth: f(1), VibratoRate: f(5)}},
		{Note: ".", Beats: .5},
		{Note: "E4", Beats: 1.5, FX: &score.StepFX{Slide: f(1)}},
	}}, Order: score.Order("p", "p", "p")}}
	d.Nodes = []score.Node{{ID: "sa", Type: "sequence", Track: "a"}, {ID: "mix", Type: "mixer", Params: map[string]float64{"gain_a": .0005, "gain_b": .1}}}
	d.Connections = []score.Connection{{From: "sa.freq", To: "mix.a"}, {From: "sa.gate", To: "mix.b"}}
	return d
}

// A repeat pass restores the sequence as a live loop's seek would: every pass
// of the pitch/gate output equals the range in the full render, even when the
// range starts in a rest after a plain note or an arpeggio, or mid-slide.
func TestRepeatsRestorePitchEffects(t *testing.T) {
	d := pitchFXScore()
	full := renderBytes(t, d, RenderOptions{})[44:]
	frame := func(beat float64) int { return int(d.BeatSample(beat)) }
	for _, r := range [][2]float64{{0.8, 3.3}, {1.25, 5}, {2.1, 7.3}, {0.5, 4.25}, {0, 12}} {
		got := renderBytes(t, d, RenderOptions{StartBeat: r[0], EndBeat: r[1], Repeats: 3})[44:]
		start, end := frame(r[0]), frame(r[1])
		n := (end - start) * 4
		for pass := 0; pass < 3; pass++ {
			if !bytes.Equal(got[pass*n:(pass+1)*n], full[start*4:end*4]) {
				for i := 0; i < n; i += 4 {
					if got[pass*n+i] != full[start*4+i] || got[pass*n+i+1] != full[start*4+i+1] {
						t.Fatalf("range %v pass %d differs at frame %d", r, pass, i/4)
					}
				}
			}
		}
	}
}

// A groove can pull the note written at the range start earlier than the
// range, so it is already sounding there. The first pass is the slice of the
// full song (no note-on at its start); every repeat pass retriggers it.
func TestRepeatsRetriggerANoteSoundingAtTheRangeStart(t *testing.T) {
	d := gateScore()
	d.Tracks = d.Tracks[:1]
	d.Tracks[0].Patterns["p"] = []score.Step{{Note: "C4", Beats: .5}, {Note: "E4", Beats: .5}}
	d.Tracks[0].Groove = &score.Groove{Grid: .5, Weights: []float64{5, 7}}
	d.Nodes = d.Nodes[:1]
	d.Connections = nil
	d.Output = score.Output{Left: "sa.trigger", Right: "sa.gate", Gain: .5}
	events, err := d.CompileTrack("a")
	if err != nil {
		t.Fatal(err)
	}
	start, end := d.BeatSample(1.5), d.BeatSample(3.5)
	var spanning bool
	for _, e := range events {
		spanning = spanning || (e.Start < start && e.End > start)
	}
	if !spanning {
		t.Fatal("test score: no note spans the range start")
	}
	got := samples(renderBytes(t, d, RenderOptions{StartBeat: 1.5, EndBeat: 3.5, Repeats: 3}))
	full := samples(renderBytes(t, d, RenderOptions{}))
	n := int(end - start)
	for pass := 0; pass < 3; pass++ {
		at := pass * n * 2
		if got[at+1] == 0 {
			t.Fatalf("pass %d: gate low at the range start", pass)
		}
		if wantTrigger := pass > 0; (got[at] != 0) != wantTrigger {
			t.Fatalf("pass %d: trigger %d at the range start", pass, got[at])
		}
		// Apart from that note-on the pass is the range of the full song.
		for i := 2; i < n*2; i++ {
			if got[at+i] != full[int(start)*2+i] {
				t.Fatalf("pass %d differs at sample %d", pass, i)
			}
		}
	}
}
