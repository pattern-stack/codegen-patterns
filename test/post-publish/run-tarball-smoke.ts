#!/usr/bin/env bun
/**
 * Tarball Smoke (#190 — packaging-drift class)
 *
 * Smoke tests run against the repo checkout; this runner tests what consumers
 * actually receive from npm. Two releases shipped broken because of exactly
 * this gap:
 *   - 0.3.0: `runtimeRoot()` assumed top-level `runtime/`; the tarball only
 *     had `dist/runtime/`.
 *   - 0.4.1: `VENDORED_RUNTIME_FILES` read raw `.ts` source, but `files:`
 *     excluded `runtime/`, so tarballs had only compiled `.js`.
 *
 * What it does:
 *   1. Builds + `npm pack`s every publishable package (root + workspace
 *      packages with `publishConfig.access: public`).
 *   2. Installs ALL tarballs together into a fresh tmp project via npm —
 *      which also exercises the surface packages' peerDependency range
 *      against the root tarball's actual version.
 *   3. Verifies the installed root package: files-manifest essentials
 *      (dist/runtime, raw runtime/*.ts, templates/, consumer-skills/),
 *      every `exports` entry imports under node, each subsystem's schema file
 *      has its tables, both bins run `--help`, and a Nest app over the packed
 *      runtime answers: sign-in's guard on real requests, the bridge's classes
 *      (`packaged-nest-boot.mjs`; the build drops the types Nest reads).
 *   4. Verifies each surface package's exports import (every key of its `exports` map).
 *   5. Runs the full consumer workflow FROM the tarball (test/smoke/run-smoke.ts
 *      in SMOKE_TARBALL mode): project init → entity new --all → subsystem
 *      installs → tsc → /docs-json. Contents checks (1-4) prove the files
 *      ship; this proves they work (0.3.0 / 0.4.1 / 0.6.0-#266 bug classes).
 *   6. The same for a package-mode app with the auth-integrations starter
 *      (the package leg of run-smoke-subsystems.ts): it compiles, and an OAuth
 *      connect is saved.
 *
 * Run via `just test-post-publish`; gates uploads inside `just publish-ci`.
 * Self-contained on a fresh checkout (builds everything it packs).
 */

import { execSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { publishOrder } from '../../scripts/publish-order';
import { SUBSYSTEM_TABLES, SUBSYSTEMS_WITH_TABLES } from '../../src/cli/shared/subsystem-tables';

const ROOT = resolve(import.meta.dir, '../..');
if (!existsSync(join(ROOT, 'justfile')) || !existsSync(join(ROOT, 'templates'))) {
  throw new Error(`ROOT does not look like the codegen-patterns repo root: ${ROOT}`);
}

interface Pkg {
  dir: string;
  name: string;
  version: string;
}

/** A surface package: also the import specifiers of every `exports` key. */
interface SurfacePkg extends Pkg {
  exportSpecs: string[];
}

function run(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: 'inherit' });
}

/** Run a command, returning { ok, output } instead of throwing. */
function tryRun(cmd: string[], cwd: string): { ok: boolean; output: string } {
  const res = spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: 'utf-8' });
  return {
    ok: res.status === 0,
    output: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim(),
  };
}

/** A node script that imports a module and fails unless its Drizzle tables are exactly `tables`. */
const schemaFileCheck = (spec: string, tables: readonly string[]) => `
import { getTableName, is, Table } from 'drizzle-orm';
const found = Object.values(await import('${spec}')).filter((v) => is(v, Table)).map(getTableName).sort().join(', ');
const want = '${[...tables].sort().join(', ')}';
if (found !== want) throw new Error('it declares [' + found + '], not [' + want + ']');
`;

const failures: string[] = [];
function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail ? `\n      ${detail.split('\n').join('\n      ')}` : ''}`);
    failures.push(label);
  }
}

// ─── 1. Discover publishable packages ────────────────────────────────────────

// In build order (`scripts/publish-order.ts`, the one list `just publish-ci` reads too): each package after the ones it
// builds against, so the root's build finds `@pattern-stack/jobs`' dist and a surface package's finds the root's.
const ordered: Pkg[] = publishOrder(ROOT);
const rootPkg: Pkg = ordered.find((p) => p.dir === ROOT)!;
// Each surface package with the import specifiers of every key of its `exports` map ('.' → the name, './testing' →
// name/testing): each is imported below.
const surfacePkgs: SurfacePkg[] = ordered
  .filter((p) => p.dir !== ROOT)
  .map((pkg) => {
    const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf-8'));
    return {
      ...pkg,
      exportSpecs: Object.keys(manifest.exports ?? { '.': null }).map((key) =>
        key === '.' ? pkg.name : `${pkg.name}/${key.replace(/^\.\//, '')}`,
      ),
    };
  });

console.log(`Tarball smoke, in build order: ${ordered.map((p) => `${p.name}@${p.version}`).join(', ')}\n`);

// ─── 2. Build + pack everything ──────────────────────────────────────────────

