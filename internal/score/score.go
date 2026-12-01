// Package score parses, validates, and schedules synthesizer scores. Version 2
// is current; version 1 documents are migrated on Parse (see Migrate).
package score

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Limits apply to the whole document, including unused patterns and order
// entries after the audible end. This bounds work before rendering begins.
const (
	MaxJSONBytes     = 4 << 20
	MaxTracks        = 32
	MaxNodes         = 128
	MaxConnections   = 1024
	MaxPatterns      = 1024
	MaxSteps         = 65536
	MaxOrderEntries  = 16384
	MaxExpandedSteps = 262144
	MaxEvents        = 131072
	MaxParamsPerNode = 32
	MaxTreeExpanded  = 4096
	MaxTreePathBytes = 1024
)

type Document struct {
	Version     int          `json:"version"`
	ID          string       `json:"id,omitempty"`
	UI          *UIState     `json:"_ui,omitempty"`
	Title       string       `json:"title"`
	SampleRate  int          `json:"sample_rate"`
	BPM         float64      `json:"bpm"`
	Beats       float64      `json:"beats"`
	TailSeconds float64      `json:"tail_seconds"`
	Seed        uint64       `json:"seed"`
	Tracks      []Track      `json:"tracks"`
	Nodes       []Node       `json:"nodes"`
	Connections []Connection `json:"connections"`
	Output      Output       `json:"output"`
}

// UIState travels with the document but does not affect scheduling or DSP.
// TreeExpanded contains JSON Pointers; the empty string identifies the root.
// Missing paths (including when UIState is absent) are collapsed by default.
type UIState struct {
	TreeExpanded []string      `json:"tree_expanded,omitempty"`
	Scope        *ScopeState   `json:"scope,omitempty"`
	MidiMap      []MidiMapping `json:"midi_map,omitempty"`
}

// MaxMidiMappings matches the M8's 128 mappings per song.
const MaxMidiMappings = 128

// MidiMapping maps a MIDI CC (on Channel, or any channel when nil) onto a node
// parameter, scaling 0..127 to Min..Max (Min > Max inverts). Like scope
// probes, mappings may name nodes or parameters that do not exist.
type MidiMapping struct {
	CC      int     `json:"cc"`
	Channel *int    `json:"channel,omitempty"`
	Node    string  `json:"node"`
	Param   string  `json:"param"`
	Min     float64 `json:"min"`
	Max     float64 `json:"max"`
}

func (m MidiMapping) validate() error {
	if m.CC < 0 || m.CC > 127 {
		return fmt.Errorf("cc must be in 0..127")
	}
	if m.Channel != nil && (*m.Channel < 0 || *m.Channel > 15) {
		return fmt.Errorf("channel must be in 0..15 or omitted for any channel")
	}
	if !identifier.MatchString(m.Node) || !identifier.MatchString(m.Param) {
		return fmt.Errorf("node and param must be identifiers")
	}
	if !bounded(m.Min, -1e9, 1e9) || !bounded(m.Max, -1e9, 1e9) {
		return fmt.Errorf("min and max must be finite and in -1e9..1e9")
	}
	return nil
}

// ScopeChannels lists the oscilloscope inputs in display order.
var ScopeChannels = []string{"x", "y1", "y2", "y3", "y4"}

// ScopeState is the oscilloscope patch: an optional display mode ("yt" or
// "xy"; empty means absent) and probe cables keyed by scope channel. Probes
// may reference nodes or ports that do not exist; they are dangling, not
// invalid, so deleting a module never invalidates a saved project.
type ScopeState struct {
	Mode   string              `json:"mode,omitempty"`
	Inputs map[string]ProbeRef `json:"inputs,omitempty"`
}

// ProbeRef names one observed signal: either a module port
// (Node, Port, Direction "input"|"output") or a stereo output Bus
// ("left"|"right", after master gain and before clamping).
type ProbeRef struct {
	Node      string `json:"node,omitempty"`
	Port      string `json:"port,omitempty"`
	Direction string `json:"direction,omitempty"`
	Bus       string `json:"bus,omitempty"`
}

// ValidScopeChannel reports whether name is one of ScopeChannels.
func ValidScopeChannel(name string) bool {
	for _, c := range ScopeChannels {
		if c == name {
			return true
		}
	}
	return false
}

