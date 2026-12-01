package engine

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"time"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// Stats measures the pre-clamp stereo output. ClippedSamples counts individual
// channel samples, not frames. No normalisation changes a score's intended mix.
type Stats struct {
	Frames         int64   `json:"frames"`
	SampleRate     int     `json:"sample_rate"`
	Seconds        float64 `json:"seconds"`
	Peak           float64 `json:"peak"`
	RMS            float64 `json:"rms"`
	ClippedSamples int64   `json:"clipped_samples"`
	RenderSeconds  float64 `json:"render_seconds"`
}

// RenderOptions shapes an offline render. The zero value renders the whole
// score once, exactly as before options existed.
type RenderOptions struct {
	// Mute lists track ids whose sequences stay silent (their score gates
	// never open). Untracked sources such as free-running drones still sound.
	Mute []string `json:"mute,omitempty"`
	// StartBeat and EndBeat select a range; EndBeat 0 means the score end. A
	// range is warmed up silently from beat 0, so delays, envelopes and
	// oscillator phases are what they would be at StartBeat in the full song.
	StartBeat float64 `json:"start_beat,omitempty"`
	EndBeat   float64 `json:"end_beat,omitempty"`
	// Repeats plays the range this many times (0 means 1). Only the sequences
	// jump back (cursors, held pitch and pitch effects, as in a live loop):
	// module state carries on, so a delay tail from one pass rings into the next.
	// On every pass after the first, a note already sounding at the range start
	// (one that begins earlier, e.g. pulled forward by a groove) is retriggered
	// there, so each repeat starts with a fresh note-on. The tail (tail_seconds, all score notes
	// released) follows the last pass once.
	Repeats int `json:"repeats,omitempty"`
}

// MaxRepeats bounds RenderOptions.Repeats.
const MaxRepeats = 256

// renderPlan is RenderOptions resolved against a document, in frames.
type renderPlan struct {
	start, length, tail int64
	repeats             int
	// release holds every sequence for the tail: the range ends before the
	// score does, so notes playing at the range end are released (gate low)
	// while their pitch effects run on, and no later note starts.
	release bool
}

func (o RenderOptions) plan(d *score.Document) (renderPlan, error) {
	if !finite(o.StartBeat) || !finite(o.EndBeat) {
		return renderPlan{}, fmt.Errorf("render range must be finite")
	}
	end := o.EndBeat
	if end == 0 {
		end = d.Beats
	}
	if o.StartBeat < 0 || end > d.Beats || o.StartBeat >= end {
		return renderPlan{}, fmt.Errorf("render range must satisfy 0 <= start beat < end beat <= %g", d.Beats)
	}
	repeats := o.Repeats
	if repeats == 0 {
		repeats = 1
	}
	if repeats < 1 || repeats > MaxRepeats {
		return renderPlan{}, fmt.Errorf("repeats must be in 1..%d", MaxRepeats)
	}
	tracks := make(map[string]bool, len(d.Tracks))
	for _, t := range d.Tracks {
		tracks[t.ID] = true
	}
	for _, id := range o.Mute {
		if !tracks[id] {
			return renderPlan{}, fmt.Errorf("cannot mute unknown track %q", id)
		}
	}
	// Range bounds round exactly as score events do (score.BeatSample), so a
	// range starting on a note's beat starts on its onset. The total uses the
	// same expression as Stream, so a whole-score render keeps its historical
	// length to the frame (the tail absorbs any rounding difference).
	rate := float64(d.SampleRate)
	frame := d.BeatSample
	total := int64(math.Round((d.Beats*60/d.BPM + d.TailSeconds) * rate))
	scoreEnd := frame(d.Beats)
	p := renderPlan{start: frame(o.StartBeat), repeats: repeats, tail: total - scoreEnd, release: end < d.Beats}
	if end == d.Beats {
		p.length = scoreEnd - p.start
	} else {
		p.length = frame(end) - p.start
	}
	if p.tail < 0 {
		p.tail = 0
	}
	if p.length < 1 {
		return renderPlan{}, fmt.Errorf("render range is shorter than one sample frame")
	}
	if p.length*int64(repeats)+p.tail > math.MaxInt32/4 {
		return renderPlan{}, fmt.Errorf("render is too long for a WAV file")
	}
	return p, nil
}

// Frames reports how many output frames Render will produce with these
// options, without rendering.
func (o RenderOptions) Frames(d *score.Document) (int64, error) {
	if err := d.Validate(); err != nil {
		return 0, err
	}
	p, err := o.plan(d)
	return p.length*int64(p.repeats) + p.tail, err
}

// StemOptions returns o with every track except track muted, for a per-track
// stem. Tracks already in o.Mute stay muted, so a muted track's stem is silent.
func StemOptions(d *score.Document, o RenderOptions, track string) RenderOptions {
	muted := map[string]bool{}
	for _, id := range o.Mute {
		muted[id] = true
	}
	out := o
	out.Mute = nil
	for _, t := range d.Tracks {
		if t.ID != track || muted[t.ID] {
			out.Mute = append(out.Mute, t.ID)
		}
	}
	return out
}

// sequences lists the patch's sequence modules.
func (p *Patch) sequences() []*sequence {
	var out []*sequence
	for _, u := range p.units {
		if seq, ok := u.module.(*sequence); ok {
			out = append(out, seq)
		}
	}
	return out
}

