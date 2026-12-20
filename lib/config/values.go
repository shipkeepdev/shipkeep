package config

import (
	"encoding/json"
	"math"
	"path"
	"regexp"
	"strconv"
	"strings"
)

// What the control plane can deploy (SPEC 2.2). The agent refuses a container above 256 CPUs or
// 1 TiB, and Docker refuses a memory limit below 6 MiB. A disk budget is between 64 MiB and 1 TiB
// (ADR 0022), and the size a volume is declared with between 64 MiB and 16 TiB, what an ext4 disk
// holds (ADR 0038). packages/config-schema holds the same numbers for the TypeScript validator; the
// shared fixtures keep the two in step.
const (
	maxCPUMillis   = 256_000
	minMemoryBytes = 6 << 20
	maxMemoryBytes = 1 << 40
	minDiskBytes   = 64 << 20
	maxDiskBytes   = 1 << 40
	minVolumeBytes = 64 << 20
	maxVolumeBytes = 16 << 40
	// maxCountable is the largest whole number of milliseconds the control plane counts exactly
	// (JavaScript's Number.MAX_SAFE_INTEGER).
	maxCountable = 1<<53 - 1
)

var (
	cpuMillisPattern = regexp.MustCompile(`^([0-9]+)m$`)
	cpuCoresPattern  = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)
	sizePattern      = regexp.MustCompile(`^([0-9]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$`)
	durationPattern  = regexp.MustCompile(`^([0-9]+(ms|s|m|h))+$`)
	durationPart     = regexp.MustCompile(`([0-9]+)(ms|s|m|h)`)
	sizeUnits        = map[string]float64{
		"": 1, "K": 1e3, "M": 1e6, "G": 1e9, "T": 1e12,
		"Ki": 1 << 10, "Mi": 1 << 20, "Gi": 1 << 30, "Ti": 1 << 40,
	}
	durationUnits = map[string]float64{"ms": 1, "s": 1e3, "m": 6e4, "h": 3.6e6}
)

// The readers below use float64 on purpose: the control plane reads the same text with
// JavaScript numbers, and both sides must refuse exactly the same documents.

// cpuMillicores reads "0.5" or "500m" as millicores; NaN when it is not a CPU amount.
func cpuMillicores(text string) float64 {
	if match := cpuMillisPattern.FindStringSubmatch(text); match != nil {
		return number(match[1])
	}
	if cpuCoresPattern.MatchString(text) {
		return number(text) * 1000
	}
	return math.NaN()
}

// sizeInBytes reads a Kubernetes-style size ("512Mi", "2G", bare bytes); NaN when it is not one.
func sizeInBytes(text string) float64 {
	match := sizePattern.FindStringSubmatch(text)
	if match == nil {
		return math.NaN()
	}
	return number(match[1]) * sizeUnits[match[2]]
}

// CPUMillis reads a CPU amount as shipkeep.yml writes it ("0.5", "500m"), in whole millicores. It reads
// the decimals as digits: 1.001 times 1000 is not whole for a computer.
func CPUMillis(text string) (int64, bool) {
	whole, decimals, _ := strings.Cut(text, ".")
	decimals = strings.TrimRight(decimals, "0")
	switch {
	case !cpuCoresPattern.MatchString(text):
		return amount(cpuMillicores(text))
	case len(decimals) > 3:
		return 0, false
	default:
		return amount(number(whole + (decimals + "000")[:3]))
	}
}

// SizeBytes reads a size as shipkeep.yml writes it ("512Mi", "2G"), in bytes.
func SizeBytes(text string) (int64, bool) { return amount(sizeInBytes(text)) }

// amount is a positive whole number that both sides count exactly.
func amount(value float64) (int64, bool) {
	if math.IsNaN(value) || value < 1 || value > maxCountable || value != math.Trunc(value) {
		return 0, false
	}
	return int64(value), true
}

