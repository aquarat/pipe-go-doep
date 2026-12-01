package score

import (
	"fmt"
	"math"
)

// compiler schedules order-entry passes of one track. CompileTrack runs it
// over the whole order; live cue mode (engine) runs it one pass at a time via
// CompilePass, so both produce identical events for the same entries.
type compiler struct {
	d              *Document
	t              *Track
	samplesPerBeat float64
	groove         *warp
	// song: stop at the document's musical end and reject crowded onsets.
	// Otherwise (live clips) the track is unbounded and crowded onsets are dropped.
	song      bool
	endBeat   float64
	endSample int64
	minStart  int64
	previous  *Event
	result    []Event
}

func (d *Document) newCompiler(t *Track, song bool) *compiler {
	spb := 60 / d.BPM * float64(d.SampleRate)
	c := &compiler{d: d, t: t, samplesPerBeat: spb, groove: newWarp(t.Groove), song: song, endBeat: math.Inf(1), endSample: math.MaxInt64, minStart: math.MinInt64}
	if song {
		c.endBeat, c.endSample = d.Beats, d.BeatSample(d.Beats)
	}
	return c
}

func (c *compiler) toSample(beat float64) int64 {
	return int64(math.Round(c.groove.at(beat) * c.samplesPerBeat))
}

func (c *compiler) last() *Event {
	if len(c.result) > 0 {
		return &c.result[len(c.result)-1]
	}
	return c.previous
}

// entry schedules one pass of an order entry from beat (with the compensated
// summation term carried from the previous entry). entryIndex keys chance
// rolls; pass is the pattern's pass number for every. It returns the end beat
// and carried term; done reports that the song's musical end was reached.
func (c *compiler) entry(entryIndex int, entry OrderEntry, pass int, beat, compensation float64) (float64, float64, bool, error) {
	spb := c.samplesPerBeat
	for stepIndex, step := range c.t.Patterns[entry.Pattern] {
		// The song ends where the grooved onset reaches the musical end: a
		// groove can pull a step whose straight start is past the end inside
		// it. The warp is monotonic, so every later step is outside too.
		if c.groove.at(beat) >= c.endBeat {
			return beat, compensation, true, nil
		}
		startBeat := beat
		// Compensated summation prevents repeated fractional beats from
		// accumulating avoidable floating-point error across long orders.
		y := step.Beats - compensation
		next := beat + y
		compensation = (next - beat) - y
		beat = next
		if step.Note == "." {
			continue
		}
		fx := step.FX
		if fx == nil {
			fx = &StepFX{}
		}
		if every := count(fx.Every, 1); ((pass%every)+every)%every != count(fx.EveryOffset, 0) {
			continue
		}
		if fx.Chance != nil && chanceRoll(c.d.Seed, c.t.ID, entryIndex, stepIndex) >= *fx.Chance {
			continue
		}
		gate, velocity := 0.85, 1.0
		if step.Gate != nil {
			gate = *step.Gate
		}
		if step.Velocity != nil {
			velocity = *step.Velocity
		}
		endBeat := math.Min(startBeat+step.Beats*gate, beat)
		if gate == 1 {
			// Share the exact compensated boundary with the next onset.
			endBeat = beat
		}
		if gate == 0 {
			continue
		}
		onBeat := startBeat + value(fx.Delay, 0)
		if fx.Cut != nil {
			endBeat = math.Min(endBeat, onBeat+*fx.Cut)
		}
		if endBeat <= onBeat {
			continue
		}
		note, _ := noteNumber(step.Note, c.t.Transpose+entry.Transpose) // Validated.
		frequency := 440 * math.Exp2(float64(note-69)/12)
		origin := max(c.toSample(onBeat), c.minStart)
		pitch := c.d.pitchFX(fx, origin, spb)
		if pitch != nil && pitch.SlideSamples > 0 {
			if previous := c.last(); previous == nil {
				pitch.SlideFrom = 0 // No previous note: no glide.
			} else {
				pitch.SlideFrom = previous.PitchAt(max(origin-1, previous.Start))
			}
		}
		hits := fx.hits()
		for hit := 0; hit < hits; hit++ {
			hitStart, hitEnd := onBeat+(endBeat-onBeat)*float64(hit)/float64(hits), endBeat
			if hit+1 < hits {
				hitEnd = onBeat + (endBeat-onBeat)*float64(hit+1)/float64(hits)
			}
			start, end := max(c.toSample(hitStart), c.minStart), min(c.toSample(hitEnd), c.endSample)
			if previous := c.last(); !c.song && previous != nil && start-previous.Start < 2 {
				// Live clips cannot fail mid-performance (a cue may land right
				// after an onset): nudge the onset to keep two samples apart.
				start = previous.Start + 2
			}
			if end <= start {
				continue
			}
			if previous := c.last(); previous != nil && start-previous.Start < 2 {
				return 0, 0, false, fmt.Errorf("track %q note onsets at samples %d and %d (pattern %q step %d) must be at least 2 samples apart for distinct triggers; lengthen steps, reduce retrigger or delay, add a rest, or increase sample_rate", c.t.ID, previous.Start, start, entry.Pattern, stepIndex)
			}
			c.result = append(c.result, Event{Start: start, End: end, Frequency: frequency, Velocity: velocity, FX: pitch})
		}
	}
	return beat, compensation, false, nil
}

