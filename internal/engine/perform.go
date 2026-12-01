package engine

import (
	"fmt"
	"math"
	"sort"

	"github.com/aquarat/pipe-go-doep/internal/score"
)

// Live cue mode ("performance mode", after the M8's live mode): each track
// plays a clip instead of the song order, and cues switch clips at quantised
// points of the global beat clock. See docs/live-mode.md.

// Clip modes reported by Clips.
const (
	ClipStopped = "stopped"
	ClipPattern = "pattern" // one pattern looping
	ClipOrder   = "order"   // the track's order from an entry to its end
)

// Cue quantise values: the end of the current pattern pass (default), now,
// or the next boundary of 1, 2, 4, 8 or 16 beats on the global clock.
const (
	QuantizePattern = "pattern"
	QuantizeNow     = "now"
)

var gridQuantize = map[string]float64{"1": 1, "2": 2, "4": 4, "8": 8, "16": 16}

// MinLoopFrames is the shortest pattern that can loop as a clip.
const MinLoopFrames = 64

// MaxCues bounds one Cue call.
const MaxCues = 64

// idleQuantize is used for a pattern-quantised cue on a stopped track, which
// has no pattern to wait for: the next four-beat bar.
const idleQuantize = "4"

// maxPassesPerSample bounds pass changes per sample so absurdly short
// patterns cannot stall the engine; they then play slower than written.
const maxPassesPerSample = 16

// Cue queues the next clip of one track. Exactly one of Pattern (loop it,
// with Transpose), Entry (play the order from that entry) or Stop is set.
// A newer cue for a track replaces its pending one.
type Cue struct {
	Track     string `json:"track"`
	Pattern   string `json:"pattern,omitempty"`
	Transpose int    `json:"transpose,omitempty"`
	Entry     *int   `json:"entry,omitempty"`
	Stop      bool   `json:"stop,omitempty"`
	Quantize  string `json:"quantize,omitempty"`
}

// PendingCue is a queued cue as reported by Clips; Frame is when it fires.
type PendingCue struct {
	Mode      string `json:"mode"`
	Pattern   string `json:"pattern,omitempty"`
	Transpose int    `json:"transpose,omitempty"`
	Entry     int    `json:"entry"`
	Quantize  string `json:"quantize"`
	Frame     int64  `json:"frame"`
}

// ClipState reports one track in live cue mode. Start and End are the
// current pattern pass in frames, so Position-Start over End-Start is the
// position in the pattern. Entry is the order entry (order clips) and Loop
// the pass number since the clip started.
type ClipState struct {
	Track     string      `json:"track"`
	Mode      string      `json:"mode"`
	Pattern   string      `json:"pattern,omitempty"`
	Transpose int         `json:"transpose"`
	Entry     int         `json:"entry"`
	Loop      int         `json:"loop"`
	Start     int64       `json:"start"`
	End       int64       `json:"end"`
	Pending   *PendingCue `json:"pending,omitempty"`
}

type clip struct {
	mode      string
	pattern   string
	transpose int
	entry     int     // order clips: first entry
	start     float64 // global beat the clip started on
}

type pendingCue struct {
	clip     clip
	quantize string
	fire     int64   // sample; -1 means at the end of the current pass
	fireBeat float64 // the clip's start beat for grid and now cues
}

// performer is one sequence node's clip state. Plain values only, so a
// struct copy is an exact clone.
type performer struct {
	doc   *score.Document
	track *score.Track
	clip  clip
	// The current pass: order entry index (order) or loop number (pattern).
	pass                                    int
	passBeat, passEndBeat, passCompensation float64
	passStart, passEnd                      int64
	pending                                 pendingCue
	hasPending                              bool
}

func (p *performer) sample(beat float64) int64 { return p.doc.TrackBeatSample(p.track, beat) }

// previousBefore is the last event that started before sample: the
// reference for slides and onset spacing of a pass that begins there.
func (s *sequence) previousBefore(sample int64) *score.Event {
	for i := s.started - 1; i >= 0; i-- {
		if s.events[i].Start < sample {
			return &s.events[i]
		}
	}
	if s.carry != nil && s.carry.Start < sample {
		return s.carry
	}
	return nil
}

// swap replaces the playing events, carrying the last started note.
func (s *sequence) swap(events []score.Event) {
	s.carry = s.lastStarted()
	s.events, s.index, s.started = events, 0, 0
}