const stageDir = mkdtempSync(join(tmpdir(), 'codegen-tarball-smoke-'));
process.on('exit', () => rmSync(stageDir, { recursive: true, force: true }));

/**
 * Extract the packed tarball name from `npm pack --json`, tolerating BOTH
 * output shapes.
 *
 * npm <=10 prints an ARRAY of entries; npm >=11 prints an OBJECT. This script
 * destructured the array form (`const [{ filename }] = ...`), so under npm 11
 * it died with `TypeError: {} is not iterable` — a message that names neither
 * npm, nor `pack`, nor the shape it actually received.
 *
 * CI is pinned to the moving target on purpose: `.github/workflows/ci.yml`
 * runs `npm install -g npm@latest` because trusted publishing needs >= 11.5.1.
 * So the publish job will keep meeting whatever npm ships next, and this
 * function is where that gets absorbed. Local npm 10 returns the array form,
 * which is why this passed every local run and failed only on merge to main.
 *
 * Throws with the RAW payload rather than a shape assertion — the previous
 * failure cost a CI round trip precisely because the error described the
 * symptom (`{}` is not iterable) and not the input.
 */
function packedFilename(packJson: string): string {
  const parsed: unknown = JSON.parse(packJson);

  const asEntry = (v: unknown): string | null =>
    typeof v === 'object' && v !== null && typeof (v as { filename?: unknown }).filename === 'string'
      ? (v as { filename: string }).filename
      : null;

  if (Array.isArray(parsed)) {
    const name = asEntry(parsed[0]);
    if (name) return name;
  } else {
    // npm >= 11: either the entry itself, or an object keyed by package id.
    const direct = asEntry(parsed);
    if (direct) return direct;
    if (typeof parsed === 'object' && parsed !== null) {
      for (const v of Object.values(parsed)) {
        const name = asEntry(v);
        if (name) return name;
      }
    }
  }

  throw new Error(
    `npm pack --json returned no recognisable { filename } entry.\n` +
      `npm --version: ${execSync('npm --version', { encoding: 'utf-8' }).trim()}\n` +
      `raw output:\n${packJson}`,
  );
}