// rewind puts a sequence back in the state it has at sample in an unbroken
// render, as a live transport loop's seek would: the cursors, and the held
// pitch and velocity, including pitch effects (slide, arp, vibrato) evaluated
// at the frame before. Slide sources are fixed when the score is compiled, so
// a rewound note glides from the same pitch as in the full song. Only the
// sequence is restored; downstream modules keep their state. mute must be set
// for the whole render, as RenderWithOptions does.
func (s *sequence) rewind(sample int64) {
	s.sample, s.index, s.started = sample, 0, 0
	for s.index < len(s.events) && s.events[s.index].End <= sample {
		s.index++
	}
	for s.started < len(s.events) && s.events[s.started].Start < sample {
		s.started++
	}
	if s.mute || s.started == 0 {
		// No score note has sounded yet: the compiled defaults.
		s.frequency, s.velocity, s.scorePitch = 440, 0, false
		return
	}
	e := &s.events[s.started-1]
	s.frequency, s.velocity, s.scorePitch = e.PitchAt(sample-1), e.Velocity, true
}

// Render streams the whole score as PCM16 stereo WAV to w.
func Render(ctx context.Context, d *score.Document, w io.Writer) (Stats, error) {
	return RenderWithOptions(ctx, d, w, RenderOptions{})
}

// RenderWithOptions streams PCM16 stereo WAV to w. The caller must discard
// partial output on error. Cancellation is checked at least once every 1024
// frames, including during a range's silent warm-up. Equal options give
// identical bytes.
func RenderWithOptions(ctx context.Context, d *score.Document, w io.Writer, o RenderOptions) (Stats, error) {
	start := time.Now()
	p, err := Compile(d)
	if err != nil {
		return Stats{}, err
	}
	plan, err := o.plan(d)
	if err != nil {
		return Stats{}, err
	}
	muted := make(map[string]bool, len(o.Mute))
	for _, id := range o.Mute {
		muted[id] = true
	}
	seqs, autos := p.sequences(), p.automations()
	for _, seq := range seqs {
		seq.mute = muted[seq.track]
	}
	for i := int64(0); i < plan.start; i++ {
		if i%1024 == 0 {
			if err := ctx.Err(); err != nil {
				return Stats{}, err
			}
		}
		p.tick()
	}
	frames := plan.length*int64(plan.repeats) + plan.tail
	stats := Stats{Frames: frames, SampleRate: d.SampleRate, Seconds: float64(frames) / float64(d.SampleRate)}
	if err = writeHeader(w, d.SampleRate, frames); err != nil {
		return stats, err
	}
	buffer := make([]byte, 1024*4)
	var sumSquares float64
	// Segments: each pass of the range, then the tail. Blocks never straddle a
	// segment boundary, so rewinds land on exact frames.
	segment, segmentEnd := 0, plan.length
	for offset := int64(0); offset < frames; {
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		for offset == segmentEnd {
			segment++
			if segment < plan.repeats {
				for _, seq := range seqs {
					seq.rewind(plan.start)
					seq.restart = true
				}
				for _, a := range autos {
					a.seek(plan.start)
				}
				segmentEnd += plan.length
			} else {
				if plan.release {
					for _, seq := range seqs {
						seq.hold = true
					}
					for _, a := range autos {
						// Hold the last rendered sample's value, not the
						// end sample's: a point on the end beat belongs to
						// the next section.
						a.seek(a.sample - 1)
						a.hold = true
					}
				}
				segmentEnd = frames
			}
		}
		count := int64(1024)
		if segmentEnd-offset < count {
			count = segmentEnd - offset
		}
		for j := int64(0); j < count; j++ {
			left, right := p.tick()
			for ch, x := range [2]float64{left, right} {
				if !finite(x) {
					return stats, fmt.Errorf("non-finite output at frame %d channel %d", offset+j, ch)
				}
				stats.Peak = math.Max(stats.Peak, math.Abs(x))
				sumSquares += x * x
				if x > 1 || x < -1 {
					stats.ClippedSamples++
				}
				x = math.Max(-1, math.Min(1, x))
				value := int16(math.Round(x * 32767))
				binary.LittleEndian.PutUint16(buffer[j*4+int64(ch*2):], uint16(value))
			}
		}
		if err := writeAll(w, buffer[:count*4]); err != nil {
			return stats, err
		}
		offset += count
	}
	stats.RMS = math.Sqrt(sumSquares / float64(frames*2))
	stats.RenderSeconds = time.Since(start).Seconds()
	return stats, nil
}

func writeAll(w io.Writer, b []byte) error {
	for len(b) > 0 {
		n, err := w.Write(b)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		b = b[n:]
	}
	return nil
}

func writeHeader(w io.Writer, sampleRate int, frames int64) error {
	if frames <= 0 || frames*4 > math.MaxUint32-36 {
		return fmt.Errorf("WAV frame count out of range")
	}
	h := make([]byte, 44)
	copy(h, "RIFF")
	binary.LittleEndian.PutUint32(h[4:], uint32(frames*4+36))
	copy(h[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(h[16:], 16)
	binary.LittleEndian.PutUint16(h[20:], 1)
	binary.LittleEndian.PutUint16(h[22:], 2)
	binary.LittleEndian.PutUint32(h[24:], uint32(sampleRate))
	binary.LittleEndian.PutUint32(h[28:], uint32(sampleRate*4))
	binary.LittleEndian.PutUint16(h[32:], 4)
	binary.LittleEndian.PutUint16(h[34:], 16)
	copy(h[36:], "data")
	binary.LittleEndian.PutUint32(h[40:], uint32(frames*4))
	return writeAll(w, h)
}
