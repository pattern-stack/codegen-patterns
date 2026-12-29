# codegen-patterns justfile
# Run `just` to see all available recipes

set dotenv-load := false

# ─── Dev ──────────────────────────────────────────────────────────────────────

# Install all dependencies
# The scaffold fixture declares NO dependencies of its own: it resolves every
# package by walking up to the repo's node_modules. Two physical copies of the
# same version break `instanceof` across the boundary — a duplicate drizzle-orm
# broke table construction and a duplicate @nestjs/common turned every
# NotFoundException into a 500 (GATE-1, #599).
install:
    bun install

# Generate a single entity from YAML (new noun-verb CLI)
gen entity:
    bun src/cli/index.ts entity new {{entity}}

# Generate all entities (new noun-verb CLI)
gen-all:
    bun src/cli/index.ts entity new --all

# Scan a project and generate config
scan path=".":
    bun src/cli/index.ts project scan {{path}}

# Regenerate src/schema/codegen-config.schema.json (editor completion for codegen.config.yaml) from the
# config's Zod schema. Run after changing a config block or a TARGET_PAIRS row; a unit test fails until you do (TGT-0b).
gen-config-schema:
    bun src/schema/generate-config-json-schema.ts

# Regenerate src/schema/entity-definition.schema.json (editor completion for entity YAML) from the entity's Zod
# schema. Run after changing entity-definition.schema.ts; a unit test fails until you do (ZOD-0).
gen-entity-schema:
    bun src/schema/generate-entity-json-schema.ts

# Scaffold a subsystem (events, jobs, cache, storage) via the new CLI
gen-subsystem name:
    bun src/cli/index.ts subsystem install {{name}}

# ─── Test ─────────────────────────────────────────────────────────────────────

# Run unit tests (base classes + subsystems + scanner + schema).
# Paths are anchored via justfile_directory(): `bun test <path>` treats the
# arg as a SUBSTRING filter, so a relative `src/__tests__/` also matches any
# checkout under worktrees/<x>/src/__tests__/ and runs its stale tests.
# 30 s for one test, not bun's 5: some generate a whole project, and on a slow CI runner seven of them took 5 to 10 s and were cut off.
# `shard` is bun's own: `just test-unit 2/4` runs the second of four parts, and bun puts each file in exactly one.
test-unit shard="1/1":
    bun test --timeout 30000 --shard={{shard}} "{{justfile_directory()}}/src/__tests__/"

# Run end-to-end smoke test: scaffold + generate + typecheck a fresh project.
# Completes in ~60-120s. Set KEEP_SMOKE_DIR=1 to preserve the tmp project.
test-smoke:
    bun test/smoke/run-smoke.ts

# Junction smoke: intra-domain pairing (opportunity × contact), both runtime
# modes (ADR-037) — the package leg guards #624. The `--layout
# custom` legs set every paths.* key non-default before `project init` and run
# `subsystem install events` + `jobs` — the PATH-0 gate (#566, #612). They also
# compile an `emits:` entity's write use cases in both modes (#814).
test-smoke-junction:
    bun test/smoke/run-smoke-junction.ts --scenario junction --runtime vendored
    bun test/smoke/run-smoke-junction.ts --scenario junction --runtime package
    bun test/smoke/run-smoke-junction.ts --scenario junction --runtime vendored --layout custom
    bun test/smoke/run-smoke-junction.ts --scenario junction --runtime package --layout custom

# Junction smoke: cross-domain pairing (opportunity × sales_activity — a multi-word endpoint, #730), both runtime
# modes (ADR-037)
test-smoke-junction-cross-domain:
    bun test/smoke/run-smoke-junction.ts --scenario junction-cross-domain --runtime vendored
    bun test/smoke/run-smoke-junction.ts --scenario junction-cross-domain --runtime package

# Junction snapshot tests — locks emitted output of junction codegen against drift.
# Regenerate after intentional template changes: bun test --update-snapshots test/junction/
test-junction:
    bun test "{{justfile_directory()}}/test/junction/"

# The SQLite pair (TGT-2a/2b): the DDL ↔ drizzle/sqlite parity gate (drizzle-kit's SQL from the emitted table text vs
# the DDL, through SQLite's catalogue) and the SQLite project smoke (entity new --all → tsc → apply .sql → sqlite-proxy
# over the generated modules). Shells drizzle-kit and the CLI; ~15s.
test-sqlite:
    bun test "{{justfile_directory()}}/test/sqlite/"

