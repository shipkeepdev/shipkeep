#!/usr/bin/env bash
# Tests needs-real-tests.sh against changes made in a throwaway repository.
set -euo pipefail

check="$(cd "$(dirname "$0")" && pwd)/needs-real-tests.sh"
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
cd "$repo"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@example.com GIT_COMMITTER_NAME=Ada GIT_COMMITTER_EMAIL=ada@example.com
git init -q -b main

write() {
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "${2:-text}" >"$1"
}
commit() {
  git add -A
  git commit -q --allow-empty -m change
}

write agent/internal/actions/state_test.go 'package actions'
write agent/internal/actions/real_test.go $'//go:build integration\n\npackage actions'
write agent/internal/actions/state.go 'package actions'
write apps/api/src/a.ts
write docs/SPEC.md
commit
base="$(git rev-parse HEAD)"

# expect <true|false> <what it is> <path[=content]>...: the answer for a change of these files.
expect() {
  local wanted="$1" name="$2" file answer
  shift 2
  git reset -q --hard "$base"
  git clean -qfd
  for file in "$@"; do
    case "$file" in
      -*) git rm -q "${file#-}" ;;
      *=*) write "${file%%=*}" "${file#*=}" ;;
      *) write "$file" changed ;;
    esac
  done
  commit
  answer="$("$check" "$base" HEAD)"
  if [ "$answer" != "$wanted" ]; then
    echo "$name: expected $wanted, got $answer" >&2
    exit 1
  fi
}

expect false 'a unit test of the API' apps/api/src/modules/backups/domain/schedule.spec.ts
expect false 'a unit test of the web app' apps/web/src/app/delivery/panel.spec.ts
expect false 'a unit test of a package' packages/domain/src/lib/line-diff.spec.ts
expect false 'a unit test in Go' 'agent/internal/actions/state_test.go=package actions // changed'
expect false 'a new unit test in Go' 'cli/internal/commands/new_test.go=package commands'
expect false 'a unit test removed' -agent/internal/actions/state_test.go
expect false 'the documentation' docs/SPEC.md README.md apps/api/README.md docs/assets/demo.webp apps/docs/src/content/docs/start/install.mdx
expect false 'the landing page' apps/landing/contribute/board.js apps/landing/api/community.mjs tools/landing/community.test.mjs
expect false 'names with spaces and quotes' "docs/a file's \"name\".md"

expect true 'nothing'
expect true 'code of the API' apps/api/src/a.ts
expect true 'code of the agent' 'agent/internal/actions/state.go=package actions // changed'
expect true 'code beside its unit test' apps/api/src/a.ts apps/api/src/a.spec.ts
expect true 'an integration test' apps/api/src/a.integration.spec.ts
expect true 'a test on a real server' apps/api/src/a.server.spec.ts
expect true 'a browser test' apps/api/src/a.browser.spec.ts
expect true 'a helper of the tests' apps/api/src/testing/postgres-image.ts apps/api/src/testing/postgres-image.spec.ts
expect true 'a test in Go with a build constraint' $'agent/internal/actions/real_test.go=//go:build integration\n\npackage actions // changed'
expect true 'a constraint added' $'agent/internal/actions/state_test.go=//go:build integration\n\npackage actions'
expect true 'a constraint removed' 'agent/internal/actions/real_test.go=package actions'
expect true 'a real test removed' -agent/internal/actions/real_test.go
expect true 'a page the tests read' agent/internal/buildkit/testdata/site/README.md
expect true 'a fixture' packages/config-schema/fixtures/valid/a.md
expect true 'a workflow' .github/workflows/ci.yml
expect true 'the installer' deploy/install.sh
expect true 'a dependency' agent/go.mod
expect true 'a specification out of the sources' tools/a.spec.ts
expect true 'code hidden behind a directory of documents' apps/docs/src/main.ts

# A file of the code that becomes a document counts under its old name too.
git reset -q --hard "$base"
git mv apps/api/src/a.ts docs/a.md
commit
[ "$("$check" "$base" HEAD)" = true ] || { echo 'code moved to the documentation: expected true' >&2; exit 1; }

# A revision that cannot be read is an error, never an answer.
if "$check" 0000000000000000000000000000000000000000 HEAD >answer 2>/dev/null; then
  echo 'an unknown base was accepted' >&2
  exit 1
fi
[ ! -s answer ] || { echo 'an unknown base had an answer' >&2; exit 1; }

echo 'needs-real-tests.sh: every case passed'