// durationInMs reads a Go-style duration ("30s", "1m30s", "500ms"); NaN when it is not one.
func durationInMs(text string) float64 {
	if !durationPattern.MatchString(text) {
		return math.NaN()
	}
	total := 0.0
	for _, part := range durationPart.FindAllStringSubmatch(text, -1) {
		total += number(part[1]) * durationUnits[part[2]]
	}
	return total
}

func number(digits string) float64 {
	value, err := strconv.ParseFloat(digits, 64)
	if err != nil {
		return math.Inf(1)
	}
	return value
}

// valueIssues reports what the schema cannot express: values that are well formed and that the
// control plane could never deploy, alone or together. It runs on a document the schema already
// accepted.
func valueIssues(document any) []Issue {
	var issues []Issue
	if cpu, ok := text(document, "resources", "cpu"); ok {
		if millis := cpuMillicores(cpu); !(millis > 0 && millis <= maxCPUMillis) {
			issues = append(issues, Issue{Path: "/resources/cpu", Message: "must be at most 256 CPUs"})
		}
	}
	if memory, ok := text(document, "resources", "memory"); ok {
		if bytes := sizeInBytes(memory); !(bytes >= minMemoryBytes && bytes <= maxMemoryBytes) {
			issues = append(issues, Issue{Path: "/resources/memory", Message: "must be between 6Mi and 1Ti"})
		}
	}
	if disk, ok := text(document, "resources", "disk"); ok {
		if bytes := sizeInBytes(disk); !(bytes >= minDiskBytes && bytes <= maxDiskBytes) {
			issues = append(issues, Issue{Path: "/resources/disk", Message: "must be between 64Mi and 1Ti"})
		}
	}
	// One writer (ADR 0038): a volume lives on one server, and one container at a time writes to it.
	if hasVolumes(document) && replicas(document) > 1 {
		issues = append(issues, Issue{Path: "/scale/replicas", Message: "must be 1 with volumes: two containers writing the same files would corrupt them"})
	}
	issues = append(issues, volumeIssues(document)...)
	issues = append(issues, variableIssues(document)...)
	// Every duration the deployment pipeline reads. A value it cannot count would fail there.
	for _, path := range [][]string{
		{"run", "healthcheck", "interval"},
		{"run", "healthcheck", "timeout"},
		{"run", "healthcheck", "start_period"},
		{"release", "timeout"},
		{"deploy", "drain_timeout"},
	} {
		value, ok := text(document, path...)
		if !ok {
			continue
		}
		if ms := durationInMs(value); !(ms <= maxCountable && ms == math.Trunc(ms)) {
			pointer := ""
			for _, key := range path {
				pointer += "/" + key
			}
			issues = append(issues, Issue{Path: pointer, Message: "is too long to be counted"})
		}
	}
	return append(issues, healthCheckIssues(document)...)
}

// healthCheckRanges are what the agent takes of each time of a health check, in milliseconds and in
// words (SPEC 3.3).
var healthCheckRanges = []struct {
	field, message string
	min, max       float64
}{
	{"interval", "must be between 1s and 1m", 1_000, 60_000},
	{"timeout", "must be between 100ms and 1m", 100, 60_000},
	{"start_period", "must be between 0s and 10m", 0, 600_000},
}

// healthCheckIssues refuses what the agent would refuse at every deployment: a time outside its
// range, or a probe that could still wait for its answer when the next one is due. It probes every
// 5 s and waits 2 s unless told otherwise.
func healthCheckIssues(document any) []Issue {
	var outside []Issue
	times := map[string]float64{"interval": 5_000, "timeout": 2_000}
	for _, limits := range healthCheckRanges {
		written, ok := text(document, "run", "healthcheck", limits.field)
		if !ok {
			continue
		}
		ms := durationInMs(written)
		times[limits.field] = ms
		// One too long to be counted is said already.
		if ms <= maxCountable && (ms < limits.min || ms > limits.max) {
			outside = append(outside, Issue{Path: "/run/healthcheck/" + limits.field, Message: limits.message})
		}
	}
	_, written := text(document, "run", "healthcheck", "timeout")
	switch interval, timeout := times["interval"], times["timeout"]; {
	case len(outside) > 0 || timeout > maxCountable || timeout <= interval:
		return outside
	case written:
		return []Issue{{Path: "/run/healthcheck/timeout", Message: "must be at most the interval, 5s by default"}}
	default:
		return []Issue{{Path: "/run/healthcheck/interval", Message: "must be at least the timeout, 2s by default"}}
	}
}

