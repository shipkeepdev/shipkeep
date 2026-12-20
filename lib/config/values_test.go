package config_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/shipkeepdev/shipkeep/lib/config"
)

const valueDocument = "version: 1\nname: api\nbuild:\n  type: dockerfile\nrun:\n  port: 3000\n"

// The paths and messages are the ones packages/config-schema reports (values.spec.ts): a CLI
// user and an API user read the same explanation.
func TestValuesTheControlPlaneCouldNeverDeploy(t *testing.T) {
	t.Parallel()
	endless := strings.Repeat("9", 29) + "h"
	tests := map[string]struct {
		extra string
		want  []config.Issue
	}{
		"cpu above the agent limit":  {"resources:\n  cpu: '256.001'\n", []config.Issue{{Path: "/resources/cpu", Message: "must be at most 256 CPUs"}}},
		"cpu in millicores above it": {"resources:\n  cpu: 256001m\n", []config.Issue{{Path: "/resources/cpu", Message: "must be at most 256 CPUs"}}},
		"cpu that overflows":         {"resources:\n  cpu: '9999999999999999'\n", []config.Issue{{Path: "/resources/cpu", Message: "must be at most 256 CPUs"}}},
		"memory one byte too small":  {"resources:\n  memory: '6291455'\n", []config.Issue{{Path: "/resources/memory", Message: "must be between 6Mi and 1Ti"}}},
		"memory in decimal units":    {"resources:\n  memory: 6M\n", []config.Issue{{Path: "/resources/memory", Message: "must be between 6Mi and 1Ti"}}},
		"memory that overflows":      {"resources:\n  memory: " + strings.Repeat("9", 30) + "Ti\n", []config.Issue{{Path: "/resources/memory", Message: "must be between 6Mi and 1Ti"}}},
		"both limits": {"resources:\n  cpu: '257'\n  memory: 2Ti\n", []config.Issue{
			{Path: "/resources/cpu", Message: "must be at most 256 CPUs"},
			{Path: "/resources/memory", Message: "must be between 6Mi and 1Ti"},
		}},
		"every duration the pipeline reads": {
			"release:\n  command: [migrate]\n  timeout: " + endless + "\ndeploy:\n  drain_timeout: " + endless + "\n",
			[]config.Issue{
				{Path: "/release/timeout", Message: "is too long to be counted"},
				{Path: "/deploy/drain_timeout", Message: "is too long to be counted"},
			},
		},
		"every text the agent refuses": {
			"  command: [serve, \"a\\0b\"]\n  healthcheck:\n    path: //a b\nrelease:\n  command: [" + strings.Repeat("é", 2049) + "]\n  timeout: 61m\nenv:\n  B: \"\\0\"\n  A: " + strings.Repeat("é", 16385) + "\ndomains: [a.example.com, example.xn--p1ai]\n",
			[]config.Issue{
				{Path: "/run/command/1", Message: "must be at most 4096 bytes, without a NUL"},
				{Path: "/release/command/0", Message: "must be at most 4096 bytes, without a NUL"},
				{Path: "/env/A", Message: "must be at most 32768 bytes, without a NUL"},
				{Path: "/env/B", Message: "must be at most 32768 bytes, without a NUL"},
				{Path: "/run/healthcheck/path", Message: "must be at most 2048 bytes, start with one slash, and have no space, # or backslash"},
				{Path: "/release/timeout", Message: "must be between 1s and 1h"},
				{Path: "/domains/1", Message: "must end with letters only, as in example.com"},
			},
		},
		"a release timeout too long to be counted is said once": {
			"release:\n  command: [migrate]\n  timeout: " + endless + "\n",
			[]config.Issue{{Path: "/release/timeout", Message: "is too long to be counted"}},
		},
		"a variable declared twice": {
			"env:\n  LOG_LEVEL: info\n  TOKEN: x\nsecrets: [TOKEN, API_KEY]\ndatabases:\n  - { ref: orders-db, env: LOG_LEVEL }\n  - { ref: orders-db, env: API_KEY }\n  - { ref: orders-db, env: URL }\n  - { ref: orders-db, env: URL }\n",
			[]config.Issue{
				{Path: "/secrets/0", Message: "is already declared in env"},
				{Path: "/databases/0/env", Message: "is already declared in env"},
				{Path: "/databases/1/env", Message: "is already declared in secrets"},
				{Path: "/databases/3/env", Message: "is already declared in databases"},
			},
		},
		"a health check longer than the default interval": {
			"  healthcheck:\n    path: /\n    timeout: 5001ms\n",
			[]config.Issue{{Path: "/run/healthcheck/timeout", Message: "must be at most the interval, 5s by default"}},
		},
		"a health check longer than its interval": {
			"  healthcheck:\n    path: /\n    interval: 10s\n    timeout: 1m\n",
			[]config.Issue{{Path: "/run/healthcheck/timeout", Message: "must be at most the interval, 5s by default"}},
		},
		"an interval below the default timeout": {
			"  healthcheck:\n    path: /\n    interval: 1s\n",
			[]config.Issue{{Path: "/run/healthcheck/interval", Message: "must be at least the timeout, 2s by default"}},
		},
		"an interval below what the agent takes": {
			"  healthcheck:\n    path: /\n    interval: 999ms\n",
			[]config.Issue{{Path: "/run/healthcheck/interval", Message: "must be between 1s and 1m"}},
		},
		"a health check above it": {
			"  healthcheck:\n    path: /\n    interval: 61s\n    timeout: 2m\n    start_period: 601s\n",
			[]config.Issue{
				{Path: "/run/healthcheck/interval", Message: "must be between 1s and 1m"},
				{Path: "/run/healthcheck/timeout", Message: "must be between 100ms and 1m"},
				{Path: "/run/healthcheck/start_period", Message: "must be between 0s and 10m"},
			},
		},
		"a timeout of nothing": {
			"  healthcheck:\n    path: /\n    timeout: 0s\n",
			[]config.Issue{{Path: "/run/healthcheck/timeout", Message: "must be between 100ms and 1m"}},
		},
		"an endless interval and timeout": {
			"  healthcheck:\n    path: /\n    interval: " + endless + "\n    timeout: " + endless + "\n",
			[]config.Issue{
				{Path: "/run/healthcheck/interval", Message: "is too long to be counted"},
				{Path: "/run/healthcheck/timeout", Message: "is too long to be counted"},
			},
		},
		"two replicas on one volume": {
			"scale:\n  replicas: 2\nvolumes:\n  - name: uploads\n    path: /app/uploads\n",
			[]config.Issue{{Path: "/scale/replicas", Message: "must be 1 with volumes: two containers writing the same files would corrupt them"}},
		},
		"replicas written as a float": {
			"scale:\n  replicas: 1e2\nvolumes:\n  - name: uploads\n    path: /app/uploads\n",
			[]config.Issue{{Path: "/scale/replicas", Message: "must be 1 with volumes: two containers writing the same files would corrupt them"}},
		},
		"a rolling strategy with a volume": {
			"deploy:\n  strategy: rolling\nvolumes:\n  - name: data\n    path: /data\n",
			[]config.Issue{{Path: "/deploy/strategy", Message: "must be recreate with volumes: two releases writing the same files would corrupt them"}},
		},
		"two volumes with one name": {
			"volumes:\n  - name: data\n    path: /data\n  - name: data\n    path: /cache\n",
			[]config.Issue{{Path: "/volumes/1/name", Message: "is already the name of another volume"}},
		},
		"two volumes at one path": {
			"volumes:\n  - name: data\n    path: /data\n  - name: cache\n    path: //data/./\n",
			[]config.Issue{{Path: "/volumes/1/path", Message: "is already mounted"}},
		},
		"a volume too small, and one too large": {
			"volumes:\n  - name: data\n    path: /data\n    size: 63Mi\n  - name: cache\n    path: /cache\n    size: 17Ti\n",
			[]config.Issue{
				{Path: "/volumes/0/size", Message: "must be between 64Mi and 16Ti"},
				{Path: "/volumes/1/size", Message: "must be between 64Mi and 16Ti"},
			},
		},
		"a path the agent refuses, written otherwise": {
			"volumes:\n  - name: data\n    path: //proc/app\n  - name: cache\n    path: /./\n  - name: dots\n    path: /a..b\n",
			[]config.Issue{
				{Path: "/volumes/0/path", Message: "must be outside /proc, /sys, /dev, /etc, /run and /var/run"},
				{Path: "/volumes/1/path", Message: "must be outside /proc, /sys, /dev, /etc, /run and /var/run"},
				{Path: "/volumes/2/path", Message: "must be outside /proc, /sys, /dev, /etc, /run and /var/run"},
			},
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			_, err := config.Load([]byte(valueDocument + test.extra))
			var verr *config.ValidationError
			if !errors.As(err, &verr) {
				t.Fatalf("Load() error = %v, want *ValidationError", err)
			}
			if !reflect.DeepEqual(verr.Issues, test.want) {
				t.Fatalf("issues = %v, want %v", verr.Issues, test.want)
			}
		})
	}
	for name, extra := range map[string]string{
		"no resources":                      "",
		"smallest limits":                   "resources:\n  cpu: 1m\n  memory: '6291456'\n",
		"largest limits":                    "resources:\n  cpu: 256000m\n  memory: 1Ti\n",
		"a month of drain":                  "deploy:\n  drain_timeout: 720h\n",
		"one writer":                        "scale:\n  replicas: 1.0\nvolumes:\n  - name: uploads\n    path: /app/uploads\n",
		"volumes apart":                     "volumes:\n  - name: data\n    path: /data\n  - name: tmp\n    path: /tmp\n  - name: runner\n    path: /runner\ndeploy:\n  strategy: recreate\n",
		"one database, two names":           "env: { A: '1' }\nsecrets: [B]\ndatabases:\n  - { ref: orders-db, env: C }\n  - { ref: orders-db, env: D }\n",
		"a timeout as long as the interval": "  healthcheck:\n    path: /\n    interval: 1m\n    timeout: 60s\n",
		"the shortest health check":         "  healthcheck:\n    path: /\n    interval: 1s\n    timeout: 100ms\n    start_period: 0s\n",
		"the longest start period":          "  healthcheck:\n    path: /\n    start_period: 10m\n",
		"the default timeout":               "  healthcheck:\n    path: /\n    interval: 2s\n",
		"the default interval":              "  healthcheck:\n    path: /\n    timeout: 5s\n",
		"no volume":                         "scale:\n  replicas: 3\nvolumes: []\n",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if _, err := config.Load([]byte(valueDocument + extra)); err != nil {
				t.Fatalf("Load() error = %v", err)
			}
		})
	}
}