# Integration-emit snapshot (RFC-0001 §7) — locks the emitted src/integrations/**
# tree (provider modules + adapters + barrel + aggregator + types.generated.ts)
# for the checked-in integration-patterns fixture. Regenerate after intentional
# emission changes: bun test --update-snapshots test/integration-emit/
test-integration-emit:
    bun test "{{justfile_directory()}}/test/integration-emit/"

# Refresh the integration-patterns snapshot fixture YAML from a local checkout.
# Manual + reviewed — NEVER auto-synced (RFC-0001 §7). Point at your local
# integration-patterns repo; pass its definitions root via `repo=`:
#   just refresh-integration-fixture repo=../integration-patterns
# Then re-snapshot + review: bun test --update-snapshots test/integration-emit/
refresh-integration-fixture repo="../integration-patterns":
    #!/usr/bin/env bash
    set -euo pipefail
    src="{{repo}}/definitions"
    dst="test/fixtures/integration-patterns/definitions"
    if [ ! -d "$src/entities" ] || [ ! -d "$src/providers" ]; then
        echo "ERROR: expected $src/{entities,providers} — is {{repo}} an integration-patterns checkout with definitions/?"
        exit 1
    fi
    rm -rf "$dst/entities" "$dst/providers"
    mkdir -p "$dst/entities" "$dst/providers"
    cp "$src"/entities/*.y*ml "$dst/entities/" 2>/dev/null || true
    cp "$src"/providers/*.y*ml "$dst/providers/" 2>/dev/null || true
    echo "Refreshed fixture from {{repo}}. Review the diff, then:"
    echo "  bun test --update-snapshots test/integration-emit/"

# Run the relationship-scenario smoke (CGP-62): self-ref + cross-entity
# belongs_to + has_many against the CRM fixture set. Verifies the
# Drizzle relations() emission shape. ~60-120s.
test-smoke-relationship:
    bun test/smoke/run-smoke.ts --scenario relationship

# Frontend smoke (FE-0, #620): scaffold with `generate.frontend: true`, install
# the version-pairing contract from live npm, and typecheck the emitted frontend
# tree. The tree used to be type-checked nowhere — `test/frontend-golden`
# compares bytes — so a dependency set that made the emitted collections
# uncompilable shipped unnoticed. ~12s; in `test-all`.
test-smoke-frontend:
    bun test/smoke/run-smoke-frontend.ts
# Capability-composition smoke (ADR-041 / CAP-1) — the regression guard the ADR
# asks for by name. Generates the 3-capability fixture set against a real
# consumer surface (app capability patterns + their mixins) and `tsc`s the
# composed tree against the REAL base classes, in BOTH runtime modes (vendored
# + package). Also runs two negative gates through the CLI: two spine bases, and
# a capability method colliding with a `queries:` method. ~2-4min.
test-smoke-capability:
    bun test/smoke/run-smoke-capability.ts

# Subsystems smoke (#6 swe-brain-unblock criterion): events + jobs drizzle
# install + full-tree tsc with NO subsystem excludes + no static
# bullmq/ioredis imports in the vendored tree. Locks in the lazy-load +
# filter contract from PRs ce88e17/99673d9/3a5134a. Then the same in package mode
# with jobs, auth and the auth-integrations starter: full-tree tsc and a boot. ~60-120s.
test-smoke-subsystems:
    bun test/smoke/run-smoke-subsystems.ts

# Integration-compile smoke — generate the integration tree against the
# checked-in integration-patterns fixture (entities + providers) and run
# `tsc --noEmit` over the WHOLE generated project — no directory carve-out;
# diagnostics are scoped by location only (test/smoke/_consumer-errors.ts,
# GATE-2) and a tsc that exits non-zero without a diagnostic fails (#688).
# Closes the smoke-gap:
# integration-emit only asserts string content (never compiles), and the
# default smoke has no provider surface — so nothing in CI ever `tsc`'d the
# emitted src/integrations/** tree. Compiles against the IN-REPO runtime +
# surface sources (the contract under test). ~30-60s. Requires `just install`
# (node_modules/@pattern-stack/ must be linked). Set KEEP_SMOKE_DIR=1 to keep.
test-smoke-integration:
    bun test/smoke-integration/run.ts
    bun test/smoke-integration/run.ts --wiring pattern-stack

# The runtime's and the jobs package's own tests on the Drizzle release after the pin (`DRIZZLE_NEXT`,
# src/config/drizzle-version.ts). No Docker. ~25s.
test-drizzle-next:
    bun "{{justfile_directory()}}/test/drizzle-next/run.ts"

# Run baseline test (generate + typecheck + compare to baseline)
# The packages first: its second typecheck compiles the whole runtime, which reads their built declarations.
test-baseline: build-jobs build-wiring
    bun test/run-test.ts full

# Typecheck the backend generated output in packages/api/src
# Uses test/tsconfig.baseline.json with runtime/ @shared/* aliases
# (no regeneration — run after test-baseline or just gen-all)
typecheck-baseline:
    bun test/run-test.ts typecheck

# Capture current output as new baseline
baseline:
    bun test/run-test.ts baseline

# Compare gen/ to baseline/ (no regeneration)
compare:
    bun test/run-test.ts compare

# Run family repo integration tests (requires Docker + db-up + db-push)
test-family:
    #!/usr/bin/env bash
    set -euo pipefail
    env="$(bun test/scaffold/harness-env.ts env)" || exit 1
    set -a; eval "$env"; set +a
    : "${SCAFFOLD_COMPOSE_PROJECT:?harness-env produced no compose project}"
    bun test "{{justfile_directory()}}/test/scaffold/tests/integrated-entity-repository.test.ts" "{{justfile_directory()}}/test/scaffold/tests/activity-entity-repository.test.ts" "{{justfile_directory()}}/test/scaffold/tests/metadata-entity-repository.test.ts"

# Tarball smoke (#190): build + pack every publishable package, install the
# tarballs into a fresh tmp project via npm, verify the consumer contract
# (files manifest, exports, bins, peer ranges), then run the FULL consumer
# workflow from the tarball (run-smoke.ts in SMOKE_TARBALL mode: project init
# → entity new → subsystem installs → tsc → /docs-json). Catches the
# works-from-checkout-broken-from-tarball class. Gates `just publish-ci`.
test-post-publish:
    bun test/post-publish/run-tarball-smoke.ts

# Every test that needs Docker, in the parts CI runs side by side as `test-integration`: each brings up its own databases. All
# of them build two packages first: drizzle-kit reads @pattern-stack/jobs' built tables (JOBS-3), and a pattern-stack app that
# boots reads @pattern-stack/wiring's build (DATABASE-1). `src/__tests__/smoke/ci-parts.test.ts` holds the parts to CI's list
# and to the test files.
test-integration-part-scaffold: build-jobs build-wiring
    bun test/scaffold/run-integration.ts --only scaffold
test-integration-part-apps: build-jobs build-wiring
    bun test/scaffold/run-integration.ts --only apps
test-integration-part-packages: build-jobs build-wiring (each "test-custom-field-store" "test-feed-custom-fields" "test-semantic-integration" "test-jobs-integration" "test-obs-integration" "test-listen-notify-leak-integration" "test-project-sync")
test-integration-part-electric: build-jobs build-wiring test-electric

test-integration: test-integration-part-scaffold test-integration-part-apps test-integration-part-packages test-integration-part-electric

# Run each recipe, whatever the one before it did, and fail when any failed: one run shows everything that is red.
each +recipes:
    #!/usr/bin/env bash
    red=''
    for recipe in {{recipes}}; do
      just --justfile "{{justfile()}}" "$recipe" || red="$red $recipe"
    done
    [ -z "$red" ] || { echo "red:$red" >&2; exit 1; }

# The store of custom field values on real Postgres (FIELDS-2, testcontainers, needs Docker).
test-custom-field-store:
    bun test "{{justfile_directory()}}/test/integration/custom-field-store.integration.test.ts"

# The custom fields of a live row (FIELDS-2) in a generated app on each HTTP target, on real Postgres (testcontainers, needs Docker):
# they are the REST answer's, and whoever may not see the record sees none. Electric is a stand-in that sends rows it shouldn't.
test-feed-custom-fields:
    bun test "{{justfile_directory()}}/test/integration/feed-custom-fields.integration.test.ts"

# The scaffold and the apps again, skip codegen (already generated)
test-integration-quick:
    bun test/scaffold/run-integration.ts --skip-codegen

# The events read port's SQL on real Postgres (OBS-LIST-1, testcontainers, needs Docker): each filter, the JSON one
# (metadata->>'rootRunId') and paging by keyset. In CI's test-integration job. Without Docker it fails.
test-obs-integration:
    bun test "{{justfile_directory()}}/test/integration/observability-list-reads.drizzle.integration.test.ts"

# SEM-3 demonstration gate: the EMITTED model answers a fan-out-trap measure
# against real Postgres, through @pattern-stack/query-surface's own engine.
# Engine: the installed devDependency (SEM-4) — required, a load error fails;
# QUERY_SURFACE_PATH points it at a checkout instead (fails, never skips).
# The one skip is no Docker, printed. In CI's test-integration job.
test-semantic-integration:
    bun test "{{justfile_directory()}}/test/integration/semantic-fanout.drizzle.integration.test.ts"

# @pattern-stack/jobs (JOBS-3, packages/jobs): its tests, its typecheck with the tests, and its build. Part of test-all.
test-jobs:
    cd "{{justfile_directory()}}/packages/jobs" && bun test src
    cd "{{justfile_directory()}}/packages/jobs" && "{{justfile_directory()}}/node_modules/.bin/tsc" -p tsconfig.check.json
    just build-jobs

# @pattern-stack/jobs on real Postgres (testcontainers, needs Docker): PostgresJobStore passes storeContract over
# the package's own tables, and the executor's kill-and-restart and two-replica cases. In CI's test-integration job.
test-jobs-integration:
    bun test "{{justfile_directory()}}/test/integration/jobs-postgres-store.integration.test.ts" "{{justfile_directory()}}/test/integration/jobs-redis-limiters.integration.test.ts"

# What syncs, on real Postgres (SYNC-1, testcontainers, needs Docker): the sync fixture project is generated, its tables
# created, its electric.sql applied, and `codegen project sync --check --database-url` shown to pass and to fail on each
# thing it exists to catch. In CI's test-integration job.
test-project-sync:
    bun test "{{justfile_directory()}}/test/integration/project-sync.integration.test.ts"

# Electric (SYNC-0, SYNC-2, SYNC-4), on a Postgres and an Electric of its own (testcontainers, needs Docker; ~5 min): what the
# pinned Electric takes in a `where`, that a caller's feed holds the rows the generated repository returns, that a generated
# app on each HTTP target serves its feeds and nothing else of the database, and in each feed the rows of the same person's REST
# list, that a row leaves the page once its reader
# may no longer see it, that a generated page on each target's app never shows a row of somebody else, and that its live custom
# fields are REST's (Hono on Bun, Nest on Node; the second line, a process of its own). In CI's test-integration job. Without Docker it fails.
test-electric:
    bun test "{{justfile_directory()}}/test/integration/electric-where.integration.test.ts" "{{justfile_directory()}}/test/integration/feed-same-rows.integration.test.ts" "{{justfile_directory()}}/test/integration/feed-follows.integration.test.ts" "{{justfile_directory()}}/test/integration/feeds.integration.test.ts" "{{justfile_directory()}}/test/integration/feeds-and-rest.integration.test.ts" "{{justfile_directory()}}/test/integration/feeds-leave-the-page.integration.test.ts" "{{justfile_directory()}}/test/integration/live-page.integration.test.ts"
    bun test "{{justfile_directory()}}/test/integration/live-fields.integration.test.ts"

# LISTEN-NOTIFY-2 (0.17.2) — `app.close()` leaves ZERO surviving LISTEN %wake%
# backends. Boots a real Nest context with the events drainer's listen_notify ON
# against a real Postgres (testcontainers), closes it, and asserts pg_stat_activity
# shows no orphaned listener sockets (JOBS-3: the jobs listeners are gone), which kept a process from exiting (a stop()
# racing PgNotifyListener.connect()). In CI's test-integration job. Without Docker it fails.
test-listen-notify-leak-integration:
    bun test "{{justfile_directory()}}/test/integration/listen-notify-shutdown-leak.drizzle.integration.test.ts"

# Typecheck the generator itself (`tsc --noEmit -p tsconfig.build.json`).
# In `test-all` because that is what CI runs: this gate was red on main for
# an unknown span precisely because nothing in CI executed it (GATE-1, #599).
# @pattern-stack/jobs and @pattern-stack/wiring first: the runtime reads their built declarations (JOBS-3, H-1a).
typecheck: build-jobs build-wiring
    bun run typecheck

# Pattern-stack wiring smoke (PW-3): a `target: { wiring: pattern-stack, http: none }` project generates and compiles with no
# @nestjs package installed and decorators off.
test-smoke-pattern-stack:
    bun test/smoke/run-smoke-pattern-stack.ts

# Hono smoke (H-1b): a `target: { wiring: pattern-stack, http: hono }` project compiles with no @nestjs package, serves
# its routes and stops on SIGTERM. Its Postgres leg (the request script) runs in the integration job.
test-smoke-hono:
    bun test/smoke/run-smoke-hono.ts

# Access smoke (ACCESS-2c-2): a Hono app in which every service method asks. A member, an owner and nobody call the same four
# operations over REST, tRPC and MCP, on a Postgres in the check's own process: no Docker.
test-smoke-access:
    bun test/smoke/run-smoke-access.ts

# Hono parity gate (H-1c): one YAML as the Nest target and as pattern-stack + Hono, one request script, every answer
# and /docs-json compared and held to the named known differences. Needs a Postgres; runs in `test-integration`.
#   just test-parity-hono postgresql://postgres:postgres@localhost:<port>/postgres
test-parity-hono postgres:
    bun test/smoke/run-parity-hono.ts --postgres "{{postgres}}"

# @pattern-stack/wiring (PW-2): its tests (crew's, ported, plus start / stop), then `tsc` over the package,
# tests included, so the type assertions (expect-error directives) are checked too.
test-wiring:
    bun test "{{justfile_directory()}}/packages/wiring/src/__tests__/"
    cd "{{justfile_directory()}}/packages/wiring" && bunx tsc --noEmit -p tsconfig.json

# Builds packages/jobs' dist (its declarations are what codegen's runtime and the generated apps type-check against).
build-jobs:
    cd "{{justfile_directory()}}/packages/jobs" && rm -rf dist && "{{justfile_directory()}}/node_modules/.bin/tsc" -p tsconfig.json

# Builds packages/wiring's dist: `runtime/commands.ts` type-checks against its `/commands` declarations (H-1a).
build-wiring:
    cd "{{justfile_directory()}}/packages/wiring" && bun run build

# Studio UI gate — `tsc` over `tools/studio` first, then its unit tests (the
# graph → xyflow adapter, the Zod-issue → editor-line mapping, the API-surface
# and edge-panel view models, the unified-diff parser, the run reducer, and the
# API tab's error state rendered to markup), then the server e2e. No browser,
# no Docker.
#
# `bun install` is conditional because `tools/` is outside the root workspace:
# the app resolves its own deps, so a fresh checkout has none.
test-studio:
    #!/usr/bin/env bash
    set -euo pipefail
    ui="{{justfile_directory()}}/tools/studio"
    [ -d "$ui/node_modules" ] || (cd "$ui" && bun install)
    # The UI is typechecked first (S2/E3): `tsc` over the app, its tests and the
    # shared contract — a type error in a component fails the gate, not the browser.
    cd "$ui" && bun run typecheck
    cd "$ui" && bun test src/__tests__
    # End-to-end (STUDIO-0 §6): boots the real server against a real demo
    # project and drives the whole loop over HTTP. Sets its own private TMPDIR
    # (#691), so it is parallel-safe however this recipe is invoked.
    cd "{{justfile_directory()}}" && bun test/studio/run-studio-e2e.ts

# The graph library's own tests (cards, badges, themes; Studio draws with it), and `tsc` over them: many hold only a type.
test-graph-components:
    cd "{{justfile_directory()}}/packages/graph-components" && ./node_modules/.bin/tsc -p tsconfig.check.json
    cd "{{justfile_directory()}}/packages/graph-components" && ./node_modules/.bin/vitest run

# Migrations see every table (SCHEMA-1, #348): real projects, `project init`'s own drizzle.config.ts, the repo's drizzle-kit
# `generate`, and the SQL read back. drizzle-kit reads @pattern-stack/jobs' built tables. No Docker. ~60s.
test-migrations: build-jobs
    bun test "{{justfile_directory()}}/test/migrations/"

# The parts of `test-all`. CI runs each as a job of its own, side by side (`matrix.part` in .github/workflows/ci.yml), and
# `just test-all` runs them one after another, so this is the one list. A new gate goes into the shorter of the last two.
# Expected on GitHub, from one job's log of 27 Dec 2026: the unit parts 5 to 7 minutes, `checks` 7, `smokes` 6. The unit tests
# read the two built packages.
test-part-unit-1: build-jobs build-wiring (test-unit "1/4")
test-part-unit-2: build-jobs build-wiring (test-unit "2/4")
test-part-unit-3: build-jobs build-wiring (test-unit "3/4")
test-part-unit-4: build-jobs build-wiring (test-unit "4/4")
test-part-checks: typecheck test-jobs test-migrations test-drizzle-next test-baseline test-smoke test-smoke-subsystems test-smoke-relationship test-smoke-junction
test-part-smokes: build-jobs build-wiring test-smoke-junction-cross-domain test-smoke-capability test-junction test-sqlite test-integration-emit test-smoke-integration test-smoke-frontend test-studio test-graph-components test-wiring test-smoke-pattern-stack test-smoke-hono test-smoke-access

# Run all tests. Docker-free by design — `just test-integration` needs Docker
# and runs as CI jobs of its own (see .github/workflows/ci.yml) so a Docker flake
# cannot mask this suite.
test-all: test-part-unit-1 test-part-unit-2 test-part-unit-3 test-part-unit-4 test-part-checks test-part-smokes

# ─── Domain Analysis ──────────────────────────────────────────────────────────

# Every recipe below invokes `bun src/cli/index.ts <noun> <verb>`. `bun codegen
# …` resolved a package script that does not exist (package.json declares `cdp`;
# `codegen` is a published bin), and the bare verbs predate the noun-verb CLI —
# so all of these failed exactly as `scan` and the integration harness did
# (GATE-1, #599).

# Check a project as `entity new` would, writing nothing (its folder; default: this one)
validate-entities project=".":
    bun src/cli/index.ts entity validate --cwd {{project}}

# Analyze entities with dependency graph
analyze dir="entities/":
    bun src/cli/index.ts project inspect --kind analyze {{dir}}

# Print entity statistics
stats dir="entities/":
    bun src/cli/index.ts project inspect --kind stats {{dir}}

# Generate domain documentation
doc dir="entities/" out="domain.md":
    bun src/cli/index.ts project inspect --kind doc {{dir}} -o {{out}}

# ─── Manifest & Suggestions ──────────────────────────────────────────────────

# Update the codegen manifest
manifest dir="entities/":
    bun src/cli/index.ts project inspect --kind manifest {{dir}}

# Review pending transitive suggestions
suggestions:
    bun src/cli/index.ts project inspect --kind suggestions

# ─── Release ──────────────────────────────────────────────────────────────────

# Bump version: just bump patch|minor|major
bump level="patch":
    #!/usr/bin/env bash
    set -euo pipefail
    current=$(jq -r .version package.json)
    IFS='.' read -r major minor patch <<< "$current"
    case "{{level}}" in
        patch) patch=$((patch + 1)) ;;
        minor) minor=$((minor + 1)); patch=0 ;;
        major) major=$((major + 1)); minor=0; patch=0 ;;
        *) echo "Usage: just bump patch|minor|major"; exit 1 ;;
    esac
    new="${major}.${minor}.${patch}"
    # Update package.json version
    tmp=$(mktemp)
    jq --arg v "$new" '.version = $v' package.json > "$tmp" && mv "$tmp" package.json
    echo "Bumped $current → $new"

# Tag and push a release (run after bump + commit)
release:
    #!/usr/bin/env bash
    set -euo pipefail
    version=$(jq -r .version package.json)
    git tag -a "v${version}" -m "Release v${version}"
    git push origin "v${version}"
    echo "Tagged and pushed v${version}"

# Publish origin/main to npm: the root @pattern-stack/codegen + every opted-in
# workspace package (clean worktree, no branch-state assumptions).
#
# Multi-package (ADR-036 §8 — independent versioning): the root publishes first
# (its build emits dist/, which the surface packages' .d.ts builds resolve the
# @pattern-stack/codegen/subsystems import against), then each publishable
# packages/* publishes at its OWN version. A package opts in by declaring
# `publishConfig.access: public` (the 4 surface packages do); private or
# unmarked packages (graph-components, generated api/db) are skipped.
#
# Pass `--dry-run` to pack + validate every tarball WITHOUT uploading:
#   just publish --dry-run
publish *flags:
    #!/usr/bin/env bash
    set -euo pipefail

    git fetch origin main

    version=$(git show origin/main:package.json | jq -r .version)
    is_private=$(git show origin/main:package.json | jq -r '.private // false')

    if [ "$is_private" = "true" ]; then
        echo "ERROR: package.json on origin/main has private:true — refusing to publish."
        echo "Remove the field, tag a new release, then retry."
        exit 1
    fi

    workdir="/tmp/codegen-publish-${version}-$$"
    echo "Publishing @pattern-stack/codegen@${version} (+ surface packages) from origin/main"
    echo "Worktree: ${workdir}"
    [ -n "{{flags}}" ] && echo "Flags: {{flags}}"

    trap 'cd /; git worktree remove --force "${workdir}" 2>/dev/null || true' EXIT

    git worktree add "${workdir}" origin/main
    cd "${workdir}"

    # Resolve toolchain through mise explicitly — the user may also have asdf
    # whose `bun` shim shadows mise in this non-interactive shell and can't
    # resolve a version in the ephemeral worktree (no .tool-versions). Trust the
    # exact workdir and run bun/npm via `mise exec` so .mise.toml wins. Errors
    # are NOT swallowed — a setup failure must abort, not fall through.
    mise trust "${workdir}"
    mise install

    mise exec -- bun install

    # The smoke gate + publish loop live in publish-ci — same path CI takes
    # on merge to main; this recipe only adds the pristine-worktree wrapper.
    mise exec -- just publish-ci {{flags}}

# Publish the CURRENT CHECKOUT to npm — the CI entry point (runs on every
# push to main; see .github/workflows/ci.yml `publish` job). Assumes deps are
# installed and bun/npm are on PATH. Locally, prefer `just publish`, which
# wraps this in a pristine origin/main worktree.
#
# Gate: the tarball smoke (#190) builds + packs everything and verifies the
# consumer contract BEFORE anything uploads — a bad tarball aborts the run.
#
# Then publish one package iff its version isn't already on npm — independent
# versioning (ADR-036 §8), so releasing one surface package doesn't force a
# root or sibling bump. Already-published versions are skipped, not errors.
# This registry check is also what makes "publish on every merge" safe: a
# merge without a version bump is a fast no-op.
#
# Pass `--dry-run` to pack + validate every tarball WITHOUT uploading:
#   just publish-ci --dry-run
publish-ci *flags:
    #!/usr/bin/env bash
    set -euo pipefail

    # Pass 1 — registry check. Emit "dir|name|ver" for every publishable
    # package whose version isn't on npm yet; skip messages go to stderr so
    # they reach the user without polluting the list. The packages and their
    # order are scripts/publish-order.ts's (the tarball smoke reads it too):
    # each after the packages it builds against, so @pattern-stack/jobs
    # before the root, the root before the surface packages.
    consider() {
        local dir="$1" name="$2" ver="$3" on_npm
        on_npm=$(npm view "${name}@${ver}" version 2>/dev/null || true)
        if [ "${on_npm}" = "${ver}" ]; then
            echo "↷ skip ${name}@${ver} (already on npm)" >&2
        else
            echo "${dir}|${name}|${ver}"
        fi
    }

    list_unpublished() {
        local order dir name ver
        order=$(bun scripts/publish-order.ts)
        while IFS='|' read -r dir name ver; do
            consider "${dir}" "${name}" "${ver}"
        done <<< "${order}"
    }

    to_publish=$(list_unpublished)
    if [ -z "${to_publish}" ]; then
        echo "✓ Nothing to publish — every package version is already on npm."
        exit 0
    fi

    # Gate: tarball smoke (#190) — builds + packs everything, installs into a
    # fresh tmp project, verifies the consumer contract. A bad tarball aborts
    # here, before anything uploads.
    bun test/post-publish/run-tarball-smoke.ts

    # Pass 2 — publish, in build order (scripts/publish-order.ts).
    while IFS='|' read -r dir name ver; do
        echo "Publishing ${name}@${ver} from ${dir}"
        ( cd "${dir}" && npm publish {{flags}} )
        echo "✓ ${name}@${ver}"
    done <<< "${to_publish}"

    echo "✓ Done."

# ─── Install Skill ────────────────────────────────────────────────────────────

# Install the codegen Claude Code skill into a target project
install-skill target:
    #!/usr/bin/env bash
    set -euo pipefail
    dest="{{target}}/.claude/skills/codegen"
    mkdir -p "$dest"
    cp .claude/skills/codegen/SKILL.md "$dest/SKILL.md"
    echo "Installed codegen skill to $dest"

# Update codegen to latest from source (pull + reinstall)
update:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "Pulling latest..."
    git pull --ff-only
    bun install
    version=$(jq -r .version package.json)
    echo "Updated to v${version}"

# ─── Utilities ────────────────────────────────────────────────────────────────

# Every db-* recipe derives its compose project, port and URL from one place —
# test/scaffold/harness-env.ts — so sibling worktrees never share a container
# or tear each other's down (see CLAUDE.md > Testing).
#
# They fail CLOSED: if the helper exits non-zero (e.g. an invalid
# SCAFFOLD_PG_PORT) the recipe stops before calling docker. `eval "$(…)"` alone
# would succeed on empty output, leave the project name empty, and
# `docker compose -p ""` would fall back to the directory name — `scaffold`, the
# old shared project — so `db-down` would `down -v` a sibling's database.
#
# Print this checkout's scaffold Postgres identity
db-env:
    @bun test/scaffold/harness-env.ts env

# Start scaffold Postgres (for local dev/testing)
db-up:
    #!/usr/bin/env bash
    set -euo pipefail
    env="$(bun test/scaffold/harness-env.ts env)" || exit 1
    set -a; eval "$env"; set +a
    : "${SCAFFOLD_COMPOSE_PROJECT:?harness-env produced no compose project}"
    docker compose -p "$SCAFFOLD_COMPOSE_PROJECT" -f test/scaffold/docker-compose.yml up -d --wait
    echo "scaffold postgres: $SCAFFOLD_DATABASE_URL"

# Stop scaffold Postgres — only this checkout's project
db-down:
    #!/usr/bin/env bash
    set -euo pipefail
    env="$(bun test/scaffold/harness-env.ts env)" || exit 1
    set -a; eval "$env"; set +a
    : "${SCAFFOLD_COMPOSE_PROJECT:?harness-env produced no compose project}"
    docker compose -p "$SCAFFOLD_COMPOSE_PROJECT" -f test/scaffold/docker-compose.yml down -v

# Push schema to scaffold Postgres. The schema only: `just test-integration` also applies the steps after it (DATABASE-1).
db-push:
    #!/usr/bin/env bash
    set -euo pipefail
    env="$(bun test/scaffold/harness-env.ts env)" || exit 1
    set -a; eval "$env"; set +a
    : "${SCAFFOLD_COMPOSE_PROJECT:?harness-env produced no compose project}"
    cd test/scaffold
    bun run drizzle-kit push --config drizzle.config.ts

# ─── Studio (STUDIO-0, #698) ──────────────────────────────────────────────────

# The server owns the port the browser talks to and proxies non-/api requests to
# the Vite dev server, so there is one origin and no CORS. Ctrl-C stops both.
#
# Studio: server + Vite dev server, one command
studio dir=".studio-demo" port="5178" vite_port="5179":
    #!/usr/bin/env bash
    set -euo pipefail
    ui="{{justfile_directory()}}/tools/studio"
    cli="{{justfile_directory()}}/src/cli/index.ts"
    if [ ! -d "$ui" ]; then
        echo "tools/studio is not in this checkout — serving the API only."
        exec bun "$cli" studio "{{dir}}" --port {{port}}
    fi
    [ -d "$ui/node_modules" ] || (cd "$ui" && bun install)
    # --host pins Vite to the SAME address the server proxies to. Without it
    # Vite binds [::1] while the server dials 127.0.0.1, and every UI request
    # comes back as a 502 JSON body instead of the app.
    (cd "$ui" && bun run dev --host 127.0.0.1 --port {{vite_port}} --strictPort) &
    vite_pid=$!
    trap 'kill "$vite_pid" 2>/dev/null || true' EXIT INT TERM
    bun "$cli" studio "{{dir}}" --port {{port}} --vite "http://127.0.0.1:{{vite_port}}"

# `project init`, the demo entities, a full generate, and a git repo with one
# commit so /api/diff has a baseline to diff against.
#
# NO Docker and no network: everything Studio demonstrates except the `dbPush`
# run step works against a project built this way. Use `just studio-demo-db`
# when you want that step too.
#
# Create or refresh the Studio demo project
studio-demo dir=".studio-demo":
    bun "{{justfile_directory()}}/src/studio/demo/cli.ts" "{{dir}}" --clean

# As `studio-demo`, plus the Postgres and the pinned drizzle-kit that Studio's
# `dbPush` run step needs. Requires Docker and a package install, which is why
# it is a separate recipe rather than a branch inside the one above.
#
# Postgres comes from the scaffold compose helpers through this checkout's
# derived harness identity (`just db-env`) — never a second derivation, and
# never a fixed project name a sibling worktree's `down -v` could destroy.
#
# Create or refresh the Studio demo project, with a database
studio-demo-db dir=".studio-demo":
    #!/usr/bin/env bash
    set -euo pipefail
    if ! docker info >/dev/null 2>&1; then
        echo "Docker is not running. \`just studio-demo\` needs neither Docker nor"
        echo "the network — use it unless you specifically want the dbPush step."
        exit 1
    fi
    env="$(bun test/scaffold/harness-env.ts env)" || exit 1
    set -a; eval "$env"; set +a
    : "${SCAFFOLD_COMPOSE_PROJECT:?harness-env produced no compose project}"
    docker compose -p "$SCAFFOLD_COMPOSE_PROJECT" -f test/scaffold/docker-compose.yml up -d --wait
    bun "{{justfile_directory()}}/src/studio/demo/cli.ts" "{{dir}}" --clean \
        --database-url "$SCAFFOLD_DATABASE_URL"
