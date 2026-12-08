package privnet

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
)

// acceptMarkKey is the daemon.json key of the mark Docker's bridge networks accept.
const acceptMarkKey = "bridge-accept-fwmark"

// MaxDockerConfig is the largest daemon.json the agent reads.
const MaxDockerConfig = 1 << 20

// jsonSpace is the white space JSON allows between tokens.
const jsonSpace = " \t\r\n"

var (
	errNotOneObject = errors.New("daemon.json is not one JSON object")
	errTwice        = errors.New("daemon.json sets " + acceptMarkKey + " more than once; keep one")
	errByteOrder    = errors.New("daemon.json begins with a byte order mark, which the agent cannot read; remove it")
	errTooLarge     = errors.New("daemon.json is larger than 1 MiB")
)

// WithAcceptMark returns Docker's daemon.json, config, with bridge-accept-fwmark set to the mark
// the agent's table sets (ADR 0034), for the server installer to check and write. Every byte of
// config is kept: the key goes after the last one, and a config that already sets it comes back
// unchanged. A nil config, for a missing file, gives a file of that key alone.
//
// It refuses what the agent's own check would not read, or would read otherwise than written: any
// other text than one JSON object, the key twice, and another value, which the operator chose.
func WithAcceptMark(config []byte) ([]byte, error) {
	fresh := []byte("{\n  \"" + acceptMarkKey + "\": \"" + acceptMark + "\"\n}\n")
	if config == nil {
		return fresh, nil
	}
	if len(config) > MaxDockerConfig {
		return nil, errTooLarge
	}
	if bytes.HasPrefix(config, []byte("\xef\xbb\xbf")) {
		return nil, errByteOrder
	}
	keys, value, err := topLevel(config)
	if err != nil {
		return nil, err
	}
	if value != nil {
		var mark string
		if json.Unmarshal(value, &mark) != nil || mark != acceptMark {
			return nil, fmt.Errorf("daemon.json sets %s to %s; the private network needs %s, and only you can change it", acceptMarkKey, shown(value), acceptMark)
		}
		return config, nil
	}
	if keys == 0 {
		return fresh, nil
	}
	// The object holds one key at least, so its last value ends where the white space before its
	// closing brace begins.
	closing := len(bytes.TrimRight(config, jsonSpace)) - 1
	last := len(bytes.TrimRight(config[:closing], jsonSpace))
	marked := make([]byte, 0, len(config)+64)
	marked = append(marked, config[:last]...)
	marked = append(marked, ",\n  \""+acceptMarkKey+"\": \""+acceptMark+"\""...)
	marked = append(marked, config[last:]...)
	// A file just under the limit can cross it with the key: the agent would not read it.
	if len(marked) > MaxDockerConfig {
		return nil, errTooLarge
	}
	if !acceptsMark(marked) {
		return nil, errors.New("daemon.json with the mark does not read back")
	}
	return marked, nil
}

// topLevel reads config as one JSON object, nothing after it: the number of its keys, and the raw
// value of the accept mark's key, nil without it.
func topLevel(config []byte) (int, json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(config))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return 0, nil, errNotOneObject
	}
	keys := 0
	var mark json.RawMessage
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return 0, nil, errNotOneObject
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return 0, nil, errNotOneObject
		}
		keys++
		if token == acceptMarkKey {
			if mark != nil {
				return 0, nil, errTwice
			}
			mark = value
		}
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		return 0, nil, errNotOneObject
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return 0, nil, errNotOneObject
	}
	return keys, mark, nil
}

// shown is value for an error message: a string's text, or another value's JSON, quoted so that
// no control character reaches the terminal, and cut at 64 bytes.
func shown(value json.RawMessage) string {
	text := string(value)
	// Into any, a null stays nil, never an empty string.
	var decoded any
	if json.Unmarshal(value, &decoded) == nil {
		if str, ok := decoded.(string); ok {
			text = str
		}
	}
	if len(text) > 64 {
		return strconv.Quote(text[:64]) + "..."
	}
	return strconv.Quote(text)
}

// acceptsMark reports whether daemon.json, config, sets the accept mark, as the agent reads it.
func acceptsMark(config []byte) bool {
	if len(config) > MaxDockerConfig {
		return false
	}
	var settings map[string]any
	if json.Unmarshal(config, &settings) != nil {
		return false
	}
	mark, ok := settings[acceptMarkKey].(string)
	return ok && mark == acceptMark
}
