package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// TestHeadroom reports how many times faster than real time each bundled
// example renders through the live Stream in 2048-frame blocks (the browser's
// playback block). It is a measurement, not a pass/fail check, so it runs only
// with PGD_HEADROOM=1; scripts/headroom.mjs runs it natively and as WASM under
// node (the browser's engine). PGD_HEADROOM_MIN fails the run below that ×.
func TestHeadroom(t *testing.T) {
	if os.Getenv("PGD_HEADROOM") == "" {
		t.Skip("set PGD_HEADROOM=1 (see scripts/headroom.mjs)")
	}
	files, err := filepath.Glob(filepath.Join("..", "..", "examples", "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no examples: %v", err)
	}
	sort.Strings(files)
	var minimum float64
	if v := os.Getenv("PGD_HEADROOM_MIN"); v != "" {
		if _, err := fmt.Sscan(v, &minimum); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range files {
		f, err := os.Open(file)
		if err != nil {
			t.Fatal(err)
		}
		d, err := score.Parse(f)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		// Best of three: the measurement is of the engine, not of a busy host.
		best := time.Duration(1 << 62)
		var frames int64
		for run := 0; run < 3; run++ {
			s, err := NewStream(d)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			for {
				block, err := s.Read(context.Background(), 2048)
				if err != nil {
					t.Fatal(err)
				}
				if len(block) == 0 {
					break
				}
			}
			best = min(best, time.Since(start))
			frames = s.Frames()
		}
		seconds := float64(frames) / float64(d.SampleRate)
		factor := seconds / best.Seconds()
		t.Logf("headroom %-22s %3d nodes %6.2fs audio  %6.3fs render  %6.1f× real time", filepath.Base(file), len(d.Nodes), seconds, best.Seconds(), factor)
		if minimum > 0 && factor < minimum {
			t.Errorf("%s renders at %.1f× real time, below the %.1f× budget", filepath.Base(file), factor, minimum)
		}
	}
}