// install starts c, fast-forwarded to the pass containing sample. Onsets are
// clamped to minStart (a cue's firing sample).
func (s *sequence) install(c clip, sample, minStart int64) {
	p := s.perf
	p.clip = c
	order := p.track.Order
	switch c.mode {
	case ClipPattern:
		length, _ := p.track.PassEnd(c.pattern, 0, 0)
		spb := 60 / p.doc.BPM * float64(p.doc.SampleRate)
		k := int(math.Max(0, math.Floor((float64(sample)/spb-c.start)/length)))
		for k > 0 && p.sample(c.start+float64(k)*length) > sample {
			k--
		}
		for p.sample(c.start+float64(k+1)*length) <= sample {
			k++
		}
		s.loadPattern(k, minStart)
		return
	case ClipOrder:
		beat, compensation, e := c.start, 0.0, c.entry
		for ; e < len(order); e++ {
			end, next := p.track.PassEnd(order[e].Pattern, beat, compensation)
			if p.sample(end) > sample {
				break
			}
			beat, compensation = end, next
		}
		if e < len(order) {
			s.loadOrder(e, beat, compensation, minStart)
			return
		}
	}
	p.clip = clip{mode: ClipStopped}
	p.pass, p.passStart, p.passEnd = 0, sample, sample
	s.swap(nil)
}

func (s *sequence) loadPattern(k int, minStart int64) {
	p := s.perf
	length, _ := p.track.PassEnd(p.clip.pattern, 0, 0)
	beat := p.clip.start + float64(k)*length
	start := p.sample(beat)
	events, _, _ := p.doc.CompilePass(s.track, score.Pass{Entry: score.OrderEntry{Pattern: p.clip.pattern, Transpose: p.clip.transpose}, EntryIndex: k, Count: k, StartBeat: beat, MinStart: minStart, Previous: s.previousBefore(start)})
	p.pass, p.passBeat, p.passEndBeat, p.passCompensation = k, beat, p.clip.start+float64(k+1)*length, 0
	p.passStart, p.passEnd = start, p.sample(p.passEndBeat)
	s.swap(events)
}

func (s *sequence) loadOrder(e int, beat, compensation float64, minStart int64) {
	p := s.perf
	entry := p.track.Order[e]
	count := 0 // every counts passes over the whole order, as in the song.
	for _, earlier := range p.track.Order[:e] {
		if earlier.Pattern == entry.Pattern {
			count++
		}
	}
	start := p.sample(beat)
	events, end, next := p.doc.CompilePass(s.track, score.Pass{Entry: entry, EntryIndex: e, Count: count, StartBeat: beat, Compensation: compensation, MinStart: minStart, Previous: s.previousBefore(start)})
	p.pass, p.passBeat, p.passEndBeat, p.passCompensation = e, beat, end, next
	p.passStart, p.passEnd = start, p.sample(end)
	s.swap(events)
}

// perform fires due cues and moves to the next pass. It runs once per
// sample before the event cursors advance.
func (s *sequence) perform() {
	p := s.perf
	if p.hasPending && p.pending.fire >= 0 && s.sample >= p.pending.fire {
		p.hasPending = false
		c := p.pending.clip
		c.start = p.pending.fireBeat
		s.install(c, s.sample, s.sample)
	}
	for n := 0; n < maxPassesPerSample && p.clip.mode != ClipStopped && s.sample >= p.passEnd; n++ {
		switch {
		case p.hasPending && p.pending.fire < 0:
			p.hasPending = false
			c := p.pending.clip
			c.start = p.passEndBeat
			s.install(c, s.sample, p.passEnd)
		case p.clip.mode == ClipPattern:
			s.loadPattern(p.pass+1, p.passEnd)
		case p.pass+1 < len(p.track.Order):
			s.loadOrder(p.pass+1, p.passEndBeat, p.passCompensation, p.passEnd)
		default:
			s.install(clip{mode: ClipStopped}, s.sample, s.sample)
		}
	}
}

// sequences returns the patch's sequence nodes in node order.
func (s *Stream) sequences() []*sequence {
	var out []*sequence
	for i := range s.patch.units {
		if seq, ok := s.patch.units[i].module.(*sequence); ok {
			out = append(out, seq)
		}
	}
	return out
}

// Performing reports whether live cue mode is on.
func (s *Stream) Performing() bool { return s.performing }

