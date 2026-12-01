package engine

import (
	"github.com/aquarat/pipe-go-doep/internal/dsp"
	"github.com/aquarat/pipe-go-doep/internal/score"
)

// nodeOptions is the construction context for DSP node i: the document tempo
// (for tempo-synced table/lfo params) and table rows. Node-index-derived seeds
// make identical patches reproducible while keeping separate random sources
// (noise, random LFOs) decorrelated.
func nodeOptions(d *score.Document, i int, n score.Node) dsp.Options {
	o := dsp.Options{SampleRate: d.SampleRate, Seed: d.Seed + uint64(i+1)*0x9e3779b97f4a7c15, BPM: d.BPM}
	if n.Rows != nil {
		o.Rows = make([]dsp.Row, len(n.Rows))
		for j, r := range n.Rows {
			o.Rows[j] = dsp.Row{Transpose: r.Transpose, Level: 1}
			if r.Level != nil {
				o.Rows[j].Level = *r.Level
			}
		}
	}
	return o
}
