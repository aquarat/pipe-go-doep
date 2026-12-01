package engine

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// modulatorScore drives a pulse through an arpeggio table, an AHD amp envelope,
// a tempo-synced drunk LFO on duty and a free sine LFO on the filter cutoff.
func modulatorScore() *score.Document {
	d := effectsScore()
	d.BPM, d.Beats, d.TailSeconds = 137, 24, .5
	half := .5
	d.Nodes = []score.Node{
		{ID: "seq", Type: "sequence", Track: "melody"},
		{ID: "arp", Type: "table", Params: map[string]float64{"step_beats": .0625, "loop": 1}, Rows: []score.Row{{}, {Transpose: 12, Level: &half}, {Transpose: 7}, {Transpose: -5}}},
		{ID: "osc", Type: "pulse"},
		{ID: "wobble", Type: "lfo", Params: map[string]float64{"shape": 6, "sync_beats": .75, "depth": .25, "offset": .5}},
		{ID: "sweep", Type: "lfo", Params: map[string]float64{"rate": 3.1, "depth": 900, "offset": 1400, "mode": 1}},
		{ID: "env", Type: "ahd", Params: map[string]float64{"attack": .002, "hold": .03, "decay": .15, "curve": 1}},
		{ID: "amp", Type: "vca"},
		{ID: "filter", Type: "lowpass"},
	}
	d.Connections = []score.Connection{
		{From: "seq.freq", To: "arp.freq"}, {From: "seq.trigger", To: "arp.trigger"}, {From: "arp.freq", To: "osc.freq"},
		{From: "wobble.out", To: "osc.duty"}, {From: "seq.trigger", To: "sweep.trigger"}, {From: "sweep.out", To: "filter.cutoff"},
		{From: "seq.trigger", To: "env.trigger"}, {From: "osc.out", To: "amp.in"}, {From: "env.out", To: "amp.gain"}, {From: "amp.out", To: "filter.in"},
	}
	d.Output = score.Output{Left: "filter.out", Right: "filter.out", Gain: .5}
	return d
}

func TestModulatorsLiveSeekMatchesStraightRender(t *testing.T) {
	d := modulatorScore()
	reference := collect(t, mustStream(t, d))
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	silent := true
	for frame := 0; frame < len(reference)/2; frame++ {
		left, _ := p.tick()
		if left != 0 {
			silent = false
		}
	}
	if silent {
		t.Fatal("modulator patch is silent")
	}
	s := mustStream(t, d)
	for _, frame := range []int64{50003, 4011, 39000, 0, 3999, 4000, 4001, 12003, 2048, 39000, 50003, 0} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		pcm := mustRead(t, s, 2011)
		if !reflect.DeepEqual(pcm, reference[int(frame)*2:int(frame)*2+len(pcm)]) {
			t.Fatalf("non-exact seek at %d", frame)
		}
	}
	if count, _ := s.CheckpointUsage(); count == 0 {
		t.Fatal("no checkpoints were taken")
	}
}

func TestTableTransposesSequenceInGraph(t *testing.T) {
	d := modulatorScore()
	d.Nodes[1].Params["step_beats"] = .025 // four rows fit inside the first note
	p, err := Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	arp := &p.units[1]
	step := .025 * 60 / 137 * 8000
	var got []float64
	for i, k := 0, 0; k < 4; i++ {
		p.tick()
		if i == int(float64(k)*step+step/2) {
			got = append(got, arp.outputs[0], arp.outputs[2])
			k++
		}
	}
	want := []float64{220, 1, 440, .5, 220 * 1.4983070768766815, 1, 220 * 0.7491535384383408, 1}
	for i := range want {
		if d := got[i] - want[i]; d > 1e-9 || d < -1e-9 {
			t.Fatalf("table outputs %v, want %v", got, want)
		}
	}
}

func TestRowsSchemaAndLiveRowEdit(t *testing.T) {
	d := modulatorScore()
	d.Nodes[2].Rows = []score.Row{{}}
	if _, err := Compile(d); err == nil || !strings.Contains(err.Error(), "only table") {
		t.Fatalf("rows on a pulse: %v", err)
	}
	d = modulatorScore()
	d.Nodes[1].Rows = make([]score.Row, 17)
	if err := d.Validate(); err == nil {
		t.Fatal("accepted 17 rows")
	}
	d.Nodes[1].Rows = []score.Row{{Transpose: 49}}
	if err := d.Validate(); err == nil {
		t.Fatal("accepted transpose 49")
	}
	d.Nodes[1].Rows = []score.Row{}
	if err := d.Validate(); err == nil {
		t.Fatal("accepted empty rows")
	}
	d.Nodes[1].Rows = []score.Row{{Transpose: 3}}
	d.Nodes[1].Params = map[string]float64{"length": 2}
	if _, err := Compile(d); err == nil || !strings.Contains(err.Error(), "length") {
		t.Fatalf("length beyond rows: %v", err)
	}
	// A rows-only edit is a parameter update: history (position, module) is kept.
	d = modulatorScore()
	s := mustStream(t, d)
	mustRead(t, s, 777)
	module := s.patch.units[1].module
	d.Nodes[1].Rows[0].Transpose = 24
	if err := s.Update(context.Background(), d); err != nil {
		t.Fatal(err)
	}
	if s.patch.units[1].module != module || s.Position() != 777 {
		t.Fatal("row edit rebuilt the table")
	}
	fresh := mustStream(t, d)
	for _, frame := range []int64{100, 777} {
		if err := s.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		if err := fresh.Seek(context.Background(), frame); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(mustRead(t, s, 300), mustRead(t, fresh, 300)) {
			t.Fatalf("seek after a row edit differs at %d", frame)
		}
	}
	// JSON keeps rows and defaults level to 1.
	doc, err := score.Parse(strings.NewReader(`{"version":1,"title":"t","sample_rate":8000,"bpm":120,"beats":1,"tail_seconds":0,"tracks":[],
		"nodes":[{"id":"t","type":"table","rows":[{"transpose":7},{"level":0.5}]}],"connections":[],"output":{"left":"t.level","right":"t.ratio","gain":1}}`))
	if err != nil {
		t.Fatal(err)
	}
	if r := doc.Nodes[0].Rows; len(r) != 2 || r[0].Transpose != 7 || r[0].Level != nil || *r[1].Level != .5 {
		t.Fatalf("parsed rows %+v", r)
	}
	if _, err := score.Parse(strings.NewReader(`{"version":1,"title":"t","sample_rate":8000,"bpm":120,"beats":1,"tail_seconds":0,"tracks":[],
		"nodes":[{"id":"t","type":"table","rows":[{"pitch":7}]}],"connections":[],"output":{"left":"t.level","right":"t.ratio","gain":1}}`)); err == nil {
		t.Fatal("accepted an unknown row key")
	}
}
