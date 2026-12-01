//go:build js && wasm

package main

import (
	"bytes"
	"encoding/binary"
	"math"
	"reflect"
	"strings"
	"syscall/js"
	"testing"
)

const bridgeScore = `{"version":1,"title":"bridge","sample_rate":8000,"bpm":120,"beats":2,"seed":1,"nodes":[{"id":"osc","type":"sine","params":{"freq":440}}],"output":{"left":"osc.out","right":"osc.out","gain":0.2}}`

func callStream(t *testing.T, action, source string, status int) map[string]any {
	t.Helper()
	result := stream(js.Undefined(), []js.Value{js.ValueOf(action), js.ValueOf(source)}).(map[string]any)
	if result["status"] != status {
		t.Fatalf("%s: %+v", action, result)
	}
	return result
}

func floatBytes(t *testing.T, body any) []byte {
	t.Helper()
	value := body.(js.Value)
	if !value.InstanceOf(js.Global().Get("Float32Array")) {
		t.Fatal("body is not Float32Array")
	}
	view := js.Global().Get("Uint8Array").New(value.Get("buffer"))
	out := make([]byte, view.Length())
	js.CopyBytesToGo(out, view)
	return out
}

func TestStreamBridgeLifecycleAndOfflineIndependence(t *testing.T) {
	live = nil
	defer func() { live = nil }()
	opened := callStream(t, "open", bridgeScore, 200)
	if opened["sampleRate"] != 8000 || opened["position"] != int64(0) || opened["frames"] != int64(8000) {
		t.Fatalf("open metadata: %+v", opened)
	}
	first := callStream(t, "read", `{"frames":257}`, 200)
	if first["position"] != int64(0) || first["frames"] != 257 || first["done"] != false {
		t.Fatalf("read metadata: %+v", first)
	}
	pcm := floatBytes(t, first["body"])
	if len(pcm) != 257*8 {
		t.Fatal("body is not interleaved stereo")
	}
	for i := 0; i < 257; i++ {
		if !bytes.Equal(pcm[i*8:i*8+4], pcm[i*8+4:i*8+8]) {
			t.Fatal("stereo route differs")
		}
		value := math.Float32frombits(binary.LittleEndian.Uint32(pcm[i*8:]))
		if value < -1 || value > 1 || math.IsNaN(float64(value)) {
			t.Fatal("invalid PCM")
		}
	}
	callStream(t, "read", `{"frames":13}`, 200)
	if !bytes.Equal(pcm, floatBytes(t, first["body"])) {
		t.Fatal("previous buffer was overwritten")
	}
	callStream(t, "seek", `{"frame":0}`, 200)
	again := callStream(t, "read", `{"frames":257}`, 200)
	if !bytes.Equal(pcm, floatBytes(t, again["body"])) {
		t.Fatal("seek did not reproduce exact PCM")
	}
	position := live.Position()
	offline := request(js.Undefined(), []js.Value{js.ValueOf("render"), js.ValueOf(bridgeScore)}).(map[string]any)
	if offline["status"] != 200 || live.Position() != position {
		t.Fatal("offline render changed live stream")
	}
	updated := callStream(t, "update", bridgeScore, 200)
	if updated["position"] != position {
		t.Fatal("update reset position")
	}
	callStream(t, "seek", `{"frame":7999}`, 200)
	last := callStream(t, "read", `{"frames":8192}`, 200)
	if last["position"] != int64(7999) || last["frames"] != 1 || last["done"] != true {
		t.Fatalf("tail metadata: %+v", last)
	}
	end := callStream(t, "read", `{"frames":1}`, 200)
	if end["frames"] != 0 || len(floatBytes(t, end["body"])) != 0 {
		t.Fatal("EOF not empty")
	}
	callStream(t, "close", `{}`, 200)
	if live != nil {
		t.Fatal("close retained engine")
	}
	callStream(t, "read", `{"frames":1}`, 409)
	callStream(t, "update", bridgeScore, 409)
}

func TestStreamBridgeRejectsMalformedRequestsAtomically(t *testing.T) {
	live = nil
	defer func() { live = nil }()
	callStream(t, "open", bridgeScore, 200)
	callStream(t, "read", `{"frames":123}`, 200)
	original, position := live, live.Position()
	for _, tc := range []struct{ action, source string }{
		{"open", `null`}, {"update", `{}`}, {"read", `{"frames":8193}`}, {"read", `{"frames":0}`},
		{"read", `{"frames":1.5}`}, {"read", `{"frames":null}`}, {"read", `{"frames":1} {}`},
		{"seek", `{"frame":-1}`}, {"seek", `{"frame":8001}`}, {"seek", `{}`}, {"seek", `{"frame":0,"oops":1}`}, {"nope", `{}`},
	} {
		callStream(t, tc.action, tc.source, 400)
		if live != original || live.Position() != position {
			t.Fatalf("%s mutated active stream", tc.action)
		}
	}
}

