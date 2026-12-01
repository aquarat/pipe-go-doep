package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const minimalScore = `{"version":1,"sample_rate":8000,"bpm":120,"beats":0.1,"nodes":[{"id":"tone","type":"sine"}],"output":{"left":"tone.out","right":"tone.out","gain":0.1}}`

type failedOutput struct{}

func (failedOutput) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestStatusWriteErrors(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "score.json")
	if err := os.WriteFile(path, []byte(minimalScore), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"validate", path}, {"render", "-o", filepath.Join(dir, "out.wav"), path}} {
		if err := run(context.Background(), args, failedOutput{}, io.Discard); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("%v: %v", args, err)
		}
	}
}

func TestFailedRenderPreservesExistingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "score.json")
	output := filepath.Join(dir, "out.wav")
	if err := os.WriteFile(path, []byte(strings.Replace(minimalScore, `"type":"sine"`, `"type":"not_a_module"`, 1)), 0600); err != nil {
		t.Fatal(err)
	}
	original := []byte("existing good audio")
	if err := os.WriteFile(output, original, 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(context.Background(), []string{"render", "-o", output, path}, io.Discard, io.Discard); err == nil {
		t.Fatal("invalid patch rendered")
	}
	got, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, original) {
		t.Fatal("failed render changed existing output")
	}
	leftovers, err := filepath.Glob(filepath.Join(dir, ".render-*"))
	if err != nil || len(leftovers) != 0 {
		t.Fatalf("temporary render left behind: %v %v", leftovers, err)
	}
}

const twoTrackScore = `{"version":1,"sample_rate":8000,"bpm":120,"beats":4,"tail_seconds":0.25,
"tracks":[{"id":"lead","patterns":{"p":[{"note":"C4","beats":0.5},{"note":".","beats":0.5}]},"order":["p","p","p","p"]},
{"id":"bass","patterns":{"p":[{"note":".","beats":1},{"note":"C2","beats":1}]},"order":["p","p"]}],
"nodes":[{"id":"sl","type":"sequence","track":"lead"},{"id":"sb","type":"sequence","track":"bass"},
{"id":"mix","type":"mixer","params":{"gain_a":0.3,"gain_b":0.2}}],
"connections":[{"from":"sl.gate","to":"mix.a"},{"from":"sb.gate","to":"mix.b"}],
"output":{"left":"mix.out","right":"mix.out","gain":1}}`

func TestRenderOptionsAndStems(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "score.json")
	if err := os.WriteFile(path, []byte(twoTrackScore), 0600); err != nil {
		t.Fatal(err)
	}
	mix, stems := filepath.Join(dir, "mix.wav"), filepath.Join(dir, "stems")
	var out bytes.Buffer
	args := []string{"render", "-o", mix, "-from", "1", "-to", "3", "-repeats", "2", "-stems", stems, path}
	if err := run(context.Background(), args, &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	// 2 beats at 120 BPM = 8000 frames, twice, plus a 2000-frame tail.
	frames := int64(2*8000 + 2000)
	for _, name := range []string{mix, filepath.Join(stems, "lead.wav"), filepath.Join(stems, "bass.wav")} {
		info, err := os.Stat(name)
		if err != nil || info.Size() != 44+frames*4 {
			t.Fatalf("%s: %v %v", name, info, err)
		}
	}
	if !strings.Contains(out.String(), "Stem lead") || !strings.Contains(out.String(), "Stem bass") {
		t.Fatal(out.String())
	}
	// A muted track has no stem, and the mix is that of the other track.
	out.Reset()
	other := filepath.Join(dir, "muted")
	if err := run(context.Background(), []string{"render", "-o", filepath.Join(other, "mix.wav"), "-mute", "bass", "-stems", other, path}, &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(other, "bass.wav")); !os.IsNotExist(err) {
		t.Fatal("muted track got a stem")
	}
	lead, _ := os.ReadFile(filepath.Join(other, "lead.wav"))
	muted, _ := os.ReadFile(filepath.Join(other, "mix.wav"))
	if len(lead) == 0 || !bytes.Equal(lead, muted) {
		t.Fatal("mix with bass muted should equal the lead stem")
	}
	// Bad options fail before any file is written.
	bad := filepath.Join(dir, "bad.wav")
	for _, flags := range [][]string{{"-mute", "nobody"}, {"-from", "3", "-to", "2"}, {"-repeats", "0"}} {
		args := append(append([]string{"render", "-o", bad}, flags...), path)
		if err := run(context.Background(), args, io.Discard, io.Discard); err == nil {
			t.Fatalf("%v accepted", flags)
		}
		if _, err := os.Stat(bad); !os.IsNotExist(err) {
			t.Fatal("bad options wrote output")
		}
	}
}
