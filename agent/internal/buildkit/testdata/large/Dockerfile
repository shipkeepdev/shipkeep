# Writes far more than the disk it is built on has left: the agent stops it on its way
# (agent/internal/builddisk/real_builddisk_test.go, ADR 0030).
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
RUN dd if=/dev/zero of=/large bs=1M count=100000
USER nobody