// SetPerformance enters or leaves live cue mode. Entering keeps every track
// playing its song order from the current position (seamlessly); cues then
// switch clips. Leaving drops all clips and cues and returns every track to
// the song at the current position. Live cue mode is non-canonical: no
// checkpoints are taken, and Read is not limited to the song's frames.
func (s *Stream) SetPerformance(on bool) {
	if on == s.performing {
		return
	}
	s.performing = on
	for _, seq := range s.sequences() {
		if on {
			track := s.document.Tracks[s.trackIndex(seq.track)]
			seq.perf = &performer{doc: s.document, track: &track}
			seq.install(clip{mode: ClipOrder}, seq.sample, math.MinInt64)
			continue
		}
		seq.perf, seq.carry = nil, nil
		seq.events = seq.song
		seq.index = sort.Search(len(seq.song), func(i int) bool { return seq.song[i].End > seq.sample })
		seq.started = sort.Search(len(seq.song), func(i int) bool { return seq.song[i].Start > seq.sample })
	}
	s.canonical = false
}

func (s *Stream) trackIndex(id string) int {
	for i := range s.document.Tracks {
		if s.document.Tracks[i].ID == id {
			return i
		}
	}
	return -1
}

// ValidateCue checks one cue against a document.
func ValidateCue(d *score.Document, c Cue) error {
	i := -1
	for j := range d.Tracks {
		if d.Tracks[j].ID == c.Track {
			i = j
		}
	}
	if i < 0 {
		return fmt.Errorf("cue: unknown track %q", c.Track)
	}
	t := &d.Tracks[i]
	actions := 0
	if c.Pattern != "" {
		actions++
		pattern, ok := t.Patterns[c.Pattern]
		if !ok {
			return fmt.Errorf("cue: track %q has no pattern %q", c.Track, c.Pattern)
		}
		// A looping pattern compiles once per pass; bound that work per
		// second so a tiny pattern cannot outrun real time.
		if length, _ := t.PassEnd(c.Pattern, 0, 0); length*60/d.BPM*float64(d.SampleRate) < MinLoopFrames {
			return fmt.Errorf("cue: pattern %q is too short to loop in live mode (%.3g frames; at least %d)", c.Pattern, length*60/d.BPM*float64(d.SampleRate), MinLoopFrames)
		}
		if c.Transpose < -score.MaxChainTranspose || c.Transpose > score.MaxChainTranspose {
			return fmt.Errorf("cue: transpose must be in -%d..%d", score.MaxChainTranspose, score.MaxChainTranspose)
		}
		for _, step := range pattern {
			if step.Note != "." && !score.NoteInRange(step.Note, t.Transpose+c.Transpose) {
				return fmt.Errorf("cue: transpose %d puts pattern %q outside MIDI 0..127", c.Transpose, c.Pattern)
			}
		}
	} else if c.Transpose != 0 {
		return fmt.Errorf("cue: transpose applies to pattern cues only")
	}
	if c.Entry != nil {
		actions++
		if *c.Entry < 0 || *c.Entry >= len(t.Order) {
			return fmt.Errorf("cue: track %q entry must be in 0..%d", c.Track, len(t.Order)-1)
		}
	}
	if c.Stop {
		actions++
	}
	if actions != 1 {
		return fmt.Errorf("cue for track %q needs exactly one of pattern, entry or stop", c.Track)
	}
	if _, grid := gridQuantize[c.Quantize]; !grid && c.Quantize != "" && c.Quantize != QuantizePattern && c.Quantize != QuantizeNow {
		return fmt.Errorf("cue quantize must be pattern, now, 1, 2, 4, 8 or 16")
	}
	return nil
}

// ValidateCues checks cues against the stream's score without queueing them.
func (s *Stream) ValidateCues(cues []Cue) error {
	if len(cues) > MaxCues {
		return fmt.Errorf("at most %d cues at once", MaxCues)
	}
	for _, c := range cues {
		if err := ValidateCue(s.document, c); err != nil {
			return err
		}
	}
	return nil
}

// Cue validates all cues, then queues each on its track's sequence nodes.
// Fire points are computed from the current position, so cues sent before a
// read at the same position always fire at the same sample.
func (s *Stream) Cue(cues []Cue) error {
	if !s.performing {
		return fmt.Errorf("cues need live mode")
	}
	if err := s.ValidateCues(cues); err != nil {
		return err
	}
	for _, c := range cues {
		for _, seq := range s.sequences() {
			if seq.track == c.Track {
				s.queue(seq, c)
			}
		}
	}
	return nil
}

func (s *Stream) queue(seq *sequence, c Cue) {
	if seq.perf == nil {
		return
	}
	next := clip{mode: ClipPattern, pattern: c.Pattern, transpose: c.Transpose}
	if c.Entry != nil {
		next = clip{mode: ClipOrder, entry: *c.Entry}
	} else if c.Stop {
		next = clip{mode: ClipStopped}
	}
	quantize := c.Quantize
	if quantize == "" {
		quantize = QuantizePattern
	}
	seq.perf.pending = s.schedule(seq, pendingCue{clip: next, quantize: quantize})
	seq.perf.hasPending = true
}

