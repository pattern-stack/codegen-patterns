#!/usr/bin/env bun
/**
 * Integration test orchestrator.
 *
 * Single command that: starts Docker Postgres, runs its legs, and tears down.
 *   scaffold   generates into the repo root, pushes the schema, runs test/scaffold/tests/
 *   apps       pattern-stack, Hono and the Hono parity gate: each generates a project of its own, on databases of its own
 *
 * Usage:
 *   bun test/scaffold/run-integration.ts          # full run
 *   bun test/scaffold/run-integration.ts --only apps     # one leg
 *   bun test/scaffold/run-integration.ts --skip-codegen  # skip codegen + push (already done)
 *   bun test/scaffold/run-integration.ts --no-teardown   # keep Postgres running after tests
 */
import { $ } from 'bun';
import { composeProjectName, scaffoldEnv } from './harness-env';
import { LEGS, type Leg } from './integration-legs';
import { grantEverything } from '../_grant-everything';

const REPO_ROOT = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const SCAFFOLD_DIR = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

// Per-checkout identity. Several agents run gates concurrently in sibling
// worktrees; without this the Compose project name is `scaffold` in all of
// them, so `up` joins someone else's container and `down -v` destroys it
// mid-run. `-p` is passed explicitly on every compose call rather than relying
// on the env var, so teardown can only ever touch what this run created.
const COMPOSE_PROJECT = composeProjectName();
const ENV = scaffoldEnv();

// Every child — drizzle-kit, the codegen CLI, the test runner — resolves its
// URL through `scaffoldDatabaseUrl()` (SCAFFOLD_DATABASE_URL), and the compose
// file reads SCAFFOLD_PG_PORT. An ambient DATABASE_URL is never consulted.
Object.assign(process.env, ENV);

const argv = process.argv.slice(2);
const args = new Set(argv);
const noTeardown = args.has('--no-teardown');
const only = args.has('--only') ? argv[argv.indexOf('--only') + 1] : undefined;
if (args.has('--only') && !LEGS.includes(only as Leg)) {
  console.error(`ERROR: --only takes one of ${LEGS.join(', ')}, not ${only ?? 'nothing'}.`);
  process.exit(1);
}
const legs = new Set<Leg>(only === undefined ? LEGS : [only as Leg]);
// The apps generate nothing into the repo root.
const skipCodegen = args.has('--skip-codegen') || !legs.has('scaffold');

function scaffoldTests(): number {
  console.log('==> Running integration tests...');
  const testResult = Bun.spawnSync(
    // Not bun's 5 s: a hook empties every table before each test, 136 of them, and a busy machine needs longer than that.
    ['bun', 'test', '--timeout', '60000', 'test/scaffold/tests/'],
    {
      cwd: REPO_ROOT,
      stdio: ['inherit', 'inherit', 'inherit'],
      env: { ...process.env, ...ENV, SCAFFOLD_INTEGRATION: '1' },
    },
  );
  return testResult.exitCode ?? 1;
}

/** Every one runs, whatever the one before it did: one run shows everything that is red. */
function apps(): number {
  let exitCode = 0;
  // PW-3a: a pattern-stack wiring project (no @nestjs) booted with @pattern-stack/wiring on this Postgres, CRUD through
  // its composed use cases. It uses a database of its own on the same server, so the scaffold's tables are untouched.
  console.log('==> Pattern-stack wiring: compose + CRUD on Postgres...');
  const patternStackResult = Bun.spawnSync(
    ['bun', 'test/smoke/run-smoke-pattern-stack.ts', '--postgres', ENV.SCAFFOLD_DATABASE_URL],
    { cwd: REPO_ROOT, stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, ...ENV } },
  );
  if (patternStackResult.exitCode !== 0) exitCode = patternStackResult.exitCode ?? 1;

  // H-1b: a pattern-stack + Hono project's request script on this Postgres: each status and body as Nest sends it.
  console.log('==> Hono: routes over the commands on Postgres...');
  const honoResult = Bun.spawnSync(
    ['bun', 'test/smoke/run-smoke-hono.ts', '--postgres', ENV.SCAFFOLD_DATABASE_URL],
    { cwd: REPO_ROOT, stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, ...ENV } },
  );
  if (honoResult.exitCode !== 0) exitCode = honoResult.exitCode ?? 1;

  // H-1c: the same YAML as the Nest target and as pattern-stack + Hono, each on a database of its own on this
  // Postgres: every answer and the OpenAPI document compared, held to the named known differences.
  console.log('==> Hono parity: the Nest target and the Hono app, one request script...');
  // A timeout, so a gate that hangs fails the job instead of holding it until the runner's own limit.
  const parityResult = Bun.spawnSync(
    ['bun', 'test/smoke/run-parity-hono.ts', '--postgres', ENV.SCAFFOLD_DATABASE_URL],
    { cwd: REPO_ROOT, stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, ...ENV }, timeout: 15 * 60_000 },
  );
  if (parityResult.exitCode !== 0) exitCode = parityResult.exitCode ?? 1;
  return exitCode;
}

