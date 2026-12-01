package score

import (
	"fmt"
	"strings"
)

// Version is the score format written by this build. Version 2 sums a patched
// input's knob and cable (Eurorack style): the input receives
// knob + source × scale + offset, clamped to its range, where the knob is the
// node's explicit param for that input, or 0 when absent. In version 1 a cable
// replaced the knob, so an explicit param on a patched input had no effect.
const Version = 2

// Migrate converts a version 1 document to version 2 in place and reports
// whether it did. It deletes explicit params on inputs that have a cable (they
// never had an effect), so the document sounds exactly as before: a v2 cable
// with knob 0 delivers the same value a v1 cable did. Parse calls it, so the
// CLI, WASM worker and native server all see version 2. Later versions are
// left alone.
func Migrate(d *Document) bool {
	if d == nil || d.Version != 1 {
		return false
	}
	for _, c := range d.Connections {
		node, port, _ := strings.Cut(c.To, ".")
		for i := range d.Nodes {
			if d.Nodes[i].ID == node {
				delete(d.Nodes[i].Params, port)
			}
		}
	}
	d.Version = Version
	return true
}

// Downgrade converts a version 2 document to version 1 in place: each knob on
// a patched input is folded into its cable's offset (knob + x·scale + offset
// is x·scale + (offset + knob)) and deleted. The result means the same thing,
// though rounding can differ in the last bit because the additions happen in
// another order. Ports this build added (such as tune) stay, so an older
// build may still reject the result. An offset that would leave ±MaxTrim is an
// error and leaves d unchanged.
func Downgrade(d *Document) error {
	if d == nil || d.Version != Version {
		return fmt.Errorf("downgrade needs a version %d document", Version)
	}
	type fold struct {
		node   int
		port   string
		offset float64
	}
	folds := make([]fold, len(d.Connections))
	for i, c := range d.Connections {
		name, port, _ := strings.Cut(c.To, ".")
		folds[i].node = -1
		for j := range d.Nodes {
			if knob, ok := d.Nodes[j].Params[port]; ok && d.Nodes[j].ID == name {
				_, offset := c.Trim()
				folds[i] = fold{j, port, offset + knob}
				if !bounded(folds[i].offset, -MaxTrim, MaxTrim) {
					return fmt.Errorf("connection %s -> %s: knob plus offset leaves -1e6..1e6", c.From, c.To)
				}
			}
		}
	}
	for i, f := range folds {
		if f.node < 0 {
			continue
		}
		delete(d.Nodes[f.node].Params, f.port)
		offset := f.offset
		d.Connections[i].Offset = &offset
		if offset == 0 {
			d.Connections[i].Offset = nil
		}
	}
	d.Version = 1
	return nil
}
