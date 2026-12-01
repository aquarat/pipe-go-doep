package dsp

import (
	"fmt"
	"math"
)

// MaxRows bounds a table's rows, as in an M8 instrument table.
const MaxRows = 16

// Row is one table step: a semitone offset and a level (0..1).
type Row struct {
	Transpose int
	Level     float64
}

// stepSeconds resolves a tempo-synced duration: beats > 0 needs a document tempo.
func stepSeconds(kind, name string, seconds, beats, bpm float64) (float64, error) {
	if beats <= 0 {
		return seconds, nil
	}
	if bpm <= 0 {
		return 0, fmt.Errorf("dsp %s: %s needs a tempo (bpm)", kind, name)
	}
	return beats * 60 / bpm, nil
}

// table steps through rows at a fixed rate after each rising trigger, emitting
// the transposed input frequency, its ratio, and the row level. Row k starts on
// sample round(k × step) after the trigger, so long runs do not drift.
type table struct {
	ports
	rows         [MaxRows]Row
	ratio        [MaxRows]float64
	length, loop int
	step         float64 // samples per row, at least 1
	row          int
	synced       bool    // step_beats > 0: the step input is ignored
	rawStep      float64 // step input as last seen
	count        int64   // samples since the trigger
	due          float64 // count at which the next row starts
	running      bool    // false until the first trigger: sit on row 0
	wasTrigger   bool
	sampleRate   float64
}

func newTable(p ports, v map[string]float64, rows []Row, sr, bpm float64) (Module, error) {
	if rows == nil {
		rows = []Row{{Level: 1}}
	}
	if len(rows) < 1 || len(rows) > MaxRows {
		return nil, fmt.Errorf("dsp table: needs 1..%d rows, got %d", MaxRows, len(rows))
	}
	t := &table{ports: p, length: int(v["length"]), loop: int(v["loop"])}
	for i, r := range rows {
		if r.Transpose < -48 || r.Transpose > 48 || math.IsNaN(r.Level) || r.Level < 0 || r.Level > 1 {
			return nil, fmt.Errorf("dsp table: row %d needs transpose -48..48 and level 0..1", i)
		}
		t.rows[i], t.ratio[i] = r, math.Exp2(float64(r.Transpose)/12)
	}
	if t.length == 0 {
		t.length = len(rows)
	}
	if t.length > len(rows) {
		return nil, fmt.Errorf("dsp table: length %d exceeds the %d rows", t.length, len(rows))
	}
	if t.loop >= t.length {
		return nil, fmt.Errorf("dsp table: loop %d must be -1 or below length %d", t.loop, t.length)
	}
	seconds, err := stepSeconds("table", "step_beats", v["step"], v["step_beats"], bpm)
	if err != nil {
		return nil, err
	}
	t.sampleRate, t.synced, t.rawStep = sr, v["step_beats"] > 0, v["step"]
	t.step = math.Max(1, seconds*sr)
	t.due = t.step
	return t, nil
}

func (t *table) Tick(in, out []float64) {
	if !t.synced && in[2] != t.rawStep {
		// The current row keeps its start; only its remaining time stretches.
		t.rawStep = in[2]
		step := math.Max(1, bound(in[2], .001, 10)*t.sampleRate)
		t.due += step - t.step
		t.step = step
		// A row already longer than the new step ends now; carrying a due far
		// below count would advance one row per sample until it caught up.
		if t.running && t.due < float64(t.count) {
			t.due = float64(t.count)
		}
	}
	trigger := bound(in[1], 0, 1) > .5
	if trigger && !t.wasTrigger {
		t.row, t.count, t.due, t.running = 0, 0, t.step, true
	}
	t.wasTrigger = trigger
	if t.running {
		// Half-up rounding of the fractional boundary keeps rows within a sample.
		if float64(t.count) >= math.Floor(t.due+.5) {
			t.due += t.step
			if t.row++; t.row >= t.length {
				t.row = t.length - 1 // loop −1 holds the last row
				if t.loop >= 0 {
					t.row = t.loop
				}
			}
		}
		t.count++
	}
	out[0] = signal(bound(in[0], 0, maxSignal) * t.ratio[t.row])
	out[1] = t.ratio[t.row]
	out[2] = t.rows[t.row].Level
}

const (
	lfoSine = iota
	lfoTriangle
	lfoSawDown
	lfoSawUp
	lfoSquare
	lfoRandom
	lfoDrunk
)

const (
	lfoFree = iota
	lfoRetrigger
	lfoOnce
)

// lfo is a low-frequency modulator. Free-running synced LFOs count samples
// from the render start, so they stay locked to the beat grid at any length.
type lfo struct {
	ports
	sampleRate  float64
	shape, mode int
	period      float64 // samples per cycle when synced, else 0 (use rate)
	phase       float64
	count       int64 // samples since start or retrigger (synced phase)
	frozen      bool  // once mode: waiting at phase 0 or finished at phase 1
	rng         uint64
	from, value float64 // random shapes: previous and current point
	wasTrigger  bool
}

func newLFO(p ports, v map[string]float64, sr, bpm float64, seed uint64) (Module, error) {
	l := &lfo{ports: p, sampleRate: sr, shape: int(v["shape"]), mode: int(v["mode"]), rng: seed}
	if beats := v["sync_beats"]; beats > 0 {
		seconds, err := stepSeconds("lfo", "sync_beats", 0, beats, bpm)
		if err != nil {
			return nil, err
		}
		l.period = math.Max(1, seconds*sr)
	}
	l.frozen = l.mode == lfoOnce
	l.cycle(0)
	return l, nil
}