const probeScore = `{"version":1,"title":"probe","sample_rate":8000,"bpm":120,"beats":2,"seed":1,"nodes":[{"id":"osc","type":"sine","params":{"freq":440}},{"id":"amp","type":"vca","params":{"gain":3}}],"connections":[{"from":"osc.out","to":"amp.in"}],"output":{"left":"amp.out","right":"osc.out","gain":0.5}}`

func floats(t *testing.T, value any) []float32 {
	t.Helper()
	raw := floatBytes(t, value)
	out := make([]float32, len(raw)/4)
	for i := range out {
		out[i] = math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4:]))
	}
	return out
}

func stringsOf(value any) []string {
	out := []string{}
	for _, v := range value.([]any) {
		out = append(out, v.(string))
	}
	return out
}

func TestStreamBridgeProbes(t *testing.T) {
	live, probes = nil, nil
	defer func() { live, probes = nil, nil }()
	opened := callStream(t, "open", probeScore, 200)
	if len(stringsOf(opened["unresolved"])) != 0 {
		t.Fatalf("open without probes: %+v", opened)
	}
	plain := callStream(t, "read", `{"frames":64}`, 200)
	if _, ok := plain["probe"]; ok {
		t.Fatal("read without probes returned probe data")
	}
	plainPCM := floats(t, plain["body"])

	set := callStream(t, "probe", `{"probes":[{"channel":"y1","node":"osc","port":"out","direction":"output"},{"channel":"x","bus":"left"},{"channel":"y3","node":"lead","port":"out","direction":"output"},{"channel":"y2","node":"amp","port":"gain","direction":"input"}]}`, 200)
	if got := stringsOf(set["channels"]); !reflect.DeepEqual(got, []string{"y1", "x", "y3", "y2"}) {
		t.Fatalf("channels %v", got)
	}
	if got := stringsOf(set["unresolved"]); !reflect.DeepEqual(got, []string{"y3"}) {
		t.Fatalf("unresolved %v", got)
	}
	callStream(t, "seek", `{"frame":0}`, 200)
	read := callStream(t, "read", `{"frames":64}`, 200)
	if !reflect.DeepEqual(stringsOf(read["channels"]), []string{"y1", "x", "y3", "y2"}) || !reflect.DeepEqual(stringsOf(read["unresolved"]), []string{"y3"}) {
		t.Fatalf("read metadata %+v", read)
	}
	pcm, probe := floats(t, read["body"]), floats(t, read["probe"])
	if !reflect.DeepEqual(pcm, plainPCM) {
		t.Fatal("probes changed PCM")
	}
	if len(probe) != 64*4 {
		t.Fatalf("probe length %d", len(probe))
	}
	clipped := false
	for i := 0; i < 64; i++ {
		sine := float32(math.Sin(2 * math.Pi * math.Mod(float64(i)*440/8000, 1)))
		row := probe[i*4 : i*4+4]
		if math.Abs(float64(row[0]-sine)) > 1e-6 || math.Abs(float64(row[1]-1.5*sine)) > 1e-6 || !math.IsNaN(float64(row[2])) || row[3] != 3 {
			t.Fatalf("frame %d probe %v", i, row)
		}
		if math.Abs(float64(row[1])) > 1 {
			clipped = true
			if pcm[2*i] != float32(math.Copysign(1, float64(row[1]))) {
				t.Fatal("bus probe is not the pre-clamp value of the clamped PCM")
			}
		}
	}
	if !clipped {
		t.Fatal("fixture never exceeded the clamp")
	}
	first := floatBytes(t, read["probe"])
	callStream(t, "read", `{"frames":5}`, 200)
	if !bytes.Equal(first, floatBytes(t, read["probe"])) {
		t.Fatal("probe buffer aliased Go memory")
	}

	// Invalid probe payloads change nothing.
	for _, source := range []string{
		`{}`, `{"probes":null}`, `[]`, `{"probes":[{"channel":"y9","bus":"left"}]}`,
		`{"probes":[{"channel":"y1","bus":"left"},{"channel":"y1","bus":"right"}]}`,
		`{"probes":[{"channel":"x","bus":"left"},{"channel":"y1","bus":"left"},{"channel":"y2","bus":"left"},{"channel":"y3","bus":"left"},{"channel":"y4","bus":"left"},{"channel":"y4","bus":"right"}]}`,
		`{"probes":[{"channel":"y1","bus":"left","node":"osc"}]}`, `{"probes":[{"channel":"y1","node":"osc","port":"out"}]}`,
		`{"probes":[{"channel":"y1","bus":"left","colour":"red"}]}`, `{"probes":[null]}`, `{"probes":[]} {}`,
	} {
		callStream(t, "probe", source, 400)
		if len(probes) != 4 || len(live.Probes()) != 4 {
			t.Fatalf("invalid payload %s changed probes", source)
		}
	}

	// Structural update re-resolves (lead appears); parameter update keeps probes.
	structural := strings.Replace(probeScore, `{"id":"amp"`, `{"id":"lead","type":"constant","params":{"value":0.5}},{"id":"amp"`, 1)
	if got := stringsOf(callStream(t, "update", structural, 200)["unresolved"]); len(got) != 0 {
		t.Fatalf("structural update unresolved %v", got)
	}
	row := floats(t, callStream(t, "read", `{"frames":1}`, 200)["probe"])
	if row[2] != .5 {
		t.Fatalf("re-resolved probe read %v", row)
	}
	if got := stringsOf(callStream(t, "update", strings.Replace(structural, `"gain":3`, `"gain":2`, 1), 200)["unresolved"]); len(got) != 0 {
		t.Fatalf("parameter update unresolved %v", got)
	}
	if got := floats(t, callStream(t, "read", `{"frames":1}`, 200)["probe"]); len(got) != 4 || got[2] != .5 {
		t.Fatalf("parameter update probe %v", got)
	}
	if got := stringsOf(callStream(t, "update", probeScore, 200)["unresolved"]); !reflect.DeepEqual(got, []string{"y3"}) {
		t.Fatalf("removing lead: unresolved %v", got)
	}

	// Probes survive close/open and EOF reads return empty probe data.
	callStream(t, "close", `{}`, 200)
	if got := stringsOf(callStream(t, "probe", `{"probes":[{"channel":"x","bus":"right"},{"channel":"y4","node":"osc","port":"out","direction":"output"}]}`, 200)["unresolved"]); !reflect.DeepEqual(got, []string{"y4"}) {
		t.Fatalf("closed probe unresolved %v", got)
	}
	if got := stringsOf(callStream(t, "open", probeScore, 200)["unresolved"]); len(got) != 0 {
		t.Fatalf("reopen unresolved %v", got)
	}
	callStream(t, "seek", `{"frame":8000}`, 200)
	end := callStream(t, "read", `{"frames":1}`, 200)
	if end["frames"] != 0 || len(floats(t, end["probe"])) != 0 || !reflect.DeepEqual(stringsOf(end["channels"]), []string{"x", "y4"}) {
		t.Fatalf("EOF probe %+v", end)
	}
	callStream(t, "probe", `{"probes":[]}`, 200)
	callStream(t, "seek", `{"frame":0}`, 200)
	if _, ok := callStream(t, "read", `{"frames":4}`, 200)["probe"]; ok || len(live.Probes()) != 0 {
		t.Fatal("empty probe list did not clear")
	}
}

