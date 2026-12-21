# Built by real_samples_test.go: a step reaches no private address, the server's own included (#849).
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
ARG ALLOWED
ARG REFUSED
# What the server serves to everyone, by its name: the step has a network, so what stops the rest is not its absence.
RUN wget -q -T 20 -O /dev/null "$ALLOWED" && echo "answered $ALLOWED"
# At once: slirp4netns leaves a refused connection without an answer, so that each lasts its whole timeout.
RUN for url in $REFUSED; do echo "tried $url: $(wget -q -T 5 -O - "$url" 2>&1)" & done; wait
USER nobody
