//go:build integration

package actions

// A restore test (ADR 0038, section 7) against Docker, the official PostgreSQL and a real S3-compatible
// storage: a backup comes back in a container that nothing reaches, on a volume that goes without a
// confirmation, and nothing is left of it. Run with the other real Docker tests.

import (
	"bytes"
	"io"
	"log/slog"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"

	"filippo.io/age"

	"github.com/shipkeepdev/shipkeep/agent/internal/docker"
	"github.com/shipkeepdev/shipkeep/agent/internal/intentlock"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer"
	"github.com/shipkeepdev/shipkeep/agent/internal/transfer/s3test"
	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

func TestRealRestoreTestLeavesNothing(t *testing.T) {
	const major = "18"
	control := s3test.New(t, "shipkeep/it-scratch.age")
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	probe, logs := newRealAgent(t, nil), &bytes.Buffer{}
	said := io.MultiWriter(logs, os.Stderr)
	archiver := &copier{control: control, logs: said, midway: &midway{Client: transfer.New(control, slog.New(slog.NewTextHandler(said, nil)), netip.MustParsePrefix("127.0.0.0/8"))}}
	handlers := DockerHandlers(probe.engine, acceptAll{}, probe.store, WithDatabases(DockerExec(probe.engine)), WithBackups(archiver), WithIntentLocks(&intentlock.Locks{}))
	agent := newRealAgent(t, map[string]Handler{"configure_database": handlers["configure_database"], "dump_database": handlers["dump_database"], "restore_database": handlers["restore_database"]})

	const source, scratch, volume = "sk-it-kept-r1-0", "sk-it-test", "sk-it-test-data"
	agent.forget([]string{scratch}, []string{volume})
	kept := agent.createDatabase(major, source, "kept.it.shop.internal")
	agent.must("start", itStart(kept), time.Minute)
	configure := func(name string) {
		t.Helper()
		agent.must("configure", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_ConfigureDatabase{ConfigureDatabase: &agentv1.ConfigureDatabase{
			Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: name, Database: "app", Logins: logins("app", dbPassword1),
		}}}, 3*time.Minute)
	}
	configure(source)
	agent.insideDatabase(t.Context(), kept, commands([]string{"-U", "app", "-d", "app"}, applicationData...)...)
	// The application gave its database settings that stop everything else.
	ask := func(id, query string) string {
		t.Helper()
		return agent.insideDatabase(t.Context(), id, commands([]string{"-d", "app"}, "SET ROLE NONE", "SET statement_timeout = 0", query)...)
	}
	// A partition is a table as well; a temporary one and a view are none.
	agent.insideDatabase(t.Context(), kept, commands([]string{"-U", "app", "-d", "app"},
		"SET statement_timeout = 0", "CREATE TABLE parted(day date) PARTITION BY RANGE (day)", "CREATE TABLE parted_1 PARTITION OF parted DEFAULT", "CREATE VIEW seen AS SELECT 1", "CREATE TEMPORARY TABLE gone(x int)")...)

	control.Start()
	line := "shipkeep-backup 1 019d0000-0000-7000-8000-0000000000b1 postgresql-" + major + " " + dumpNonce
	dumped := agent.must("dump", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_DumpDatabase{DumpDatabase: &agentv1.DumpDatabase{
		Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: source, Database: "app",
		S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Recipient: identity.Recipient().String(), PartSizeBytes: 16 << 20, FirstLine: line},
	}}}, 5*time.Minute).GetResult().GetTransfer()
	control.Complete(dumped.GetParts(), int64(dumped.GetSizeBytes())) //nolint:gosec // an archive's size
	tables := ask(kept, "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')")
	if dumped.Tables == nil || tables != itoa(dumped.GetTables()) || dumped.GetTables() < 6 {
		t.Fatalf("the dump counts %d tables, PostgreSQL %s", dumped.GetTables(), tables)
	}

	remove := func(name string) *agentv1.ActionUpdate {
		return agent.send(&agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: name}}}, time.Minute)
	}
	// Asked before anything is made, as the control plane does: an agent that knows no scratch volume
	// refuses it.
	if update := remove(volume); !succeeded(update) {
		t.Fatalf("a scratch volume that does not exist: %v", update)
	}
	agent.must("scratch volume", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_EnsureVolume{EnsureVolume: &agentv1.EnsureVolume{Name: volume, Scratch: true}}}, time.Minute)
	// Docker makes no other volume of that name, nor changes the labels of this one.
	for _, labels := range []string{`{"sk.managed":"true"}`, `{"sk.managed":"true","sk.scratch":"false"}`} {
		if err := agent.dockerPost(t.Context(), "/volumes/create", `{"Name":"`+volume+`","Labels":`+labels+`}`); err != nil {
			t.Logf("docker refuses: %v", err)
		}
	}
	if marked, err := agent.engine.Volume(t.Context(), volume); err != nil || !isScratch(marked.Labels) {
		t.Fatalf("the mark was taken away: %v, %v", marked, err)
	}

	version := postgresImages[major]
	spec := &agentv1.ContainerSpec{
		Name: scratch, ImageRef: version.image, Scratch: true, ShmBytes: 128 << 20,
		DatabaseEngine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL,
		Env:            []*agentv1.EnvVar{{Name: "POSTGRES_PASSWORD_FILE", Value: "/proc/sys/kernel/random/uuid"}, {Name: "POSTGRES_DB", Value: "app"}},
		Mounts:         []*agentv1.Mount{{ContainerPath: version.data, Source: &agentv1.Mount_VolumeName{VolumeName: volume}}},
		Resources:      &agentv1.Resources{CpuMillis: 1000, MemoryBytes: 512 << 20},
		RestartPolicy:  &agentv1.RestartPolicy{Mode: agentv1.RestartPolicy_MODE_NEVER},
	}
	id := agent.must("create", itCreate(spec), time.Minute).GetResult().GetContainerId()
	agent.must("start", itStart(id), time.Minute)
	configure(scratch)
	archiver.size = int64(dumped.GetSizeBytes()) //nolint:gosec // an archive's size
	restored := agent.must("restore", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RestoreDatabase{RestoreDatabase: &agentv1.RestoreDatabase{
		Engine: agentv1.DatabaseEngine_DATABASE_ENGINE_POSTGRESQL, ContainerId: scratch, Database: "app", ExpectedSizeBytes: dumped.GetSizeBytes(), ExpectedSha256: dumped.GetSha256(),
		S3Target: &agentv1.S3Target{EndpointHost: control.Host(), ObjectKey: control.Key, Identity: identity.String(), PartSizeBytes: 16 << 20, FirstLine: line},
	}}}, 5*time.Minute).GetResult().GetTransfer()
	if restored.Tables == nil || restored.GetTables() != dumped.GetTables() {
		t.Errorf("%d tables came back of %d", restored.GetTables(), dumped.GetTables())
	}

	// Nothing has an address for it, and it has none for anything: the loopback is all it sees.
	if view := agent.inspect(id); view.HostConfig.NetworkMode != "none" {
		t.Errorf("its network is %q", view.HostConfig.NetworkMode)
	}
	if interfaces := ask(id, "SELECT string_agg(DISTINCT split_part(btrim(l), ':', 1), ',') FROM regexp_split_to_table(pg_read_file('/proc/net/dev', 0, 4096, true), E'\\n') l WHERE l LIKE '%:%'"); interfaces != "lo" {
		t.Errorf("it has the interfaces %s", interfaces)
	}

	// The database's own volume never goes this way, and no application gets the scratch one.
	if update := remove(source + "-data"); update.GetError() != refusedScratch {
		t.Errorf("a volume with data: %v", update)
	}
	intruder := whoamiSpec("sk-it-intruder", "1")
	intruder.Mounts = []*agentv1.Mount{{ContainerPath: "/data", Source: &agentv1.Mount_VolumeName{VolumeName: volume}}}
	agent.forget([]string{intruder.GetName()}, nil)
	if update := agent.send(itCreate(intruder), time.Minute); update.GetError() != refusedScratch {
		t.Errorf("an application on the scratch volume: %v", update)
	}
	if facts := ask(kept, "SELECT count(*) FROM public.rows"); facts != "60000" {
		t.Errorf("the database it comes from: %s", facts)
	}

	// While the container is there, Docker keeps the volume.
	if update := remove(volume); update.GetError() != "a container on the server still uses the volume" {
		t.Errorf("a volume in use: %v", update)
	}
	agent.must("stop", itStop(scratch), time.Minute)
	agent.must("remove", itRemove(scratch), time.Minute)
	agent.must("erase", &agentv1.ActionRequest{Action: &agentv1.ActionRequest_RemoveVolume{RemoveVolume: &agentv1.RemoveVolume{Name: volume}}}, time.Minute)
	if _, err := agent.engine.Volume(t.Context(), volume); err == nil || !strings.Contains(err.Error(), docker.ErrNotFound.Error()) {
		t.Errorf("the volume is still there: %v", err)
	}
	if strings.Contains(logs.String(), dumpNonce) || strings.Contains(logs.String(), identity.String()) {
		t.Error("a secret in the agent's log")
	}
}

func itoa(n uint32) string { return strings.TrimLeft(fourDigits(int(n)), "0") }
