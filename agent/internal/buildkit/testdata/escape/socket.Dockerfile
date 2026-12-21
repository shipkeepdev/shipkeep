# Built by real_samples_test.go: a bind mount reads the repository, never the host (#215).
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
RUN --mount=type=bind,source=/var/run/docker.sock,target=/docker.sock echo "reached" "the host"
USER nobody