// In dependency order (above): the jobs package before the root, the root before the surface packages.
console.log('Building + packing...');
const tarballs: string[] = [];
const tarballOf = new Map<string, string>();
for (const pkg of ordered) {
  run('bun run build', pkg.dir);
  const packJson = execSync(`npm pack --json --pack-destination ${stageDir}`, {
    cwd: pkg.dir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const filename = packedFilename(packJson);
  tarballs.push(join(stageDir, filename));
  tarballOf.set(pkg.name, join(stageDir, filename));
  console.log(`  packed ${pkg.name}@${pkg.version}`);
}

// ─── 3. Install all tarballs into a fresh tmp project ───────────────────────

// One combined install: surface packages resolve their @pattern-stack/codegen
// peer against the ROOT TARBALL's version, so a stale peer range fails here
// instead of in a consumer's session. npm auto-installs the root's peers
// (NestJS, hygen, ...), exercising peer resolution end-to-end.
const projectDir = join(stageDir, 'consumer');
console.log('\nInstalling tarballs into fresh consumer project...');
mkdirSync(projectDir, { recursive: true });
writeFileSync(
  join(projectDir, 'package.json'),
  JSON.stringify({ name: 'tarball-smoke-consumer', private: true, type: 'module' }, null, 2),
);
run(
  `npm install --no-audit --no-fund --loglevel=error ${tarballs.map((t) => `"${t}"`).join(' ')}`,
  projectDir,
);

// ─── 4. Verify the installed root package ────────────────────────────────────

const installedRoot = join(projectDir, 'node_modules', '@pattern-stack', 'codegen');

console.log(`\n${rootPkg.name} — files manifest:`);
check('dist/src/index.js', existsSync(join(installedRoot, 'dist/src/index.js')));
check(
  'dist/runtime/subsystems/index.js (0.3.0 bug class)',
  existsSync(join(installedRoot, 'dist/runtime/subsystems/index.js')),
);
const rawRuntimeTs = existsSync(join(installedRoot, 'runtime'))
  ? readdirSync(join(installedRoot, 'runtime'), { recursive: true }).filter((f) =>
      String(f).endsWith('.ts'),
    )
  : [];
check(
  `runtime/ ships raw .ts sources (0.4.1 bug class) — ${rawRuntimeTs.length} files`,
  rawRuntimeTs.length > 0,
);
check('templates/entity/new/prompt.js', existsSync(join(installedRoot, 'templates/entity/new/prompt.js')));
check('consumer-skills/', existsSync(join(installedRoot, 'consumer-skills')));
// The path CONSUMER-SETUP tells editors to read (`# yaml-language-server: $schema=…`, TGT-0b).
check(
  'src/schema/codegen-config.schema.json (editor completion)',
  existsSync(join(installedRoot, 'src/schema/codegen-config.schema.json')),
);

console.log(`\n${rootPkg.name} — exports resolve under node:`);
for (const spec of [
  '@pattern-stack/codegen',
  '@pattern-stack/codegen/subsystems',
  '@pattern-stack/codegen/runtime/shared/openapi',
]) {
  const res = tryRun(['node', '--input-type=module', '-e', `await import('${spec}')`], projectDir);
  check(`import('${spec}')`, res.ok, res.ok ? undefined : res.output);
}

// A package-mode app's `<generated>/subsystems-schema.ts` exports these files, and drizzle-kit reads its tables from them
// (SCHEMA-1). The consumer workflow below is a vendored project, so nothing else here opens them.
console.log(`\n${rootPkg.name} — each subsystem's schema file has its tables:`);
for (const name of SUBSYSTEMS_WITH_TABLES) {
  const { leaf, tables } = SUBSYSTEM_TABLES[name]!;
  const spec = 'package' in leaf ? leaf.package : `@pattern-stack/codegen/runtime/${leaf.runtime}`;
  const res = tryRun(['node', '--input-type=module', '-e', schemaFileCheck(spec, tables)], projectDir);
  check(`${name}: ${spec} (${tables.join(', ')})`, res.ok, res.ok ? undefined : res.output);
}

// The consumer workflow below vendors the runtime, so it runs from source. A package-mode app runs these files.
console.log(`\n${rootPkg.name} — a Nest app over the packed runtime answers:`);
{
  // Nest's HTTP driver is the app's own to install, never this package's. Only here: the checks above hold without it.
  run('npm install --no-audit --no-fund --loglevel=error @nestjs/platform-express@10', projectDir);
  const script = 'packaged-nest-boot.mjs';
  copyFileSync(join(ROOT, 'test/post-publish', script), join(projectDir, script));
  const res = tryRun(['node', script], projectDir);
  check('sign-in guards a route and lets a signed-in caller through; the bridge has its JobStarter', res.ok, res.ok ? undefined : res.output);
}

console.log(`\n${rootPkg.name} — bins execute:`);
for (const bin of ['codegen', 'cdp']) {
  const res = tryRun([join(projectDir, 'node_modules', '.bin', bin), '--help'], projectDir);
  check(`${bin} --help`, res.ok, res.ok ? undefined : res.output);
  const version = tryRun([join(projectDir, 'node_modules', '.bin', bin), '--version'], projectDir);
  check(`${bin} --version is ${rootPkg.version}`, version.output === rootPkg.version, version.output);
}

// ─── 5. Verify each surface package's exports ───────────────────────────────

for (const pkg of surfacePkgs) {
  console.log(`\n${pkg.name}@${pkg.version} — exports resolve under node:`);
  for (const spec of pkg.exportSpecs) {
    const res = tryRun(['node', '--input-type=module', '-e', `await import('${spec}')`], projectDir);
    check(`import('${spec}')`, res.ok, res.ok ? undefined : res.output);
  }
}

// ─── 6. Consumer-workflow smoke from the tarball (#190 full scope) ──────────

// Re-run the end-to-end smoke harness in tarball mode: project init →
// entity new --all → subsystem installs → tsc → /docs-json, with the CLI,
// templates, vendored runtime, and examples/ all coming from the packed
// tarball instead of the checkout. This is what actually exercises
// runtimeRoot() resolution (0.3.0), vendoring from runtime/*.ts (0.4.1),
// and template-time src/ imports (0.6.0 / #266) — the contents checks above
// prove the files ship; this proves they work.
// The second is a package-mode app: it runs the packed runtime, where the first vendors the sources.
for (const [script, label] of [
  ['run-smoke.ts', 'consumer workflow from tarball (init → entity new → subsystems → tsc → openapi)'],
  ['run-smoke-subsystems.ts', 'package-mode app from tarball (the auth-integrations starter compiles, and saves an OAuth connect)'],
] as const) {
  console.log(`\nConsumer-workflow smoke from tarball (test/smoke/${script}, SMOKE_TARBALL):`);
  const res = spawnSync('bun', [join(ROOT, 'test/smoke', script)], {
    cwd: ROOT,
    stdio: 'inherit',
    // The root's tarball by name, and the tarballs of what it builds against (before it in the order: the order visits
    // the root first, so only its own dependencies precede it), installed beside it as a consumer would.
    env: {
      ...process.env,
      SMOKE_TARBALL: tarballOf.get(rootPkg.name)!,
      SMOKE_PEER_TARBALLS: ordered
        .slice(0, ordered.indexOf(rootPkg))
        .map((p) => tarballOf.get(p.name)!)
        .join('\n'),
    },
  });
  check(label, res.status === 0);
}

// ─── Summary ─────────────────────────────────────────────────────────────────

console.log('');
if (failures.length > 0) {
  console.error(`✗ Tarball smoke FAILED — ${failures.length} check(s):`);
  for (const f of failures) console.error(`    - ${f}`);
  process.exit(1);
}
console.log('✓ Tarball smoke passed — published tarballs match the consumer contract.');