// unmountable is what the agent refuses as a place to mount a volume (SPEC 3.3), once cleaned.
var unmountable = regexp.MustCompile(`\.\.|^/(?:proc|sys|dev|etc|run|var/run)(?:/|$)|^/$`)

// volumeIssues checks the volumes: found again by name, each at a path of its own, and written by
// one release at a time (ADR 0038).
func volumeIssues(document any) []Issue {
	var issues []Issue
	volumes, _ := at(document, "volumes").([]any)
	if strategy, _ := text(document, "deploy", "strategy"); len(volumes) > 0 && strategy == "rolling" {
		issues = append(issues, Issue{Path: "/deploy/strategy", Message: "must be recreate with volumes: two releases writing the same files would corrupt them"})
	}
	names, paths := map[string]bool{}, map[string]bool{}
	// A read-only root already has its own /tmp (ADR 0022).
	paths["/tmp"], _ = at(document, "run", "read_only_root").(bool)
	for index, volume := range volumes {
		at := "/volumes/" + strconv.Itoa(index)
		name, _ := text(volume, "name")
		written, _ := text(volume, "path")
		target := path.Clean("/" + written)
		if names[name] {
			issues = append(issues, Issue{Path: at + "/name", Message: "is already the name of another volume"})
		}
		if unmountable.MatchString(target) {
			issues = append(issues, Issue{Path: at + "/path", Message: "must be outside /proc, /sys, /dev, /etc, /run and /var/run"})
		} else if paths[target] {
			issues = append(issues, Issue{Path: at + "/path", Message: "is already mounted"})
		}
		if size, ok := text(volume, "size"); ok {
			if bytes := sizeInBytes(size); !(bytes >= minVolumeBytes && bytes <= maxVolumeBytes) {
				issues = append(issues, Issue{Path: at + "/size", Message: "must be between 64Mi and 16Ti"})
			}
		}
		names[name], paths[target] = true, true
	}
	return issues
}

// variableIssues checks that a variable has one source (ADR 0038): env, secrets or a database's
// connection string. Two of one name would leave it to the container to choose.
func variableIssues(document any) []Issue {
	var issues []Issue
	declared := map[string]string{}
	declare := func(name, source, path string) {
		if first, twice := declared[name]; twice {
			issues = append(issues, Issue{Path: path, Message: "is already declared in " + first})
			return
		}
		declared[name] = source
	}
	env, _ := at(document, "env").(map[string]any)
	for name := range env {
		declare(name, "env", "")
	}
	secrets, _ := at(document, "secrets").([]any)
	for index, secret := range secrets {
		name, _ := secret.(string)
		declare(name, "secrets", "/secrets/"+strconv.Itoa(index))
	}
	databases, _ := at(document, "databases").([]any)
	for index, database := range databases {
		name, _ := text(database, "env")
		declare(name, "databases", "/databases/"+strconv.Itoa(index)+"/env")
	}
	return issues
}

func hasVolumes(document any) bool {
	volumes, _ := at(document, "volumes").([]any)
	return len(volumes) > 0
}

// replicas is scale.replicas as a number, or 1 when the document leaves it out.
func replicas(document any) float64 {
	written, ok := at(document, "scale", "replicas").(json.Number)
	if !ok {
		return 1
	}
	return number(written.String())
}

// text returns the string found under keys, if any.
func text(document any, keys ...string) (string, bool) {
	value, ok := at(document, keys...).(string)
	return value, ok
}

// at follows keys through nested maps and returns the value found there, or nil.
func at(document any, keys ...string) any {
	current := document
	for _, key := range keys {
		object, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		current = object[key]
	}
	return current
}
