package score

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
)

// OrderEntry is one entry of a track's order: a pattern played with an extra
// transpose (an M8-style chain transpose). JSON accepts a plain pattern name or
// {"pattern": name, "transpose": n}; it is written as a plain name when the
// transpose is zero, so untransposed scores keep their original shape.
type OrderEntry struct {
	Pattern   string `json:"pattern"`
	Transpose int    `json:"transpose,omitempty"`
}

// Order builds untransposed order entries, a convenience for Go callers.
func Order(patterns ...string) []OrderEntry {
	out := make([]OrderEntry, len(patterns))
	for i, p := range patterns {
		out[i].Pattern = p
	}
	return out
}

func (e OrderEntry) MarshalJSON() ([]byte, error) {
	if e.Transpose == 0 {
		return json.Marshal(e.Pattern)
	}
	type plain OrderEntry
	return json.Marshal(plain(e))
}

func (e *OrderEntry) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) > 0 && b[0] == '"' {
		*e = OrderEntry{}
		return json.Unmarshal(b, &e.Pattern)
	}
	if len(b) == 0 || b[0] != '{' {
		return fmt.Errorf("order entry must be a pattern name or {\"pattern\", \"transpose\"}")
	}
	type plain OrderEntry
	var p plain
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		return fmt.Errorf("order entry: %w", err)
	}
	*e = OrderEntry(p)
	return nil
}

// StepFX holds optional per-step effects. Pointers distinguish omission from
// explicit zero so defaults apply only when a key is absent.
type StepFX struct {
	Arp          []int    `json:"arp,omitempty"`
	ArpSpeed     *float64 `json:"arp_speed,omitempty"`
	Slide        *float64 `json:"slide,omitempty"`
	VibratoDepth *float64 `json:"vibrato_depth,omitempty"`
	VibratoRate  *float64 `json:"vibrato_rate,omitempty"`
	Retrigger    *int     `json:"retrigger,omitempty"`
	Delay        *float64 `json:"delay,omitempty"`
	Cut          *float64 `json:"cut,omitempty"`
	Chance       *float64 `json:"chance,omitempty"`
	Every        *int     `json:"every,omitempty"`
	EveryOffset  *int     `json:"every_offset,omitempty"`
}

// Effect defaults and bounds.
const (
	DefaultArpSpeed    = 0.0625
	DefaultVibratoRate = 6.0
	MaxArpEntries      = 8
	MaxArpOffset       = 48
	MaxRetrigger       = 64
	MaxEvery           = 64
	MaxChainTranspose  = 48
	MaxGrooveWeights   = 16
)

func value(p *float64, fallback float64) float64 {
	if p == nil {
		return fallback
	}
	return *p
}

func count(p *int, fallback int) int {
	if p == nil {
		return fallback
	}
	return *p
}

// hits is the number of events a sounding step can produce.
func (f *StepFX) hits() int {
	if f == nil {
		return 1
	}
	return count(f.Retrigger, 1)
}

func (f *StepFX) validate(stepBeats float64) error {
	if f.Arp != nil && (len(f.Arp) < 1 || len(f.Arp) > MaxArpEntries) {
		return fmt.Errorf("fx.arp must have 1..%d semitone offsets", MaxArpEntries)
	}
	for _, o := range f.Arp {
		if o < -MaxArpOffset || o > MaxArpOffset {
			return fmt.Errorf("fx.arp offsets must be integers in -%d..%d", MaxArpOffset, MaxArpOffset)
		}
	}
	check := func(p *float64, name string, low, high float64) error {
		if p != nil && !bounded(*p, low, high) {
			return fmt.Errorf("fx.%s must be finite and in %g..%g", name, low, high)
		}
		return nil
	}
	for _, c := range []struct {
		p         *float64
		name      string
		low, high float64
	}{{f.ArpSpeed, "arp_speed", 0.001, 4}, {f.Slide, "slide", 0, 5000}, {f.VibratoDepth, "vibrato_depth", 0, 12}, {f.VibratoRate, "vibrato_rate", 0, 50}, {f.Chance, "chance", 0, 1}} {
		if err := check(c.p, c.name, c.low, c.high); err != nil {
			return err
		}
	}
	if f.Delay != nil && (!bounded(*f.Delay, 0, 5000) || *f.Delay >= stepBeats) {
		return fmt.Errorf("fx.delay must be finite, at least 0 and less than the step's beats (%g)", stepBeats)
	}
	if f.Cut != nil && (!bounded(*f.Cut, 0, 5000) || *f.Cut == 0) {
		return fmt.Errorf("fx.cut must be finite and in (0,5000] beats")
	}
	if r := count(f.Retrigger, 1); r < 1 || r > MaxRetrigger {
		return fmt.Errorf("fx.retrigger must be an integer in 1..%d", MaxRetrigger)
	}
	every := count(f.Every, 1)
	if every < 1 || every > MaxEvery {
		return fmt.Errorf("fx.every must be an integer in 1..%d", MaxEvery)
	}
	if o := count(f.EveryOffset, 0); o < 0 || o >= every {
		return fmt.Errorf("fx.every_offset must be an integer in 0..every-1 (every is %d)", every)
	}
	return nil
}

