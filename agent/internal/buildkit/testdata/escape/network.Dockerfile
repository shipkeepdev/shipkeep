# Built by real_samples_test.go: a step on the host's network is refused (#215).
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
RUN --network=host echo "reached" "the host"
USER nobody
