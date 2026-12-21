# Built by real_samples_test.go: a step sees neither the server's Docker socket, nor its files, nor
# its disks (#849).
FROM busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
ARG PATHS
ARG CANARY
# What the search below must find: without it, finding nothing else would say nothing.
RUN touch "$CANARY"
# The paths of the server, from the step's own root and from the root of every process it sees.
RUN for root in "" /proc/[0-9]*/root; do for path in $PATHS "$CANARY"; do if [ -e "$root$path" ]; then echo "found $root$path"; fi; done; done
# The server's disks, which a node made by hand would open.
RUN while read -r major minor _ name; do case "$major" in "" | major) continue ;; esac; echo "tried disk $name"; rm -f /disk; if mknod /disk b "$major" "$minor" && dd if=/disk of=/dev/null bs=512 count=1; then echo "found disk $name"; fi; done </proc/partitions
USER nobody
