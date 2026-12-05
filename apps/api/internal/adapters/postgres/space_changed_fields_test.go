package postgres

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// The contract's changed_fields enum and spaceChangedFieldTable are two spellings of one list.
func TestSpaceChangedFieldTableMatchesWebhookContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "contract", "webhooks", "v1", "event.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs map[string]struct {
			Properties map[string]struct {
				Items struct {
					Enum []string `json:"enum"`
				} `json:"items"`
			} `json:"properties"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	contract := schema.Defs["spaceUpdatedData"].Properties["changed_fields"].Items.Enum
	table := make([]string, 0, len(spaceChangedFieldTable))
	for _, field := range spaceChangedFieldTable {
		table = append(table, field.name)
	}
	if !slices.IsSorted(table) {
		t.Fatalf("spaceChangedFieldTable is not sorted: %v", table)
	}
	if !slices.Equal(table, contract) {
		t.Fatalf("spaceChangedFieldTable = %v, contract changed_fields enum = %v", table, contract)
	}
}
