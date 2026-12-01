package score

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestTableRows(t *testing.T) {
	valid := func() *Document {
		d := fixture()
		d.Nodes = append(d.Nodes, Node{ID: "arp", Type: "table", Rows: []Row{{}, {Transpose: -48, Level: number(0)}, {Transpose: 48, Level: number(1)}}})
		return d
	}
	if err := valid().Validate(); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(valid())
	if !strings.Contains(string(b), `"rows":[{},{"transpose":-48,"level":0},{"transpose":48,"level":1}]`) {
		t.Fatalf("rows JSON: %s", b)
	}
	if strings.Count(string(b), `"rows"`) != 1 {
		t.Fatal("rows emitted on a node without rows")
	}
	for name, edit := range map[string]func(*Document){
		"rows on sine":  func(d *Document) { d.Nodes[1].Rows = []Row{{}} },
		"empty rows":    func(d *Document) { d.Nodes[2].Rows = []Row{} },
		"17 rows":       func(d *Document) { d.Nodes[2].Rows = make([]Row, 17) },
		"transpose -49": func(d *Document) { d.Nodes[2].Rows[0].Transpose = -49 },
		"level 1.01":    func(d *Document) { d.Nodes[2].Rows[0].Level = number(1.01) },
		"level NaN":     func(d *Document) { d.Nodes[2].Rows[0].Level = number(math.NaN()) },
	} {
		d := valid()
		edit(d)
		if err := d.Validate(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}