async function run() {
  let exitCode = 0;

  try {
    // 1. Check Docker
    console.log('==> Checking Docker...');
    const dockerCheck = Bun.spawnSync(['docker', 'info', '--format', '{{.ServerVersion}}']);
    if (dockerCheck.exitCode !== 0) {
      console.error('ERROR: Docker is not running. Start Docker and try again.');
      process.exit(1);
    }
    console.log(`    Docker ${new TextDecoder().decode(dockerCheck.stdout).trim()}`);

    // 2. Start Postgres
    console.log('==> Starting Postgres...');
    console.log(`    project ${COMPOSE_PROJECT} · ${ENV.SCAFFOLD_DATABASE_URL}`);
    await $`docker compose -p ${COMPOSE_PROJECT} -f ${SCAFFOLD_DIR}/docker-compose.yml up -d --wait`.quiet();
    console.log('    Postgres ready');

    // 3. Dependencies: the scaffold declares none of its own and resolves
    //    everything from the repo's node_modules (see justfile `install`), so
    //    the app under test and the generated code it loads share one copy of
    //    each package. `just install` is the prerequisite.

    if (!skipCodegen) {
      // 4. Setup codegen config
      console.log('==> Running codegen...');
      const configPath = `${REPO_ROOT}/codegen.config.yaml`;
      const configBackup = `${configPath}.integration-bak`;
      const existingConfig = Bun.file(configPath);
      const hadConfig = await existingConfig.exists();
      if (hadConfig) {
        await Bun.write(configBackup, existingConfig);
      }

      // The scaffold's aliases pin the layout codegen must emit into:
      //   tsconfig.json  @gen/*   -> <repo root>/*
      //   schema.ts               -> @gen/modules/contacts/contact.entity
      // so emit at the repo root (`backend_src: .`) in the flat
      // `modules/<plural>/` layout; the default `backend_src` sent the output
      // to `src/…`, where no alias resolves (GATE-1, #599).
      //
      // `runtime: vendored` selects the `@shared/*` import specifiers in the
      // emitted code, which the scaffold's tsconfig maps onto `runtime/` — the
      // real source. Nothing is vendored into the repo; the only output is
      // `modules/` and `generated/`, both removed in the teardown below.
      await Bun.write(
        configPath,
        [
          'runtime: vendored',
          'generate:',
          '  frontend: false',
          'paths:',
          '  backend_src: .',
          '  generated: generated',
          // REL-1 (#586): the suite now generates a small related SET
          // (account · contact · opportunity + the opportunity×contact
          // junction) so the round-trip test has a graph to traverse.
          '  entities: test/scaffold/entities',
          '',
        ].join('\n'),
      );

      try {
        // Who may do what, into the throwaway config above (ACCESS-2c-1).
        grantEverything(REPO_ROOT);

        // Invoke the CLI entrypoint directly, as every other harness does.
        // `bun codegen …` resolved a package script that does not exist
        // (package.json has `cdp`; `codegen` is a published bin), and the
        // command shape was pre-noun-verb (GATE-1, #599). `--force` is the
        // same flag every other harness passes: the emit target is throwaway
        // output, and without it the CLI's uncommitted-changes guard (which
        // sees this repo's own working tree, since the emit root is the repo
        // root) refuses to write.
        await $`cd ${REPO_ROOT} && bun src/cli/index.ts entity new --all --force`.quiet();

        // Junctions are read from `<project>/junctions` — the CLI's contract,
        // not a configurable path — so the fixtures are staged there and removed
        // in the teardown below alongside `modules/` and `generated/`.
        await $`mkdir -p ${REPO_ROOT}/junctions`.quiet();
        await $`cp ${SCAFFOLD_DIR}/junctions/*.yaml ${REPO_ROOT}/junctions/`.quiet();
        await $`cd ${REPO_ROOT} && bun src/cli/index.ts junction new --all --force`.quiet();
        console.log('    Codegen complete');

        // 5. Push schema
        console.log('==> Pushing schema...');
        // The scaffold's drizzle.config.ts is its own folder's, not the generated project's (the repo root), so the push and
        // the steps after it (DATABASE-1) are two commands here. `--apply` fails when a generated key is not in the database.
        await $`cd ${SCAFFOLD_DIR} && bun run drizzle-kit push --config drizzle.config.ts`.quiet();
        await $`cd ${REPO_ROOT} && bun src/cli/index.ts project database --apply --database-url ${ENV.SCAFFOLD_DATABASE_URL}`.quiet();
        console.log('    Schema pushed, and the steps after it applied');
      } finally {
        // Restore config
        if (hadConfig) {
          const backup = Bun.file(configBackup);
          await Bun.write(configPath, backup);
          await $`rm -f ${configBackup}`.quiet();
        } else {
          await $`rm -f ${configPath}`.quiet();
        }
      }
    } else if (legs.has('scaffold')) {
      console.log('==> Skipping codegen (--skip-codegen)');
    }

    // 6. Run tests
    if (legs.has('scaffold')) exitCode = scaffoldTests();
    if (legs.has('apps')) exitCode = apps() || exitCode;

    if (exitCode === 0) {
      console.log(`\n==> All integration tests passed (${[...legs].join(', ')})`);
    } else {
      console.error('\n==> Some tests failed');
    }
  } finally {
    // 7. Teardown
    if (noTeardown) {
      console.log('==> Skipping teardown (--no-teardown)');
    } else {
      console.log('==> Tearing down Postgres...');
      await $`docker compose -p ${COMPOSE_PROJECT} -f ${SCAFFOLD_DIR}/docker-compose.yml down -v`.quiet();

      // Remove the generated consumer from the repo root. This harness is the
      // only thing that writes there, and leaving it behind poisons OTHER
      // gates: `tsconfig.build.json` includes `src/**/*`, so any stray emission
      // under `src/` turns `bun run typecheck` — and therefore `just test-all`
      // — red for everyone afterwards. `.gitignore` hides such output from git
      // but not from tsc, so cleaning up is the actual fix (GATE-1, #599).
      // `--skip-codegen` keeps the tree: that mode exists to iterate on an
      // already-generated scaffold.
      if (!skipCodegen) {
        console.log('==> Removing generated scaffold from the repo root...');
        for (const dir of ['modules', 'generated', 'shared', 'junctions']) {
          // Never delete tracked sources: if a repo-root dir of this name ever
          // holds a tracked file, it is not (only) the harness's output (#688).
          // `.nothrow()`: a non-zero git (e.g. not a repo) must not throw out of
          // this `finally` and mask exitCode / skip process.exit (#688 review).
          const ls = await $`git -C ${REPO_ROOT} ls-files -- ${dir}`.quiet().nothrow();
          if (ls.exitCode !== 0) {
            console.error(
              `==> NOT removing ${dir}/ — could not ask git what it tracks (exit ${ls.exitCode})`,
            );
            exitCode = 1;
            continue;
          }
          const tracked = ls.text().trim();
          if (tracked) {
            console.error(`==> NOT removing ${dir}/ — git tracks files under it:\n${tracked}`);
            exitCode = 1;
            continue;
          }
          await $`rm -rf ${REPO_ROOT}/${dir}`.quiet();
        }
      }
    }
  }

  process.exit(exitCode);
}

run();
