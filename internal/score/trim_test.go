package score

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestConnectionTrimDefaultsValidationAndRoundTrip(t *testing.T) {
	d := fixture()
	if s, o := d.Connections[0].Trim(); s != 1 || o != 0 {
		t.Fatalf("default trim = %g, %g", s, o)
	}
	b, _ := json.Marshal(d)
	if strings.Contains(string(b), "scale") || strings.Contains(string(b), "offset") {
		t.Fatalf("default trim must be omitted: %s", b)
	}
	d.Connections[0].Scale, d.Connections[0].Offset = number(-2.5), number(440)
	if s, o := d.Connections[0].Trim(); s != -2.5 || o != 440 {
		t.Fatalf("trim = %g, %g", s, o)
	}
	b, _ = json.Marshal(d)
	parsed, err := Parse(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if s, o := parsed.Connections[0].Trim(); s != -2.5 || o != 440 {
		t.Fatalf("round trip trim = %g, %g", s, o)
	}
	for _, bad := range []float64{math.NaN(), math.Inf(1), 1e6 + 1, -1e6 - 1} {
		for _, field := range []string{"scale", "offset"} {
			d := fixture()
			if field == "scale" {
				d.Connections[0].Scale = number(bad)
			} else {
				d.Connections[0].Offset = number(bad)
			}
			if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "scale and offset") {
				t.Fatalf("%s %g accepted: %v", field, bad, err)
			}
		}
	}
	d = fixture()
	d.Connections[0].Scale, d.Connections[0].Offset = number(1e6), number(-1e6)
	if err := d.Validate(); err != nil {
		t.Fatalf("bounds are inclusive: %v", err)
	}
}

func TestMidiMapValidationAndRoundTrip(t *testing.T) {
	channel := 15
	d := fixture()
	d.UI = &UIState{MidiMap: []MidiMapping{
		{CC: 74, Channel: &channel, Node: "osc", Param: "freq", Min: 110, Max: 1760},
		{CC: 0, Node: "missing_node", Param: "cutoff", Min: 1, Max: -1}, // dangling and inverted are allowed
	}}
	b, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(b), `"channel"`) != 1 {
		t.Fatalf("omitted channel (any) must stay omitted: %s", b)
	}
	parsed, err := Parse(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if m := parsed.UI.MidiMap; len(m) != 2 || *m[0].Channel != 15 || m[1].Channel != nil || m[1].Max != -1 {
		t.Fatalf("round trip: %+v", m)
	}
	// Absent map stays absent.
	d.UI = &UIState{}
	b, _ = json.Marshal(d)
	if strings.Contains(string(b), "midi_map") {
		t.Fatalf("empty midi_map must be omitted: %s", b)
	}
	negative, sixteen := -1, 16
	for name, m := range map[string]MidiMapping{
		"cc high":     {CC: 128, Node: "osc", Param: "freq"},
		"cc low":      {CC: -1, Node: "osc", Param: "freq"},
		"channel":     {CC: 1, Channel: &sixteen, Node: "osc", Param: "freq"},
		"channel low": {CC: 1, Channel: &negative, Node: "osc", Param: "freq"},
		"node":        {CC: 1, Node: "", Param: "freq"},
		"param":       {CC: 1, Node: "osc", Param: "a.b"},
		"min":         {CC: 1, Node: "osc", Param: "freq", Min: math.NaN()},
		"max":         {CC: 1, Node: "osc", Param: "freq", Max: 2e9},
	} {
		d := fixture()
		d.UI = &UIState{MidiMap: []MidiMapping{m}}
		if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "_ui.midi_map[0]") {
			t.Fatalf("%s accepted: %v", name, err)
		}
	}
	d = fixture()
	d.UI = &UIState{MidiMap: make([]MidiMapping, MaxMidiMappings+1)}
	for i := range d.UI.MidiMap {
		d.UI.MidiMap[i] = MidiMapping{CC: 1, Node: "osc", Param: "freq"}
	}
	if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "exceeds 128") {
		t.Fatalf("129 mappings accepted: %v", err)
	}
	d.UI.MidiMap = d.UI.MidiMap[:MaxMidiMappings]
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	// Unknown mapping fields are rejected like every other score field.
	if _, err := Parse(strings.NewReader(strings.Replace(string(b), `"_ui":{}`, `"_ui":{"midi_map":[{"cc":1,"node":"o","param":"p","min":0,"max":1,"curve":2}]}`, 1))); err == nil {
		t.Fatal("unknown midi_map field accepted")
	}
}
