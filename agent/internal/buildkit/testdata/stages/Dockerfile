# Built by real_buildkit_test.go from this repository at its commit: one image per stage, and only
# the stage asked for is built.
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 AS base
USER nobody

FROM base AS api
RUN echo "built the stage api"

FROM base AS Console
RUN echo "built the stage console"