// Validate checks the reference's shape only; it does not require the node
// or port to exist.
func (r ProbeRef) Validate() error {
	if r.Bus != "" {
		if r.Node != "" || r.Port != "" || r.Direction != "" {
			return fmt.Errorf("bus probe must not also name node, port or direction")
		}
		if r.Bus != "left" && r.Bus != "right" {
			return fmt.Errorf("bus must be \"left\" or \"right\"")
		}
		return nil
	}
	if !identifier.MatchString(r.Node) || !identifier.MatchString(r.Port) {
		return fmt.Errorf("probe requires a valid node and port, or a bus")
	}
	if r.Direction != "input" && r.Direction != "output" {
		return fmt.Errorf("probe direction must be \"input\" or \"output\"")
	}
	return nil
}

func (s *ScopeState) validate() error {
	if s.Mode != "" && s.Mode != "yt" && s.Mode != "xy" {
		return fmt.Errorf("_ui.scope.mode must be \"yt\" or \"xy\"")
	}
	for channel, ref := range s.Inputs {
		if !ValidScopeChannel(channel) {
			return fmt.Errorf("_ui.scope.inputs has unknown channel %q (use x, y1..y4)", channel)
		}
		if err := ref.Validate(); err != nil {
			return fmt.Errorf("_ui.scope.inputs.%s: %w", channel, err)
		}
	}
	return nil
}

type Track struct {
	ID        string            `json:"id"`
	Patterns  map[string][]Step `json:"patterns"`
	Order     []OrderEntry      `json:"order"`
	Transpose int               `json:"transpose"`
	Groove    *Groove           `json:"groove,omitempty"`
}

type Step struct {
	Note     string   `json:"note"`
	Beats    float64  `json:"beats"`
	Velocity *float64 `json:"velocity,omitempty"`
	Gate     *float64 `json:"gate,omitempty"`
	FX       *StepFX  `json:"fx,omitempty"`
}

type Node struct {
	ID     string             `json:"id"`
	Type   string             `json:"type"`
	Params map[string]float64 `json:"params,omitempty"`
	Track  string             `json:"track,omitempty"`
	Rows   []Row              `json:"rows,omitempty"`  // table nodes only
	Lanes  []Lane             `json:"lanes,omitempty"` // automation nodes only
}

// MaxRows bounds a table node's rows (an M8-style instrument table).
const MaxRows = 16

// Row is one table step: a semitone offset and a level, default 1 when omitted.
type Row struct {
	Transpose int      `json:"transpose,omitempty"`
	Level     *float64 `json:"level,omitempty"`
}

// validateRows checks the table-only rows field; nil is valid for every type.
func (n Node) validateRows() error {
	if n.Rows == nil {
		return nil
	}
	if n.Type != "table" {
		return fmt.Errorf("only table nodes accept rows (node %q)", n.ID)
	}
	if len(n.Rows) < 1 || len(n.Rows) > MaxRows {
		return fmt.Errorf("table node %q needs 1..%d rows", n.ID, MaxRows)
	}
	for i, r := range n.Rows {
		if r.Transpose < -48 || r.Transpose > 48 || (r.Level != nil && !bounded(*r.Level, 0, 1)) {
			return fmt.Errorf("table node %q row %d: transpose must be -48..48 and level finite 0..1", n.ID, i)
		}
	}
	return nil
}

// Connection is a patch cable. The input receives source × Scale + Offset
// (a CV trim); nil means the defaults 1 and 0, and is omitted when saved.
type Connection struct {
	From   string   `json:"from"`
	To     string   `json:"to"`
	Scale  *float64 `json:"scale,omitempty"`
	Offset *float64 `json:"offset,omitempty"`
}

// MaxTrim bounds connection scale and offset.
const MaxTrim = 1e6

// Trim returns the cable's scale and offset with defaults applied.
func (c Connection) Trim() (scale, offset float64) {
	scale = 1
	if c.Scale != nil {
		scale = *c.Scale
	}
	if c.Offset != nil {
		offset = *c.Offset
	}
	return scale, offset
}

type Output struct {
	Left  string  `json:"left"`
	Right string  `json:"right"`
	Gain  float64 `json:"gain"`
}

// Event uses absolute sample indices; End is exclusive. FX, when non-nil,
// makes the pitch vary per sample (see PitchAt); retrigger hits of one step
// share one FX value. Events and their FX are immutable once compiled.
type Event struct {
	Start     int64
	End       int64
	Frequency float64
	Velocity  float64
	FX        *PitchFX
}