// Groove is a per-track time warp. Each cycle of len(Weights)*Grid beats is
// split into slots; slot i lasts Weights[i]/mean(Weights)*Grid beats.
type Groove struct {
	Grid    float64   `json:"grid"`
	Weights []float64 `json:"weights"`
}

func (g *Groove) validate() error {
	if !bounded(g.Grid, 0.001, 64) {
		return fmt.Errorf("groove.grid must be finite and in 0.001..64 beats")
	}
	if len(g.Weights) < 1 || len(g.Weights) > MaxGrooveWeights {
		return fmt.Errorf("groove.weights must have 1..%d entries", MaxGrooveWeights)
	}
	for _, w := range g.Weights {
		if !bounded(w, 0.01, 100) {
			return fmt.Errorf("groove.weights must each be finite and in 0.01..100")
		}
	}
	return nil
}

// warp maps a straight beat to its grooved beat. Nil (no groove) is identity.
type warp struct {
	grid, cycle float64
	// starts[i] is slot i's warped start within a cycle; starts[n] == cycle.
	starts, scales []float64
}

func newWarp(g *Groove) *warp {
	if g == nil {
		return nil
	}
	n := len(g.Weights)
	mean := 0.0
	for _, w := range g.Weights {
		mean += w
	}
	mean /= float64(n)
	w := &warp{grid: g.Grid, cycle: g.Grid * float64(n), starts: make([]float64, n+1), scales: make([]float64, n)}
	for i, weight := range g.Weights {
		w.scales[i] = weight / mean
		w.starts[i+1] = w.starts[i] + w.scales[i]*g.Grid
	}
	w.starts[n] = w.cycle // Exact, so cycle boundaries map to themselves.
	return w
}

func (w *warp) at(beat float64) float64 {
	if w == nil {
		return beat
	}
	cycles := math.Floor(beat / w.cycle)
	offset := beat - cycles*w.cycle
	slot := int(offset / w.grid)
	if slot >= len(w.scales) {
		slot = len(w.scales) - 1
	} else if slot < 0 {
		slot = 0
	}
	return cycles*w.cycle + w.starts[slot] + (offset-float64(slot)*w.grid)*w.scales[slot]
}

// inverse maps a grooved beat back to its straight beat (the warp is
// strictly increasing, so this is exact up to rounding).
func (w *warp) inverse(beat float64) float64 {
	if w == nil {
		return beat
	}
	cycles := math.Floor(beat / w.cycle)
	offset := beat - cycles*w.cycle
	slot := 0
	for slot+1 < len(w.scales) && w.starts[slot+1] <= offset {
		slot++
	}
	return cycles*w.cycle + float64(slot)*w.grid + (offset-w.starts[slot])/w.scales[slot]
}

// PitchFX is the compiled pitch modulation of one sounding step. Times are in
// samples relative to Origin, the step's (delayed) onset, shared by all its
// retrigger hits so arpeggio and vibrato phase run on across hits.
type PitchFX struct {
	Origin int64
	// Arp holds frequency ratios cycled every ArpSamples samples.
	Arp        []float64
	ArpSamples float64
	// SlideFrom (Hz, 0 = no slide) glides exponentially to the note over SlideSamples.
	SlideFrom    float64
	SlideSamples float64
	// VibratoDepth is a peak in semitones; VibratoRate is radians per sample.
	VibratoDepth float64
	VibratoRate  float64
}

// PitchAt returns the event's frequency at an absolute sample. It is a pure
// function of the sample so render, live playback and seek agree exactly.
func (e *Event) PitchAt(sample int64) float64 {
	fx := e.FX
	if fx == nil {
		return e.Frequency
	}
	t := float64(max(sample-fx.Origin, 0))
	f := e.Frequency
	if fx.SlideFrom > 0 && t < fx.SlideSamples {
		f = fx.SlideFrom * math.Exp2(math.Log2(e.Frequency/fx.SlideFrom)*t/fx.SlideSamples)
	}
	if len(fx.Arp) > 0 {
		f *= fx.Arp[int64(t/fx.ArpSamples)%int64(len(fx.Arp))]
	}
	if fx.VibratoDepth > 0 {
		f *= math.Exp2(fx.VibratoDepth * math.Sin(fx.VibratoRate*t) / 12)
	}
	return f
}

// chanceRoll is a deterministic uniform value in [0,1) for one step of one
// order entry: FNV-1a over the track id, mixed with the seed and indices and
// finalised with SplitMix64. A step plays when chanceRoll < chance.
func chanceRoll(seed uint64, track string, entry, step int) float64 {
	h := uint64(14695981039346656037)
	for i := 0; i < len(track); i++ {
		h ^= uint64(track[i])
		h *= 1099511628211
	}
	x := seed ^ h ^ uint64(entry+1)*0x9e3779b97f4a7c15 ^ uint64(step+1)*0xc2b2ae3d27d4eb4f
	x ^= x >> 30
	x *= 0xbf58476d1ce4e5b9
	x ^= x >> 27
	x *= 0x94d049bb133111eb
	x ^= x >> 31
	return float64(x>>11) / (1 << 53)
}