// random draws a uniform value in [-1, 1) using SplitMix64 (allocation-free).
func (l *lfo) random() float64 {
	l.rng += 0x9e3779b97f4a7c15
	z := l.rng
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	z ^= z >> 31
	return float64(z>>11)/(1<<52) - 1
}

// cycle starts a new random segment from the output at phase p. Every shape
// draws, so switching shapes live never changes the random sequence's timing.
func (l *lfo) cycle(p float64) {
	r := l.random()
	switch l.shape {
	case lfoRandom:
		l.value = r
	case lfoDrunk:
		// Walk at most a quarter of the range per cycle, reflecting at ±1.
		l.from = l.wave(p)
		l.value = l.from + .25*r
		if l.value > 1 {
			l.value = 2 - l.value
		} else if l.value < -1 {
			l.value = -2 - l.value
		}
	}
}

func (l *lfo) wave(p float64) float64 {
	switch l.shape {
	case lfoTriangle:
		if p < .25 {
			return 4 * p
		} else if p < .75 {
			return 2 - 4*p
		}
		return 4*p - 4
	case lfoSawDown:
		return 1 - 2*p
	case lfoSawUp:
		return 2*p - 1
	case lfoSquare:
		if p < .5 {
			return 1
		}
		return -1
	case lfoRandom:
		return l.value
	case lfoDrunk:
		return l.from + (l.value-l.from)*p
	}
	return math.Sin(2 * math.Pi * p)
}

func (l *lfo) Tick(in, out []float64) {
	trigger := bound(in[1], 0, 1) > .5
	if trigger && !l.wasTrigger && l.mode != lfoFree {
		l.cycle(l.phase)
		l.phase, l.count, l.frozen = 0, 0, false
	}
	l.wasTrigger = trigger
	out[0] = signal(bound(in[3], -maxSignal, maxSignal) + bound(in[2], -maxSignal, maxSignal)*l.wave(l.phase))
	if l.frozen {
		return
	}
	// Each sample is evaluated before the phase advances, like the oscillators.
	// Synced phase derives from a sample count, so cycle edges never drift.
	l.count++
	if l.period > 0 {
		position := float64(l.count) / l.period
		if l.mode == lfoOnce && position >= 1 {
			l.phase, l.frozen = 1, true
			return
		}
		whole := math.Floor(position)
		if whole != math.Floor(float64(l.count-1)/l.period) {
			l.cycle(1)
		}
		l.phase = position - whole
		return
	}
	next := l.phase + bound(in[0], 0, 1000)/l.sampleRate
	if next >= 1 {
		if l.mode == lfoOnce {
			l.phase, l.frozen = 1, true
			return
		}
		l.cycle(1)
		next--
	}
	l.phase = next
}

const (
	ahdIdle = iota
	ahdAttack
	ahdHold
	ahdDecay
)

// expFloor is −60 dB: the exponential decay is rescaled to reach exactly zero.
var expFloor = math.Exp(-math.Log(1000))

// ahd is a one-shot attack-hold-decay envelope started by a rising trigger.
// Levels are computed from the segment position, not accumulated increments.
// Positions and lengths are whole samples held in float64 (exact), so a
// retime can scale a position without rounding it.
type ahd struct {
	ports
	sampleRate          float64
	attack, hold, decay float64 // samples; attack is at least one
	raw                 [3]float64
	exponential         bool
	stage               int
	pos                 float64
	from, level         float64
	wasTrigger          bool
}

// retime applies new times. Attack and decay keep the fraction already done
// (their position scales by new/old length, so the level stays continuous and
// the rest runs at the new rate); hold keeps its elapsed time and ends once
// that reaches the new hold.
func (e *ahd) retime(attack, hold, decay float64) {
	e.raw = [3]float64{attack, hold, decay}
	a := float64(max(1, frames(bound(attack, 0, maxTime), e.sampleRate)))
	d := float64(frames(bound(decay, 0, maxTime), e.sampleRate))
	switch {
	case e.stage == ahdAttack && a != e.attack:
		e.pos *= a / e.attack
	case e.stage == ahdDecay && d != e.decay && e.decay > 0:
		e.pos *= d / e.decay
	}
	e.attack, e.hold, e.decay = a, float64(frames(bound(hold, 0, maxTime), e.sampleRate)), d
}

func (e *ahd) Tick(in, out []float64) {
	if in[1] != e.raw[0] || in[2] != e.raw[1] || in[3] != e.raw[2] {
		e.retime(in[1], in[2], in[3])
	}
	trigger := bound(in[0], 0, 1) > .5
	if trigger && !e.wasTrigger {
		// Restart from the current level, avoiding a discontinuous drop to zero.
		e.stage, e.pos, e.from = ahdAttack, 0, e.level
	}
	e.wasTrigger = trigger
	if e.stage == ahdHold && e.pos >= e.hold {
		e.stage, e.pos = ahdDecay, 0
	}
	switch e.stage {
	case ahdAttack:
		e.pos++
		e.level = e.from + (1-e.from)*e.pos/e.attack
		if e.pos >= e.attack {
			e.stage, e.pos, e.level = ahdHold, 0, 1
		}
	case ahdHold:
		e.pos++
		e.level = 1
	case ahdDecay:
		e.pos++
		if e.pos >= e.decay {
			e.stage, e.level = ahdIdle, 0
			break
		}
		x := e.pos / e.decay
		e.level = 1 - x
		if e.exponential {
			e.level = (math.Exp(-math.Log(1000)*x) - expFloor) / (1 - expFloor)
		}
	}
	out[0] = bound(e.level, 0, 1)
}