// What a build takes (issue #728): the schema's path rules let through more than the agent does.
func TestABuildTheAgentWouldRefuse(t *testing.T) {
	t.Parallel()
	const path = "must be at most 255 characters, in parts of letters, digits and . _ @ + -, none of which starts with a dot"
	tests := map[string]struct {
		build string
		want  []config.Issue
	}{
		"hidden parts": {"  context: .docker/api\n  dockerfile: api/.hidden/Dockerfile\n", []config.Issue{
			{Path: "/build/context", Message: path}, {Path: "/build/dockerfile", Message: path},
		}},
		"a space and a letter outside ASCII": {"  context: my app\n  dockerfile: déploiement/Dockerfile\n", []config.Issue{
			{Path: "/build/context", Message: path}, {Path: "/build/dockerfile", Message: path},
		}},
		"256 characters": {"  context: " + strings.Repeat("a/", 127) + "aa\n", []config.Issue{{Path: "/build/context", Message: path}}},
		"a value of too many bytes": {
			"  args:\n    LABEL: " + strings.Repeat("é", 2049) + "\n",
			[]config.Issue{
				{Path: "/build/args/LABEL", Message: "must be at most 4096 bytes, without a NUL"},
			},
		},
		"255 characters, with parts the control plane drops": {"  context: ./" + strings.Repeat("a/", 126) + "a\n  dockerfile: .//Dockerfile.prod\n", nil},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			_, err := config.Load([]byte(strings.Replace(valueDocument, "  type: dockerfile\n", "  type: dockerfile\n"+test.build, 1)))
			var invalid *config.ValidationError
			if errors.As(err, &invalid) != (test.want != nil) {
				t.Fatalf("Load: %v", err)
			}
			if test.want != nil && !reflect.DeepEqual(invalid.Issues, test.want) {
				t.Fatalf("got %v, want %v", invalid.Issues, test.want)
			}
		})
	}
}

func TestAmountsAreReadAsShipkeepYmlWritesThem(t *testing.T) {
	t.Parallel()
	for text, want := range map[string]int64{"0.5": 500, "500m": 500, "2": 2000, "1.001": 1001, "0.29": 290, "4.0350": 4035, "0.001": 1} {
		if got, ok := config.CPUMillis(text); !ok || got != want {
			t.Errorf("CPUMillis(%q) = %d, %t", text, got, ok)
		}
	}
	for text, want := range map[string]int64{"1Gi": 1 << 30, "512Mi": 512 << 20, "2G": 2e9, "42": 42} {
		if got, ok := config.SizeBytes(text); !ok || got != want {
			t.Errorf("SizeBytes(%q) = %d, %t", text, got, ok)
		}
	}
	for _, text := range []string{"", "0", "-1", "lots", "1.5Gi", "1gi", "0.0001", "1.0005", "2.", strings.Repeat("9", 400)} {
		if got, ok := config.SizeBytes(text); ok {
			t.Errorf("SizeBytes(%q) = %d", text, got)
		}
		if got, ok := config.CPUMillis(text); ok {
			t.Errorf("CPUMillis(%q) = %d", text, got)
		}
	}
}