// CompileTrack schedules the explicitly ordered patterns. Each boundary is
// rounded from its absolute beat position, never from a rounded step length;
// a track groove warps those beat positions first. Emitted onsets (including
// retrigger hits) must be at least two samples apart so one-sample trigger
// pulses have a low sample between them for rising-edge ADSR/reset inputs.
func (d *Document) CompileTrack(id string) ([]Event, error) {
	if err := d.Validate(); err != nil {
		return nil, err
	}
	track := d.track(id)
	if track == nil {
		return nil, fmt.Errorf("unknown track %q", id)
	}
	c := d.newCompiler(track, true)
	c.result = make([]Event, 0)
	passes := make(map[string]int, len(track.Patterns))
	beat, compensation := 0.0, 0.0
	for entryIndex, entry := range track.Order {
		pass := passes[entry.Pattern]
		passes[entry.Pattern]++
		var done bool
		var err error
		if beat, compensation, done, err = c.entry(entryIndex, entry, pass, beat, compensation); err != nil {
			return nil, err
		} else if done {
			break
		}
	}
	return c.result, nil
}

func (d *Document) track(id string) *Track {
	for i := range d.Tracks {
		if d.Tracks[i].ID == id {
			return &d.Tracks[i]
		}
	}
	return nil
}

// Pass describes one pass of a pattern for live cue mode (see CompilePass).
type Pass struct {
	Entry OrderEntry
	// EntryIndex keys chance rolls; Count is the pattern's pass number for
	// every/every_offset (negative values wrap).
	EntryIndex, Count int
	// StartBeat and Compensation give the pass's absolute start on the global
	// beat clock; Compensation carries compensated summation across entries.
	StartBeat, Compensation float64
	// MinStart clamps onsets to a cue's firing sample; Previous is the
	// track's last started event (for slides and onset spacing), or nil.
	MinStart int64
	Previous *Event
}

// CompilePass schedules one unbounded pass for live cue mode. Onsets that
// would crowd the previous one are moved later (dropped if nothing is left)
// instead of failing. The document
// must already be valid (the engine validates its private snapshot once);
// it returns the events and the pass's end beat and carried compensation.
func (d *Document) CompilePass(id string, p Pass) ([]Event, float64, float64) {
	track := d.track(id)
	if track == nil {
		return nil, p.StartBeat, 0
	}
	c := d.newCompiler(track, false)
	c.minStart, c.previous = p.MinStart, p.Previous
	end, compensation, _, _ := c.entry(p.EntryIndex, p.Entry, p.Count, p.StartBeat, p.Compensation)
	return c.result, end, compensation
}

// PassEnd returns the end beat and carried compensation of one pass of a
// pattern from beat, using the same arithmetic as compilation, without
// building events.
func (t *Track) PassEnd(pattern string, beat, compensation float64) (float64, float64) {
	for _, step := range t.Patterns[pattern] {
		y := step.Beats - compensation
		next := beat + y
		compensation = (next - beat) - y
		beat = next
	}
	return beat, compensation
}

// TrackBeatSample converts a beat on the global clock to a sample through the
// track's groove (nil track: no groove), rounded exactly as compiled events
// are (see BeatSample).
func (d *Document) TrackBeatSample(t *Track, beat float64) int64 {
	var g *Groove
	if t != nil {
		g = t.Groove
	}
	return d.BeatSample(newWarp(g).at(beat))
}

// TrackSampleBeat is the inverse of TrackBeatSample without rounding: the
// straight beat whose grooved position is at sample.
func (d *Document) TrackSampleBeat(t *Track, sample int64) float64 {
	var g *Groove
	if t != nil {
		g = t.Groove
	}
	return newWarp(g).inverse(float64(sample) * d.BPM / 60 / float64(d.SampleRate))
}

// NoteInRange reports whether a written pitch with a transpose is within MIDI 0..127.
func NoteInRange(note string, transpose int) bool {
	_, err := noteNumber(note, transpose)
	return err == nil
}