// Parse decodes exactly one JSON object and validates it. The byte cap also
// bounds allocation while decoding untrusted input, before semantic limits run.
func Parse(r io.Reader) (*Document, error) {
	b, err := io.ReadAll(io.LimitReader(r, MaxJSONBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read score: %w", err)
	}
	if len(b) > MaxJSONBytes {
		return nil, fmt.Errorf("score exceeds %d JSON bytes", MaxJSONBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var d *Document
	if err := dec.Decode(&d); err != nil {
		return nil, fmt.Errorf("decode score: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		if err != nil {
			return nil, fmt.Errorf("trailing score data: %w", err)
		}
		return nil, fmt.Errorf("score must contain exactly one JSON object")
	}
	if err := d.Validate(); err != nil {
		return nil, err
	}
	Migrate(d)
	return d, nil
}

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,63}$`)
var pitch = regexp.MustCompile(`^([A-Ga-g])([#b]?)(-?[0-9]{1,2})$`)
var uuid = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func validJSONPointer(path string) bool {
	if path != "" && path[0] != '/' {
		return false
	}
	for i := 0; i < len(path); i++ {
		if path[i] == '~' {
			if i+1 == len(path) || (path[i+1] != '0' && path[i+1] != '1') {
				return false
			}
			i++
		}
	}
	return true
}

func bounded(x, low, high float64) bool {
	return !math.IsNaN(x) && !math.IsInf(x, 0) && x >= low && x <= high
}

func noteNumber(note string, transpose int) (int, error) {
	m := pitch.FindStringSubmatch(note)
	if m == nil {
		return 0, fmt.Errorf("invalid scientific pitch %q", note)
	}
	octave, _ := strconv.Atoi(m[3])
	semitone := map[string]int{"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[strings.ToUpper(m[1])]
	if m[2] == "#" {
		semitone++
	} else if m[2] == "b" {
		semitone--
	}
	n := (octave+1)*12 + semitone
	if n < 0 || n > 127 || n+transpose < 0 || n+transpose > 127 {
		return 0, fmt.Errorf("pitch %q with transpose %d is outside MIDI 0..127", note, transpose)
	}
	return n + transpose, nil
}

// Validate checks score-level structure, resource limits, and node references.
// The engine additionally validates module types, parameters, ports, and cycles.
func (d *Document) Validate() error {
	if d == nil {
		return fmt.Errorf("score must be a JSON object")
	}
	if d.Version != 1 && d.Version != Version {
		return fmt.Errorf("version must be 1 or 2")
	}
	if d.ID != "" && !uuid.MatchString(d.ID) {
		return fmt.Errorf("id must be a canonical UUID with version 1..8 and variant 8, 9, a, or b")
	}
	if d.UI != nil {
		if len(d.UI.TreeExpanded) > MaxTreeExpanded {
			return fmt.Errorf("_ui.tree_expanded exceeds %d paths", MaxTreeExpanded)
		}
		seen := make(map[string]bool, len(d.UI.TreeExpanded))
		for i, path := range d.UI.TreeExpanded {
			if len(path) > MaxTreePathBytes || !validJSONPointer(path) {
				return fmt.Errorf("_ui.tree_expanded[%d] must be a JSON Pointer of at most %d bytes", i, MaxTreePathBytes)
			}
			if seen[path] {
				return fmt.Errorf("_ui.tree_expanded[%d] duplicates a path", i)
			}
			seen[path] = true
		}
		if d.UI.Scope != nil {
			if err := d.UI.Scope.validate(); err != nil {
				return err
			}
		}
		if len(d.UI.MidiMap) > MaxMidiMappings {
			return fmt.Errorf("_ui.midi_map exceeds %d mappings", MaxMidiMappings)
		}
		for i, m := range d.UI.MidiMap {
			if err := m.validate(); err != nil {
				return fmt.Errorf("_ui.midi_map[%d]: %w", i, err)
			}
		}
	}
	if len(d.Title) > 1024 {
		return fmt.Errorf("title exceeds 1024 bytes")
	}
	if d.SampleRate < 8000 || d.SampleRate > 96000 {
		return fmt.Errorf("sample_rate must be in 8000..96000")
	}
	if !bounded(d.BPM, 1, 1000) {
		return fmt.Errorf("bpm must be finite and in 1..1000")
	}
	if !bounded(d.Beats, 0, 5000) || d.Beats == 0 {
		return fmt.Errorf("beats must be finite and in (0,5000]")
	}
	if !bounded(d.TailSeconds, 0, 300) || d.Beats*60/d.BPM+d.TailSeconds > 300 {
		return fmt.Errorf("total duration including tail_seconds must not exceed 300 seconds")
	}
	if math.Round((d.Beats*60/d.BPM+d.TailSeconds)*float64(d.SampleRate)) < 1 {
		return fmt.Errorf("total duration rounds to zero WAV frames; increase beats or tail_seconds")
	}
	if !bounded(d.Output.Gain, 0, 16) {
		return fmt.Errorf("output gain must be finite and in 0..16")
	}
	if len(d.Tracks) > MaxTracks || len(d.Nodes) == 0 || len(d.Nodes) > MaxNodes || len(d.Connections) > MaxConnections {
		return fmt.Errorf("score requires 1..%d nodes, at most %d tracks and %d connections", MaxNodes, MaxTracks, MaxConnections)
	}
	tracks := make(map[string]bool, len(d.Tracks))
	patterns, steps, orders, expanded, events := 0, 0, 0, 0, 0
	for _, t := range d.Tracks {
		if !identifier.MatchString(t.ID) || tracks[t.ID] {
			return fmt.Errorf("invalid or duplicate track id %q", t.ID)
		}
		tracks[t.ID] = true
		if t.Transpose < -127 || t.Transpose > 127 {
			return fmt.Errorf("track %q transpose must be in -127..127", t.ID)
		}
		patterns += len(t.Patterns)
		orders += len(t.Order)
		if len(t.Patterns) == 0 || len(t.Order) == 0 || patterns > MaxPatterns || orders > MaxOrderEntries {
			return fmt.Errorf("track %q requires patterns and order; document limits are %d patterns and %d order entries", t.ID, MaxPatterns, MaxOrderEntries)
		}
		if t.Groove != nil {
			if err := t.Groove.validate(); err != nil {
				return fmt.Errorf("track %q %w", t.ID, err)
			}
		}
		// Potential events per pattern (retrigger hits count) and its written
		// pitch range, for chain-transpose checks without re-scanning steps.
		noteCounts := make(map[string]int, len(t.Patterns))
		lowest, highest := make(map[string]int, len(t.Patterns)), make(map[string]int, len(t.Patterns))
		for name, pattern := range t.Patterns {
			steps += len(pattern)
			if !identifier.MatchString(name) || len(pattern) == 0 || steps > MaxSteps {
				return fmt.Errorf("track %q invalid/empty pattern %q or document exceeds %d stored steps", t.ID, name, MaxSteps)
			}
			lowest[name], highest[name] = 127, 0
			for i, s := range pattern {
				if !bounded(s.Beats, 0.000001, 5000) {
					return fmt.Errorf("track %q pattern %q step %d beats must be finite and in 0.000001..5000", t.ID, name, i)
				}
				if s.Velocity != nil && !bounded(*s.Velocity, 0, 1) {
					return fmt.Errorf("track %q pattern %q step %d velocity must be in 0..1", t.ID, name, i)
				}
				if s.Gate != nil && !bounded(*s.Gate, 0, 1) {
					return fmt.Errorf("track %q pattern %q step %d gate must be in 0..1", t.ID, name, i)
				}
				if s.FX != nil {
					if err := s.FX.validate(s.Beats); err != nil {
						return fmt.Errorf("track %q pattern %q step %d %w", t.ID, name, i, err)
					}
				}
				if s.Note != "." {
					n, err := noteNumber(s.Note, t.Transpose)
					if err != nil {
						return fmt.Errorf("track %q pattern %q step %d: %w", t.ID, name, i, err)
					}
					lowest[name], highest[name] = min(lowest[name], n), max(highest[name], n)
					noteCounts[name] += s.FX.hits()
				}
			}
		}
		for i, entry := range t.Order {
			pattern, ok := t.Patterns[entry.Pattern]
			if !ok {
				return fmt.Errorf("track %q order references missing pattern %q", t.ID, entry.Pattern)
			}
			if entry.Transpose < -MaxChainTranspose || entry.Transpose > MaxChainTranspose {
				return fmt.Errorf("track %q order entry %d transpose must be in -%d..%d", t.ID, i, MaxChainTranspose, MaxChainTranspose)
			}
			if noteCounts[entry.Pattern] > 0 && (lowest[entry.Pattern]+entry.Transpose < 0 || highest[entry.Pattern]+entry.Transpose > 127) {
				return fmt.Errorf("track %q order entry %d transposes pattern %q by %d, putting a pitch outside MIDI 0..127", t.ID, i, entry.Pattern, entry.Transpose)
			}
			expanded += len(pattern)
			events += noteCounts[entry.Pattern]
			if expanded > MaxExpandedSteps || events > MaxEvents {
				return fmt.Errorf("order repetition exceeds document limits of %d expanded steps or %d note events (retrigger hits count as events)", MaxExpandedSteps, MaxEvents)
			}
		}
	}
	nodes := make(map[string]bool, len(d.Nodes))
	points := 0
	for _, n := range d.Nodes {
		if !identifier.MatchString(n.ID) || nodes[n.ID] {
			return fmt.Errorf("invalid or duplicate node id %q", n.ID)
		}
		nodes[n.ID] = true
		if !identifier.MatchString(n.Type) || len(n.Params) > MaxParamsPerNode {
			return fmt.Errorf("node %q has invalid type or more than %d parameters", n.ID, MaxParamsPerNode)
		}
		for name, value := range n.Params {
			if !identifier.MatchString(name) || !bounded(value, -1e9, 1e9) {
				return fmt.Errorf("node %q parameter %q must have a valid name and finite value in -1e9..1e9", n.ID, name)
			}
		}
		if err := n.validateRows(); err != nil {
			return err
		}
		count, err := n.validateLanes()
		if err != nil {
			return err
		}
		if points += count; points > MaxDocumentPoints {
			return fmt.Errorf("document exceeds %d automation points", MaxDocumentPoints)
		}
		if n.Type == "sequence" {
			if !tracks[n.Track] || len(n.Params) != 0 {
				return fmt.Errorf("sequence node %q requires an existing track and no parameters", n.ID)
			}
		} else if n.Track != "" {
			return fmt.Errorf("only sequence nodes may reference a track (node %q)", n.ID)
		}
	}
	checkRef := func(ref string) error {
		parts := strings.Split(ref, ".")
		if len(parts) != 2 || !identifier.MatchString(parts[0]) || !identifier.MatchString(parts[1]) || !nodes[parts[0]] {
			return fmt.Errorf("invalid or unknown node.port reference %q", ref)
		}
		return nil
	}
	inputs := make(map[string]bool, len(d.Connections))
	for _, c := range d.Connections {
		if err := checkRef(c.From); err != nil {
			return err
		}
		if err := checkRef(c.To); err != nil {
			return err
		}
		if inputs[c.To] {
			return fmt.Errorf("multiple connections to input %q", c.To)
		}
		if (c.Scale != nil && !bounded(*c.Scale, -MaxTrim, MaxTrim)) || (c.Offset != nil && !bounded(*c.Offset, -MaxTrim, MaxTrim)) {
			return fmt.Errorf("connection %s -> %s scale and offset must be finite and in -1e6..1e6", c.From, c.To)
		}
		inputs[c.To] = true
	}
	if err := checkRef(d.Output.Left); err != nil {
		return err
	}
	return checkRef(d.Output.Right)
}

// BeatSample is the sample index of an (unwarped) beat, rounded exactly as
// compiled score events are, so render ranges and loops start on the same
// sample as a note written at that beat.
func (d *Document) BeatSample(beat float64) int64 {
	samplesPerBeat := 60 / d.BPM * float64(d.SampleRate)
	return int64(math.Round(beat * samplesPerBeat))
}

// pitchFX compiles a step's pitch effects, or returns nil when it has none.
// SlideFrom is filled in by the caller, which knows the previous event.
func (d *Document) pitchFX(fx *StepFX, origin int64, samplesPerBeat float64) *PitchFX {
	slide, depth := value(fx.Slide, 0), value(fx.VibratoDepth, 0)
	if len(fx.Arp) == 0 && slide == 0 && depth == 0 {
		return nil
	}
	p := &PitchFX{Origin: origin, SlideSamples: slide * samplesPerBeat, VibratoDepth: depth}
	if depth > 0 {
		p.VibratoRate = 2 * math.Pi * value(fx.VibratoRate, DefaultVibratoRate) / float64(d.SampleRate)
	}
	if len(fx.Arp) > 0 {
		p.Arp = make([]float64, len(fx.Arp))
		for i, o := range fx.Arp {
			p.Arp[i] = math.Exp2(float64(o) / 12)
		}
		p.ArpSamples = value(fx.ArpSpeed, DefaultArpSpeed) * samplesPerBeat
	}
	return p
}