const voiceScore = `{"version":1,"title":"voice","sample_rate":8000,"bpm":120,"beats":2,"seed":1,"tracks":[{"id":"lead","patterns":{"a":[{"note":".","beats":2}]},"order":["a"]}],"nodes":[{"id":"seq","type":"sequence","track":"lead"},{"id":"osc","type":"sine"},{"id":"amp","type":"vca"}],"connections":[{"from":"seq.freq","to":"osc.freq"},{"from":"osc.out","to":"amp.in"},{"from":"seq.gate","to":"amp.gain"}],"output":{"left":"amp.out","right":"amp.out","gain":0.5}}`

func TestStreamBridgeLiveVoicesAndFreeReads(t *testing.T) {
	live = nil
	defer func() { live = nil }()
	callStream(t, "open", voiceScore, 200)
	callStream(t, "seek", `{"frame":4000}`, 200)
	silent := floats(t, callStream(t, "read", `{"frames":256,"free":true}`, 200)["body"])
	for _, v := range silent {
		if v != 0 {
			t.Fatal("free read without a voice is not silent")
		}
	}
	result := callStream(t, "read", `{"frames":512,"free":true,"voices":{"lead":{"mute":true,"active":true,"note":69,"velocity":1,"retrigger":true}}}`, 200)
	if result["position"] != int64(4000) || result["done"] != false || result["frames"] != 512 {
		t.Fatalf("free read result: %+v", result)
	}
	peak := float32(0)
	for _, v := range floats(t, result["body"]) {
		peak = max(peak, v)
	}
	if peak < .4 {
		t.Fatalf("live voice peak %g", peak)
	}
	if live.Position() != 4000 {
		t.Fatalf("free read moved the score to %d", live.Position())
	}
	// Voices persist across reads that omit them, and invalid voices change nothing.
	for _, bad := range []string{
		`{"frames":1,"voices":{"lead":{"note":200}}}`,
		`{"frames":1,"voices":{"lead":{"velocity":2}}}`,
		`{"frames":1,"voices":{"lead":{"pitch":1}}}`,
		`{"frames":1,"voices":[]}`,
		`{"frames":0,"voices":{}}`,
	} {
		callStream(t, "read", bad, 400)
	}
	if v := live.Voices()["lead"]; !v.Active || v.Note != 69 || v.Retrigger {
		t.Fatalf("voices after rejected reads: %+v", v)
	}
	if body := floats(t, callStream(t, "read", `{"frames":64}`, 200)["body"]); body[63] == 0 {
		t.Fatal("held voice stopped when a read omitted voices")
	}
	callStream(t, "read", `{"frames":64,"voices":{}}`, 200)
	if len(live.Voices()) != 0 {
		t.Fatal("empty voices did not clear")
	}
}

