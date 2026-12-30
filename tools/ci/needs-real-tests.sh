#!/usr/bin/env bash
# Says whether a change can alter what the tests on real containers, servers and browsers see.
# Usage: needs-real-tests.sh <base> <head>. Prints `true` or `false`.
#
# Those tests take most of the machine time of a pull request. They cannot see a unit test, a page of
# the documentation or the landing page, so a change made only of these does without them. The list
# below names what is safe to leave out: everything else, and any doubt, runs them.
set -euo pipefail

base="$1"
head="$2"

# A Go test with a build constraint can belong to the real tests: it has to have none, before and after.
plain_go_test() {
  local side
  for side in "$base" "$head"; do
    if git cat-file -e "$side:$1" 2>/dev/null && git show "$side:$1" | grep -q '^//go:build\|^// +build'; then
      return 1
    fi
  done
}

invisible() {
  case "$1" in
    # Data the tests read, whatever its extension.
    */testdata/* | */fixtures/* | apps/api/src/testing/*) return 1 ;;
    *.integration.spec.ts | *.server.spec.ts | *.browser.spec.ts) return 1 ;;
    apps/*/src/*.spec.ts | packages/*/src/*.spec.ts) return 0 ;;
    agent/*_test.go | cli/*_test.go | lib/*_test.go) plain_go_test "$1" ;;
    apps/landing/* | tools/landing/*) return 0 ;;
    docs/* | apps/docs/src/content/* | *.md) return 0 ;;
    *) return 1 ;;
  esac
}

# A file that moved counts under both names. An empty change is a doubt.
changed="$(mktemp)"
trap 'rm -f "$changed"' EXIT
git diff --name-only --no-renames -z "$base" "$head" >"$changed"

answer=true
if [ -s "$changed" ]; then
  answer=false
  while IFS= read -r -d '' path; do
    if ! invisible "$path"; then
      answer=true
      break
    fi
  done <"$changed"
fi
echo "$answer"