// schedule computes when a pending cue fires from the current position and
// the track's state. Beat boundaries are taken on the track's grooved clock,
// so the old clip is cut exactly where the new clip's first pass starts; a
// now cue starts the clip at the beat that is grooved onto this sample.
func (s *Stream) schedule(seq *sequence, c pendingCue) pendingCue {
	c.fire = -1
	effective := c.quantize
	if effective == QuantizePattern && seq.perf.clip.mode == ClipStopped {
		effective = idleQuantize
	}
	d, track, position := s.document, seq.perf.track, seq.sample
	if effective == QuantizeNow {
		c.fire, c.fireBeat = position, d.TrackSampleBeat(track, position)
	} else if n, grid := gridQuantize[effective]; grid {
		k := math.Ceil(d.TrackSampleBeat(track, position)/n - 1e-9)
		for k > 0 && d.TrackBeatSample(track, (k-1)*n) >= position {
			k--
		}
		for d.TrackBeatSample(track, k*n) < position {
			k++
		}
		c.fire, c.fireBeat = d.TrackBeatSample(track, k*n), k*n
	}
	return c
}

// Clips reports each track that has a sequence node, in document order.
func (s *Stream) Clips() []ClipState {
	if !s.performing {
		return nil
	}
	seen := map[string]bool{}
	out := []ClipState{}
	for _, seq := range s.sequences() {
		if seen[seq.track] || seq.perf == nil {
			continue
		}
		seen[seq.track] = true
		p := seq.perf
		state := ClipState{Track: seq.track, Mode: p.clip.mode, Start: p.passStart, End: p.passEnd}
		switch p.clip.mode {
		case ClipPattern:
			state.Pattern, state.Transpose, state.Loop, state.Entry = p.clip.pattern, p.clip.transpose, p.pass, -1
		case ClipOrder:
			entry := p.track.Order[p.pass]
			state.Pattern, state.Transpose, state.Entry, state.Loop = entry.Pattern, entry.Transpose, p.pass, p.pass-p.clip.entry
		default:
			state.Entry = -1
		}
		if p.hasPending {
			c := p.pending
			pending := &PendingCue{Mode: c.clip.mode, Pattern: c.clip.pattern, Transpose: c.clip.transpose, Entry: c.clip.entry, Quantize: c.quantize, Frame: c.fire}
			if c.fire < 0 {
				pending.Frame = p.passEnd
			}
			if c.clip.mode != ClipOrder {
				pending.Entry = -1
			}
			state.Pending = pending
		}
		out = append(out, state)
	}
	return out
}

// savedClips captures each track's clip and pending cue for re-installing
// after a structural update.
type savedClip struct {
	clip       clip
	pending    pendingCue
	hasPending bool
}

func (s *Stream) saveClips() map[string]savedClip {
	out := map[string]savedClip{}
	for _, seq := range s.sequences() {
		if p := seq.perf; p != nil {
			if _, ok := out[seq.track]; !ok {
				out[seq.track] = savedClip{p.clip, p.pending, p.hasPending}
			}
		}
	}
	return out
}

// restoreClips re-installs saved clips that are still valid in the current
// document, keeping their start beats so loops stay in phase. Clips and cues
// that no longer fit (a deleted pattern or entry) stop the track.
func (s *Stream) restoreClips(saved map[string]savedClip) {
	for _, seq := range s.sequences() {
		saved, ok := saved[seq.track]
		if !ok {
			continue
		}
		c := saved.clip
		if !s.clipFits(seq.track, c) {
			c = clip{mode: ClipStopped}
		}
		seq.install(c, seq.sample, math.MinInt64)
		// Pending cues are rescheduled on the new score from the current
		// position: tempo or sample-rate edits move beat boundaries, and a
		// track stopped by the edit waits for a bar instead of a pattern end.
		if saved.hasPending && s.clipFits(seq.track, saved.pending.clip) {
			seq.perf.pending, seq.perf.hasPending = s.schedule(seq, saved.pending), true
		}
	}
}

func (s *Stream) clipFits(track string, c clip) bool {
	cue := Cue{Track: track, Stop: true}
	switch c.mode {
	case ClipPattern:
		cue = Cue{Track: track, Pattern: c.pattern, Transpose: c.transpose}
	case ClipOrder:
		entry := c.entry
		cue = Cue{Track: track, Entry: &entry}
	}
	return ValidateCue(s.document, cue) == nil
}
