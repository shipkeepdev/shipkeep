package privnet

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"testing"
)

const markLine = `"bridge-accept-fwmark": "0x1000000/0x1000000"`

func TestWithAcceptMarkWritesTheMarkAloneWithoutAFile(t *testing.T) {
	want := "{\n  " + markLine + "\n}\n"
	for name, config := range map[string][]byte{
		"no file":             nil,
		"an empty object":     []byte(`{}`),
		"an object of spaces": []byte(" \r\n{ \t\n}\n "),
	} {
		got, err := WithAcceptMark(config)
		if err != nil || string(got) != want {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
}

func TestWithAcceptMarkAddsTheMarkAfterTheLastKeyAndKeepsEveryOtherByte(t *testing.T) {
	for name, tc := range map[string]struct{ config, want string }{
		"indented": {
			"{\n  \"log-driver\": \"json-file\",\n  \"log-opts\": {\"max-size\": \"10m\"}\n}\n",
			"{\n  \"log-driver\": \"json-file\",\n  \"log-opts\": {\"max-size\": \"10m\"},\n  " + markLine + "\n}\n",
		},
		"one line": {
			`{"debug":true}`,
			"{\"debug\":true,\n  " + markLine + "}",
		},
		"CRLF": {
			"{\r\n\t\"debug\": false\r\n}\r\n",
			"{\r\n\t\"debug\": false,\n  " + markLine + "\r\n}\r\n",
		},
		// A brace or white space inside the last string is not the end of the object.
		"a brace in the last string": {
			`{"labels": ["a }", "b "] }`,
			"{\"labels\": [\"a }\", \"b \"],\n  " + markLine + " }",
		},
		// The key only counts at the top level.
		"the key in a nested object": {
			`{"x": {"bridge-accept-fwmark": "0x1"}}`,
			"{\"x\": {\"bridge-accept-fwmark\": \"0x1\"},\n  " + markLine + "}",
		},
	} {
		got, err := WithAcceptMark([]byte(tc.config))
		if err != nil || string(got) != tc.want {
			t.Errorf("%s: %q, %v", name, got, err)
			continue
		}
		assertMarkedKeepingTheRest(t, tc.config, got)
	}
}

func TestWithAcceptMarkKeepsAFileThatSetsTheMarkAsItIs(t *testing.T) {
	config := []byte("{ \"bridge-accept-fwmark\" : \"0x1000000/0x1000000\", \"debug\": true }\n")
	got, err := WithAcceptMark(config)
	if err != nil || !bytes.Equal(got, config) {
		t.Fatalf("%q, %v", got, err)
	}
}

func TestWithAcceptMarkRefusesWhatTheAgentWouldNotReadAsWritten(t *testing.T) {
	large := `{"labels": ["` + strings.Repeat("a", MaxDockerConfig) + `"]}`
	for name, config := range map[string]string{
		"empty":               ``,
		"white space":         " \n",
		"an array":            `[]`,
		"a string":            `"bridge-accept-fwmark"`,
		"null":                `null`,
		"key=value":           `bridge-accept-fwmark=0x1000000/0x1000000`,
		"a trailing comma":    `{"debug": true,}`,
		"unclosed":            `{"debug": true`,
		"two objects":         `{} {}`,
		"text after":          `{"debug": true} x`,
		"a comment":           "{\n  // logs\n  \"debug\": true\n}",
		"a byte order mark":   "\xef\xbb\xbf{\"debug\": true}",
		"another mark":        `{"bridge-accept-fwmark": "0x1"}`,
		"the mark and spaces": `{"bridge-accept-fwmark": " 0x1000000/0x1000000"}`,
		"a number":            `{"bridge-accept-fwmark": 16777216}`,
		"null mark":           `{"bridge-accept-fwmark": null}`,
		"the key twice":       `{"bridge-accept-fwmark": "0x1000000/0x1000000", "bridge-accept-fwmark": "0x1000000/0x1000000"}`,
		"another, then ours":  `{"bridge-accept-fwmark": "0x1", "bridge-accept-fwmark": "0x1000000/0x1000000"}`,
		"over 1 MiB":          large,
	} {
		if got, err := WithAcceptMark([]byte(config)); err == nil {
			t.Errorf("%s: accepted, %q", name, got)
		}
	}
}

func TestWithAcceptMarkSaysWhatToFix(t *testing.T) {
	for config, want := range map[string]error{
		`{"a": "` + strings.Repeat("a", MaxDockerConfig) + `"}`: errTooLarge,
		"\xef\xbb\xbf{}": errByteOrder,
		`{"bridge-accept-fwmark": "0x1000000/0x1000000", "bridge-accept-fwmark": "0x1000000/0x1000000"}`: errTwice,
		`{"debug": true,}`: errNotOneObject,
		// Under the limit, and over it once the key is added.
		`{"a": "` + strings.Repeat("a", MaxDockerConfig-len(`{"a": ""}`)-10) + `"}`: errTooLarge,
	} {
		if _, err := WithAcceptMark([]byte(config)); !errors.Is(err, want) {
			t.Errorf("%.40q: %v, want %v", config, err, want)
		}
	}
}

func TestWithAcceptMarkNamesTheValueItRefusesWithinBounds(t *testing.T) {
	// A string's text, its newline escaped once, and no more than 64 bytes of it.
	_, err := WithAcceptMark([]byte(`{"bridge-accept-fwmark": "0x1\n\u001b[31m` + strings.Repeat("b", 200) + `"}`))
	if err == nil || strings.ContainsAny(err.Error(), "\n\x1b") || !strings.Contains(err.Error(), `to "0x1\n\x1b[31mbbb`) || strings.Count(err.Error(), "b") > 70 {
		t.Fatalf("%v", err)
	}
	// Another value's JSON, null included.
	for config, want := range map[string]string{
		`{"bridge-accept-fwmark": 16777216}`: `to "16777216";`,
		`{"bridge-accept-fwmark": null}`:     `to "null";`,
	} {
		if _, err := WithAcceptMark([]byte(config)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", config, err)
		}
	}
}

func FuzzWithAcceptMark(f *testing.F) {
	for _, seed := range []string{`{}`, `{"debug":true}`, "{\n\t\"a\": [1, 2]\n}\n", `{"x":{"bridge-accept-fwmark":"0x1"}}`, `{"a":"}"}`, `[]`, ``} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, config []byte) {
		got, err := WithAcceptMark(config)
		if err != nil {
			return
		}
		assertMarkedKeepingTheRest(t, string(config), got)
	})
}

// assertMarkedKeepingTheRest checks that marked sets the mark as the agent reads it, and that
// every other top-level key of config holds the same bytes.
func assertMarkedKeepingTheRest(t *testing.T, config string, marked []byte) {
	t.Helper()
	if !acceptsMark(marked) {
		t.Fatalf("the agent does not read the mark in %q", marked)
	}
	var before, after map[string]json.RawMessage
	if err := json.Unmarshal([]byte(config), &before); err != nil {
		t.Fatalf("accepted %q, which is not an object: %v", config, err)
	}
	if err := json.Unmarshal(marked, &after); err != nil {
		t.Fatal(err)
	}
	delete(after, acceptMarkKey)
	delete(before, acceptMarkKey)
	if !maps.EqualFunc(before, after, func(a, b json.RawMessage) bool { return bytes.Equal(a, b) }) {
		t.Fatalf("other keys changed: %q became %q", config, marked)
	}
}