const cueScore = `{"version":1,"title":"cues","sample_rate":8000,"bpm":120,"beats":2,"seed":1,"tracks":[{"id":"lead","patterns":{"a":[{"note":"A4","beats":1}],"b":[{"note":"C5","beats":0.5},{"note":".","beats":0.5}]},"order":["a","a"]}],"nodes":[{"id":"seq","type":"sequence","track":"lead"},{"id":"osc","type":"sine"},{"id":"amp","type":"vca"}],"connections":[{"from":"seq.freq","to":"osc.freq"},{"from":"osc.out","to":"amp.in"},{"from":"seq.gate","to":"amp.gain"}],"output":{"left":"amp.out","right":"amp.out","gain":0.5}}`

func clipOf(t *testing.T, result map[string]any) map[string]any {
	t.Helper()
	clips, ok := result["clips"].([]any)
	if !ok || len(clips) != 1 {
		t.Fatalf("clips: %+v", result["clips"])
	}
	return clips[0].(map[string]any)
}

func TestStreamBridgeLiveCueMode(t *testing.T) {
	live = nil
	defer func() { live = nil }()
	callStream(t, "open", cueScore, 200)
	if result := callStream(t, "read", `{"frames":1000}`, 200); result["performing"] != false || result["clips"] != nil {
		t.Fatalf("song read: %+v", result)
	}
	// Cues need live mode; rejected reads change nothing.
	callStream(t, "read", `{"frames":10,"cues":[{"track":"lead","pattern":"b"}]}`, 409)
	for _, bad := range []string{
		`{"frames":10,"perform":true,"cues":[{"track":"lead","pattern":"z"}]}`,
		`{"frames":10,"perform":true,"cues":[{"track":"lead","pattern":"b","quantize":"3"}]}`,
		`{"frames":10,"perform":true,"cues":[{"track":"lead","pattern":"b","typo":1}]}`,
		`{"frames":10,"perform":true,"cues":{}}`,
		`{"frames":10,"perform":"yes"}`,
		`{"frames":10,"perform":true,"voices":{"lead":{"note":500}}}`,
	} {
		callStream(t, "read", bad, 400)
	}
	if live.Performing() || live.Position() != 1000 {
		t.Fatal("rejected read changed the stream")
	}
	result := callStream(t, "read", `{"frames":1000,"perform":true,"cues":[{"track":"lead","pattern":"b"}]}`, 200)
	clip := clipOf(t, result)
	pending := clip["pending"].(map[string]any)
	if result["performing"] != true || clip["mode"] != "order" || clip["pattern"] != "a" || clip["end"] != int64(4000) || pending["frame"] != int64(4000) || pending["pattern"] != "b" || pending["quantize"] != "pattern" {
		t.Fatalf("queued: %+v %+v", clip, pending)
	}
	// The state flips at the pattern boundary: frames 2000..3999, then 4000.
	if clip := clipOf(t, callStream(t, "read", `{"frames":2000}`, 200)); clip["pending"] == nil {
		t.Fatal("cue fired early")
	}
	clip = clipOf(t, callStream(t, "read", `{"frames":1}`, 200))
	if clip["mode"] != "pattern" || clip["pattern"] != "b" || clip["start"] != int64(4000) || clip["end"] != int64(8000) || clip["pending"] != nil {
		t.Fatalf("after boundary: %+v", clip)
	}
	// Live mode plays past the song (16000 frames) and never reports done.
	for i := 0; i < 3; i++ {
		if result := callStream(t, "read", `{"frames":8192}`, 200); result["done"] != false || result["frames"] != 8192 {
			t.Fatalf("live read past the end: %+v", result)
		}
	}
	callStream(t, "read", `{"frames":1,"cues":[{"track":"lead","stop":true,"quantize":"now"}]}`, 200)
	if clipOf(t, callStream(t, "read", `{"frames":1}`, 200))["mode"] != "stopped" {
		t.Fatal("stop now")
	}
	// Leaving live mode past the song's end finishes it.
	if result := callStream(t, "read", `{"frames":10,"perform":false}`, 200); result["done"] != true || result["frames"] != 0 || result["clips"] != nil {
		t.Fatalf("leaving: %+v", result)
	}
}

