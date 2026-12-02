package wiki

import (
	"reflect"
	"testing"
)

func TestExtractLinks(t *testing.T) {
	body := `# Task Dispatch

Dispatch is coordinated by [[ripple]] and observed by [[beacon|the beacon service]].
It builds on [[concepts/backpressure]] and mentions [[ripple]] again.
See also [[queries/who-owns-retries.md]].
`

	got := ExtractLinks(body)
	want := []Link{
		{Raw: "[[ripple]]", Target: "ripple"},
		{Raw: "[[beacon|the beacon service]]", Target: "beacon", Alias: "the beacon service"},
		{Raw: "[[concepts/backpressure]]", Target: "backpressure"},
		{Raw: "[[queries/who-owns-retries.md]]", Target: "who-owns-retries"},
	}

	if !reflect.DeepEqual(got, want) {
		t.Errorf("ExtractLinks =\n  %+v\nwant\n  %+v", got, want)
	}
}

// TestExtractLinksEscapedPipe covers the `\|` separator models write inside
// markdown tables, where a bare pipe would end the cell.
func TestExtractLinksEscapedPipe(t *testing.T) {
	tests := []struct {
		name string
		body string
		want []Link
	}{
		{
			name: "bare slug",
			body: `[[venture-capital-method\|VC Method]]`,
			want: []Link{{Raw: `[[venture-capital-method\|VC Method]]`, Target: "venture-capital-method", Alias: "VC Method"}},
		},
		{
			name: "directory and extension",
			body: `[[concepts/venture-capital-method.md\|VC Method]]`,
			want: []Link{{Raw: `[[concepts/venture-capital-method.md\|VC Method]]`, Target: "venture-capital-method", Alias: "VC Method"}},
		},
		{
			name: "spaces around the separator",
			body: `[[venture-capital-method \| VC Method ]]`,
			want: []Link{{Raw: `[[venture-capital-method \| VC Method ]]`, Target: "venture-capital-method", Alias: "VC Method"}},
		},
		{
			name: "table row",
			body: "| Method | Use |\n|---|---|\n" +
				`| [[discounted-cash-flow-dcf\|DCF]] | [[multiples-valuation-method\|Multiples]] and [[vc-method]] |` + "\n",
			want: []Link{
				{Raw: `[[discounted-cash-flow-dcf\|DCF]]`, Target: "discounted-cash-flow-dcf", Alias: "DCF"},
				{Raw: `[[multiples-valuation-method\|Multiples]]`, Target: "multiples-valuation-method", Alias: "Multiples"},
				{Raw: "[[vc-method]]", Target: "vc-method"},
			},
		},
		{
			name: "escaped and plain pipe name one page",
			body: `[[ripple\|Ripple]] and [[ripple|the ripple service]]`,
			want: []Link{{Raw: `[[ripple\|Ripple]]`, Target: "ripple", Alias: "Ripple"}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := ExtractLinks(tt.body); !reflect.DeepEqual(got, tt.want) {
				t.Errorf("ExtractLinks(%q) =\n  %+v\nwant\n  %+v", tt.body, got, tt.want)
			}
		})
	}
}

func TestResolveLinksInTable(t *testing.T) {
	body := "| Method | Note |\n|---|---|\n" +
		`| [[discounted-cash-flow-dcf\|DCF]] | [[missing-method\|Missing]] |` + "\n"
	known := map[string]bool{"discounted-cash-flow-dcf": true}

	resolved, unresolved := ResolveLinks(body, known)
	if want := []string{"discounted-cash-flow-dcf"}; !reflect.DeepEqual(resolved, want) {
		t.Errorf("resolved = %v, want %v", resolved, want)
	}
	if want := []string{"missing-method"}; !reflect.DeepEqual(unresolved, want) {
		t.Errorf("unresolved = %v, want %v", unresolved, want)
	}
}

func TestNormalizeLinkTarget(t *testing.T) {
	tests := []struct{ in, want string }{
		{"ripple", "ripple"},
		{"concepts/backpressure", "backpressure"},
		{"entities/module-apps-ripple.md", "module-apps-ripple"},
		{"  spaced  ", "spaced"},
		{"Backpressure", "backpressure"},
		{"backpressure#section", "backpressure"},
		{"a/b/c/deep", "deep"},
		{"", ""},
	}

	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			if got := NormalizeLinkTarget(tt.in); got != tt.want {
				t.Errorf("NormalizeLinkTarget(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}

func TestResolveLinks(t *testing.T) {
	body := "Links to [[alpha]], [[beta]], and [[missing]].\n"
	known := map[string]bool{"alpha": true, "beta": true}

	resolved, unresolved := ResolveLinks(body, known)

	if want := []string{"alpha", "beta"}; !reflect.DeepEqual(resolved, want) {
		t.Errorf("resolved = %v, want %v", resolved, want)
	}
	if want := []string{"missing"}; !reflect.DeepEqual(unresolved, want) {
		t.Errorf("unresolved = %v, want %v", unresolved, want)
	}
}

func TestExtractLinksIgnoresNonLinks(t *testing.T) {
	// Single brackets and unterminated pairs are ordinary markdown, not links.
	body := "A [reference][1] and [a link](http://x) and [[unterminated\n"
	if got := ExtractLinks(body); len(got) != 0 {
		t.Errorf("ExtractLinks = %+v, want none", got)
	}
}