const twoTrackBridgeScore = `{"version":1,"sample_rate":8000,"bpm":120,"beats":4,"tail_seconds":0.25,
"tracks":[{"id":"lead","patterns":{"p":[{"note":"C4","beats":0.5},{"note":".","beats":0.5}]},"order":["p","p","p","p"]},
{"id":"bass","patterns":{"p":[{"note":".","beats":1},{"note":"C2","beats":1}]},"order":["p","p"]}],
"nodes":[{"id":"sl","type":"sequence","track":"lead"},{"id":"sb","type":"sequence","track":"bass"},
{"id":"mix","type":"mixer","params":{"gain_a":0.3,"gain_b":0.2}}],
"connections":[{"from":"sl.gate","to":"mix.a"},{"from":"sb.gate","to":"mix.b"}],
"output":{"left":"mix.out","right":"mix.out","gain":1}}`

func renderBridge(t *testing.T, args ...string) map[string]any {
	t.Helper()
	values := make([]js.Value, len(args))
	for i, arg := range args {
		values[i] = js.ValueOf(arg)
	}
	return request(js.Undefined(), values).(map[string]any)
}

func wavBytes(t *testing.T, result map[string]any) []byte {
	t.Helper()
	if result["status"] != 200 {
		t.Fatalf("render failed: %+v", result)
	}
	body := result["body"].(js.Value)
	out := make([]byte, body.Length())
	js.CopyBytesToGo(out, body)
	return out
}

func TestRenderBridgeOptions(t *testing.T) {
	plain := wavBytes(t, renderBridge(t, "render", twoTrackBridgeScore))
	if !bytes.Equal(plain, wavBytes(t, renderBridge(t, "render", twoTrackBridgeScore, `{}`))) {
		t.Fatal("empty options changed the render")
	}
	ranged := wavBytes(t, renderBridge(t, "render", twoTrackBridgeScore, `{"start_beat":1,"end_beat":3,"repeats":2,"mute":["bass"]}`))
	if len(ranged) != 44+(2*8000+2000)*4 {
		t.Fatalf("ranged length %d", len(ranged))
	}
	again := wavBytes(t, renderBridge(t, "render", twoTrackBridgeScore, `{"start_beat":1,"end_beat":3,"repeats":2,"mute":["bass"]}`))
	if !bytes.Equal(ranged, again) {
		t.Fatal("render options are not deterministic")
	}
	for _, c := range []struct{ options, want string }{
		{`{"mute":["nobody"]}`, "unknown track"},
		{`{"start_beat":3,"end_beat":2}`, "render range"},
		{`{"repeats":-2}`, "repeats"},
		{`{"repeats":200}`, "seconds of rendered audio"},
		{`{"loop":true}`, "render options"},
		{`[]`, "render options"},
	} {
		result := renderBridge(t, "render", twoTrackBridgeScore, c.options)
		if result["status"] != 400 || !strings.Contains(result["error"].(string), c.want) {
			t.Fatalf("%s: %+v", c.options, result)
		}
	}
	if result := request(js.Undefined(), []js.Value{js.ValueOf("render"), js.ValueOf(twoTrackBridgeScore), js.ValueOf(1)}).(map[string]any); result["status"] != 400 {
		t.Fatalf("non-string options accepted: %+v", result)
	}
}
