#!/usr/bin/env bun
/**
 * Junction smoke test harness — end-to-end regression check for the
 * junction codegen pipeline.
 *
 * Accepts a `--scenario` flag:
 *   --scenario junction              (default) intra-domain: opportunity × contact
 *   --scenario junction-cross-domain cross-domain: opportunity × activity
 *
 * backend is the only backend pipeline (ARCH-0, #677), so there is no
 * architecture axis.
 *
 * `--runtime vendored|package` (default vendored) picks the ADR-037 runtime
 * mode. `just test-smoke-junction` runs both, so the `package` default — whose
 * imports no junction gate compiled before #624 — cannot regress.
 *
 * `--layout default|custom` (default `default`, PATH-0). `custom` sets every
 * path non-default (`paths.backend_src: apps/backend/src`, `paths.generated`,
 * `paths.entities`) in a config written BEFORE `project init`, runs
 * `subsystem install events` + `jobs`, and asserts nothing lands at the default locations —
 * the #566 / #612 gate. `just test-smoke-junction` runs it in both modes.
 * The custom legs also compile an `emits:` entity's create / update / delete
 * use cases in a `context:` folder and assert their `TypedEventBus` import
 * (#814): the token from the barrel, the class from `<paths.generated>/events/bus`.
 *
 * Bootstrap (tmp project, deps, codegen run) is delegated to
 * `test/junction/_helpers.ts` so snapshot tests can share the same path.
 * This file owns the compile + grep gate.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { emittedDir, emittedStem } from '../../src/config/file-naming.js';
import { tscGateErrors } from './_consumer-errors';
import { SMOKE_SIGN_IN } from './_sign-in';
import { assertTimestampColumns, collectTimezoneOptOuts, projectBehaviorsTimezone } from './_timestamp-columns';

import {
  bootstrapJunctionProject,
  CLI_PATH,
  CUSTOM_LAYOUT_APP_PATTERN,
  CUSTOM_LAYOUT_BOOT_CONFIG,
  CUSTOM_LAYOUT_EMITS_ENTITY,
  LAYOUT_PATHS,
  SCENARIO_META,
  VALID_LAYOUTS,
  VALID_RUNTIMES,
  VALID_SCENARIOS,
  type Layout,
  type LayoutPaths,
  type RuntimeMode,
  type Scenario,
} from '../junction/_helpers';

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Regeneration contract (JUNC-0, #678)
// ---------------------------------------------------------------------------
// A junction is mirrored onto both parents' service + module. The parents' OWN
// templates render that fan-out from the junction YAML set (`entity new`), and
// `junction new` re-renders both parents through the same path — nothing is
// injected. So for a fixed YAML set the parent files are a pure function of it:
// `entity new` ↔ `junction new` in any order, any number of times, give the
// same bytes, and deleting a junction YAML removes its fan-out. Step 12 checks
// the round trip + removal on this project; step 13 bootstraps a second one
// with the junction YAMLs present before the first `entity new` (order swap).
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
function getArg(flag: string, fallback: string): string {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return fallback;
}

const scenarioArg = getArg('--scenario', 'junction') as Scenario;
if (!VALID_SCENARIOS.includes(scenarioArg)) {
  console.error(`Unknown --scenario: ${scenarioArg}. Valid: ${VALID_SCENARIOS.join(', ')}`);
  process.exit(2);
}

const runtimeArg = getArg('--runtime', 'vendored') as RuntimeMode;
if (!VALID_RUNTIMES.includes(runtimeArg)) {
  console.error(`Unknown --runtime: ${runtimeArg}. Valid: ${VALID_RUNTIMES.join(', ')}`);
  process.exit(2);
}

const layoutArg = getArg('--layout', 'default') as Layout;
if (!VALID_LAYOUTS.includes(layoutArg)) {
  console.error(`Unknown --layout: ${layoutArg}. Valid: ${VALID_LAYOUTS.join(', ')}`);
  process.exit(2);
}
const P: LayoutPaths = LAYOUT_PATHS[layoutArg];

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const t0 = Date.now();
function elapsed(): string {
  const s = ((Date.now() - t0) / 1000).toFixed(1);
  return `[+${s.padStart(5)}s]`;
}
function log(msg: string): void { console.log(`${elapsed()} ${msg}`); }
function logError(msg: string): void { console.error(`${elapsed()} [FAIL] ${msg}`); }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function runSilent(cmd: string, cwd: string): { code: number | null; out: string; err: string } {
  const parts = cmd.split(' ');
  const r = spawnSync(parts[0], parts.slice(1), { cwd, encoding: 'utf-8' });
  return {
    // `null` (killed / never started) is kept, never mapped to success (#688).
    code: r.status,
    out: r.stdout ?? '',
    err: r.stderr ?? '',
  };
}

/** `runSilent` with an argv array — for arguments that carry spaces (JSON). */
function runArgv(argv: string[], cwd: string): { code: number; out: string; err: string } {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: 'utf-8' });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function pascalCase(s: string): string {
  return s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
    .replace(/^./, (c) => c.toUpperCase());
}

function camelCase(s: string): string {
  return s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function assertContains(haystack: string, needle: RegExp, label: string): void {
  if (!needle.test(haystack)) {
    throw new Error(
      `Smoke assertion failed [${label}]: expected to find ${needle} in generated output.\n` +
      `First 300 chars of file:\n${haystack.slice(0, 300)}`,
    );
  }
}

function assertAbsent(haystack: string, needle: RegExp, label: string): void {
  if (needle.test(haystack)) {
    throw new Error(
      `Smoke assertion failed [${label}]: expected NOT to find ${needle} in generated output.`,
    );
  }
}

function assertJunctionEmission(
  generatedSrc: string,
  scenario: Scenario,
): void {
  // #796: every time column in this layout's own modules dir is timestamptz
  // Opt-outs come from the fixture YAML (none are declared today, so the set is empty).
  const fixtureYamls = ['fixtures-junction', 'fixtures-junction-cross-domain']
    .flatMap((d) => ['entities', 'junctions'].map((k) => path.join(import.meta.dirname, d, k)))
    .filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.yaml')).map((f) => path.join(d, f)));
  const tsScan = assertTimestampColumns(
    path.join(generatedSrc, P.modules),
    collectTimezoneOptOuts(fixtureYamls, '', projectBehaviorsTimezone(generatedSrc)),
  );
  log(`timestamptz scan OK (${tsScan.calls} calls in ${tsScan.files} entity files)`);

  const reads = (p: string): string => {
    const fullPath = path.join(generatedSrc, p);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Expected generated file not found: ${fullPath}`);
    }
    return fs.readFileSync(fullPath, 'utf8');
  };

  const { junctionName, leftEnt, rightEnt, hasRole } = SCENARIO_META[scenario];
  const pluralName = junctionName.endsWith('y')
    ? junctionName.slice(0, -1) + 'ies'
    : junctionName + 's';

  // NAME-2: the emitted folder and stems are kebab; `junctionName` /
  // `pluralName` stay snake (class-name source and SQL table name).
  const junctionDir = `${P.modules}/${emittedDir(pluralName)}`;
  const junctionStem = emittedStem(junctionName);

  const leftPascal = pascalCase(leftEnt);
  const rightPascal = pascalCase(rightEnt);

  // ── Entity file ──────────────────────────────────────────────────────────
  const entityFile = reads(`${junctionDir}/${junctionStem}.entity.ts`);

  // Composite PK on left + right FK columns. When the junction carries a role
  // discriminator (#372), the role column joins the PK as a third member.
  assertContains(
    entityFile,
    hasRole
      ? /primaryKey\(\{\s*columns:\s*\[tCols\.\w+Id,\s*tCols\.\w+Id,\s*tCols\.role\]/
      : /primaryKey\(\{\s*columns:\s*\[tCols\.\w+Id,\s*tCols\.\w+Id\]/,
    'entity: composite PK',
  );

  // BaseJunctionFields: is_primary always present
  assertContains(entityFile, /is_primary|isPrimary/, 'entity: is_primary column');

  // Temporal (default: true)
  assertContains(entityFile, /started_at|startedAt/, 'entity: started_at column');
  assertContains(entityFile, /ended_at|endedAt/, 'entity: ended_at column');

  // Sourced (default: true)
  assertContains(entityFile, /sourced_from|sourcedFrom/, 'entity: sourced_from column');
  assertContains(entityFile, /confidence.*numeric|numeric.*confidence/, 'entity: confidence column');
  assertContains(entityFile, /matched_at|matchedAt/, 'entity: matched_at column');

  // DRZ-1 (#583): the v1 Drizzle `relations()` extension const is no longer
  // emitted — Drizzle 1.0 removes the v1 root export. This was a presence
  // assertion; it is inverted rather than deleted so the harness still names
  // the contract. REL-1 (#586) refills the slot with a v2 `defineRelations()`
  // manifest under ADR-044.
  assertAbsent(
    entityFile,
    new RegExp(`${camelCase(pluralName)}Relations\\s*=\\s*relations\\(`),
    'entity: no v1 relations() const (DRZ-1)',
  );
  assertAbsent(
    entityFile,
    /import\s*\{[^}]*\brelations\b[^}]*\}\s*from\s*'drizzle-orm'/,
    'entity: no drizzle-orm root `relations` import (DRZ-1)',
  );
  assertContains(
    entityFile,
    // `sql` comes with the CHECK of `confidence`, which every sourced junction has (NUM-1), and with a role's.
    /import \{ sql, type InferSelectModel \} from 'drizzle-orm';/,
    'entity: drizzle-orm root import',
  );
  assertContains(entityFile, /check\('\w+_confidence_range_check', sql`/, 'entity: confidence CHECK');

  if (hasRole) {
    // Role choices declared in the fixture: a text column typed by them, held by a CHECK.
    assertContains(entityFile, /role: text\('role', \{ enum: \[[^\]]+\] \}\)\.notNull\(\)/, 'entity: role choices');
    assertContains(entityFile, /check\('\w+_role_in', sql`/, 'entity: role CHECK');
  }

  // ── Repository file ──────────────────────────────────────────────────────
  const repoFile = reads(`${junctionDir}/${junctionStem}.repository.ts`);

  // #374: junctions now extend JunctionIntegrationRepository (which extends BaseRepository)
  // to inherit the inbound-integration write surface (integrationUpsertOne/etc.).
  assertContains(repoFile, /extends JunctionIntegrationRepository</, 'repo: extends JunctionIntegrationRepository');
  assertContains(
    repoFile,
    new RegExp(`findBy${leftPascal}Id\\s*\\(`),
    'repo: findByLeftId method',
  );
  assertContains(
    repoFile,
    new RegExp(`findBy${rightPascal}Id\\s*\\(`),
    'repo: findByRightId method',
  );
  // Pagination shape { cursor?, limit? }
  assertContains(repoFile, /cursor\?:\s*string/, 'repo: cursor pagination param');
  assertContains(repoFile, /limit\?:\s*number/, 'repo: limit pagination param');

  // ── Service file ─────────────────────────────────────────────────────────
  const svcFile = reads(`${junctionDir}/${junctionStem}.service.ts`);

  assertContains(svcFile, /extends WithAnalytics\(\s*BaseService</, 'service: extends WithAnalytics(BaseService<');
  assertContains(svcFile, /protected override readonly entityName/, 'service: entityName override');
  assertContains(svcFile, /@Optional\(\)\s*@Inject\(EVENT_BUS\)/, 'service: @Optional() EVENT_BUS injection');

  // ── CGP-60: junction service body emits the 4 canonical methods ─────────
  assertContains(svcFile, /async\s+attach\s*\(/, 'service: attach() method emitted');
  assertContains(svcFile, /async\s+detach\s*\(/, 'service: detach() method emitted');
  assertContains(svcFile, /async\s+listAssoc\s*\(/, 'service: listAssoc() method emitted');
  assertContains(svcFile, /async\s+setPrimary\s*\(/, 'service: setPrimary() method emitted');

  // CGP-60: list() must use two single-table queries — no Drizzle `with: {`
  assertAbsent(svcFile, /\bwith:\s*\{/, 'service: no Drizzle `with: {` in junction service');

  // CGP-60: junction service must inject left + right repos for `list`
  assertContains(
    svcFile,
    new RegExp(`private readonly \\w+Repo:\\s*${leftPascal}Repository`),
    'service: injects LeftRepository',
  );
  assertContains(
    svcFile,
    new RegExp(`private readonly \\w+Repo:\\s*${rightPascal}Repository`),
    'service: injects RightRepository',
  );

  // ── CGP-60: parent service fan-out (rendered by the parents, JUNC-0) ───
  const leftParentSvc = reads(parentFile(leftEnt, 'service'));
  const rightParentSvc = reads(parentFile(rightEnt, 'service'));

  // Left parent — verb-flat for attach/detach, flat-noun for list/setPrimary
  assertContains(leftParentSvc, new RegExp(`attach${rightPascal}\\s*\\(`), `left parent: attach${rightPascal}`);
  assertContains(leftParentSvc, new RegExp(`detach${rightPascal}\\s*\\(`), `left parent: detach${rightPascal}`);
  assertContains(leftParentSvc, new RegExp(`${pluralize(rightEnt)}List\\s*\\(`), `left parent: ${pluralize(rightEnt)}List`);
  assertContains(leftParentSvc, new RegExp(`${pluralize(rightEnt)}SetPrimary\\s*\\(`), `left parent: ${pluralize(rightEnt)}SetPrimary`);

  // Right parent — verb-flip for addTo/removeFrom, flat-noun for list/setPrimary
  assertContains(rightParentSvc, new RegExp(`addTo${leftPascal}\\s*\\(`), `right parent: addTo${leftPascal}`);
  assertContains(rightParentSvc, new RegExp(`removeFrom${leftPascal}\\s*\\(`), `right parent: removeFrom${leftPascal}`);
  assertContains(rightParentSvc, new RegExp(`${pluralize(leftEnt)}List\\s*\\(`), `right parent: ${pluralize(leftEnt)}List`);
  assertContains(rightParentSvc, new RegExp(`${pluralize(leftEnt)}SetPrimary\\s*\\(`), `right parent: ${pluralize(leftEnt)}SetPrimary`);

  // contact.service.ts (right parent in the `junction` scenario) also
  // `belongs_to` account. LAYER-1: that adds no `account()` method and no
  // AccountRepository beside the fan-out; the junction's service is the only
  // other class the parent's service takes.
  if (scenario === 'junction' && rightEnt === 'contact') {
    assertAbsent(rightParentSvc, /async\s+account\s*\(|AccountRepository/, 'right parent: no belongs_to relation method or sibling repository (LAYER-1)');
  }

  log(`assertions passed: ${scenario}`);
}

/**
 * #624: the junction's package-owned runtime imports follow the runtime mode —
 * `@shared/<relpath>` vendored, `@pattern-stack/codegen/runtime/<relpath>`
 * under `package`. `@shared/database/*` is consumer-local in both modes.
 */
function assertRuntimeSpecifiers(
  generatedSrc: string,
  scenario: Scenario,
  runtime: RuntimeMode,
): void {
  const { junctionName } = SCENARIO_META[scenario];
  const pluralName = pluralize(junctionName);
  const files = [
    `${P.modules}/${emittedDir(pluralName)}/${emittedStem(junctionName)}.repository.ts`,
    `${P.modules}/${emittedDir(pluralName)}/${emittedStem(junctionName)}.service.ts`,
  ];
  const packageOwned = /'@shared\/(?:base-classes|constants|types)\//;
  const packageForm = /'@pattern-stack\/codegen\/runtime\/(?:base-classes|constants|types)\//;
  for (const rel of files) {
    const src = fs.readFileSync(path.join(generatedSrc, rel), 'utf8');
    if (runtime === 'package') {
      assertAbsent(src, packageOwned, `${rel}: no @shared/* package-owned import (package, #624)`);
      assertContains(src, packageForm, `${rel}: package-form runtime import (#624)`);
    } else {
      assertAbsent(src, packageForm, `${rel}: no package-form import (vendored)`);
      assertContains(src, packageOwned, `${rel}: @shared/* runtime import (vendored)`);
    }
  }
  log(`runtime specifier assertions passed: ${runtime}`);
}

// Naive pluralize for parent dirs (matches Hygen's pluralize for our fixtures).
function pluralize(s: string): string {
  if (s.endsWith('y')) return s.slice(0, -1) + 'ies';
  return s + 's';
}

/**
 * A parent endpoint's emitted service / module file, project-relative. Folder
 * and stems go through the NAME-2 rule (`emittedDir` / `emittedStem`), so a
 * multi-word endpoint (`sales_activity`, the cross-domain scenario) resolves
 * to `sales-activities/sales-activity.service.ts` — the harness reads the
 * files the generator writes, not a snake_case guess at them (#730).
 */
function parentFile(entity: string, kind: 'service' | 'module'): string {
  const plural = pluralize(entity);
  const stem = kind === 'service' ? emittedStem(entity) : emittedStem(plural);
  return `${P.modules}/${emittedDir(plural)}/${stem}.${kind}.ts`;
}

function assertBarrelIncludes(generatedSrc: string, pluralName: string): void {
  const modulesBarrel = path.join(generatedSrc, P.generated, 'modules.ts');
  // The entities' and junctions' tables: `schema.ts` re-exports this file (SCHEMA-1).
  const schemaBarrel = path.join(generatedSrc, P.generated, 'entities-schema.ts');

  if (!fs.existsSync(modulesBarrel)) {
    throw new Error(`modules barrel not found: ${modulesBarrel}`);
  }
  if (!fs.existsSync(schemaBarrel)) {
    throw new Error(`schema barrel not found: ${schemaBarrel}`);
  }

  const modulesContent = fs.readFileSync(modulesBarrel, 'utf8');
  const schemaContent = fs.readFileSync(schemaBarrel, 'utf8');

  const moduleClass = pascalCase(pluralName) + 'Module';
  assertContains(modulesContent, new RegExp(moduleClass), `modules barrel: includes ${moduleClass}`);
  // NAME-2: the barrel re-exports by emitted PATH, which is kebab; the table
  // symbol it re-exports stays snake. Assert the path.
  const schemaDir = emittedDir(pluralName);
  assertContains(schemaContent, new RegExp(schemaDir), `schema barrel: includes ${schemaDir}`);

  log(`barrel assertions passed: ${pluralName}`);
}

/**
 * REL-1 (#586) — the junction's four derived edges in the v2 manifest.
 *
 * A junction contributes more than the `.through()` hop: each parent also gets
 * a row-level edge to the junction table (where role / temporal / provenance
 * columns live), and the junction table gets its own two `belongs_to` edges.
 * `tsc` above proves the manifest compiles and the boot gate below proves
 * `defineRelations()` accepts it at runtime; these pin the SHAPE so a
 * regression names itself.
 */
function assertJunctionRelations(
  generatedSrc: string,
  junctionName: string,
  leftEnt: string,
  rightEnt: string,
): void {
  const manifestPath = path.join(generatedSrc, P.generated, 'relations.ts');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`relations manifest not found: ${manifestPath}`);
  }
  const manifest = fs.readFileSync(manifestPath, 'utf8');

  // An endpoint's table export is its snake plural (a database identifier,
  // NAME-2); a relation KEY is the camelCased name (`sales_activities` →
  // `salesActivities`). Single-word endpoints cannot tell the two apart, so the
  // multi-word cross-domain scenario is what pins both (#730).
  const leftPlural = pluralize(leftEnt);
  const rightPlural = pluralize(rightEnt);
  const leftKey = camelCase(leftPlural);
  const rightKey = camelCase(rightPlural);
  const junctionVar = camelCase(pluralize(junctionName));
  const leftFk = camelCase(`${leftEnt}_id`);
  const rightFk = camelCase(`${rightEnt}_id`);

  // The many-to-many hop, on BOTH parents.
  assertContains(
    manifest,
    new RegExp(
      `${rightKey}: r\\.many\\.${rightPlural}\\(\\{ from: r\\.${leftPlural}\\.id\\.through\\(r\\.${junctionVar}\\.${leftFk}\\), to: r\\.${rightPlural}\\.id\\.through\\(r\\.${junctionVar}\\.${rightFk}\\) \\}\\)`,
    ),
    `relations manifest: ${leftPlural}.${rightKey} through ${junctionVar}`,
  );
  assertContains(
    manifest,
    new RegExp(
      `${leftKey}: r\\.many\\.${leftPlural}\\(\\{ from: r\\.${rightPlural}\\.id\\.through\\(r\\.${junctionVar}\\.${rightFk}\\), to: r\\.${leftPlural}\\.id\\.through\\(r\\.${junctionVar}\\.${leftFk}\\) \\}\\)`,
    ),
    `relations manifest: ${rightPlural}.${leftKey} through ${junctionVar}`,
  );

  // The row-level edge from each parent to the junction table itself.
  assertContains(
    manifest,
    new RegExp(
      `${junctionVar}: r\\.many\\.${junctionVar}\\(\\{ from: r\\.${leftPlural}\\.id, to: r\\.${junctionVar}\\.${leftFk} \\}\\)`,
    ),
    `relations manifest: ${leftPlural}.${junctionVar} rows`,
  );

  // The junction's own belongs_to edges — NOT NULL FK columns, so not optional.
  assertContains(
    manifest,
    new RegExp(
      `${camelCase(leftEnt)}: r\\.one\\.${leftPlural}\\(\\{ from: r\\.${junctionVar}\\.${leftFk}, to: r\\.${leftPlural}\\.id, optional: false \\}\\)`,
    ),
    `relations manifest: ${junctionVar}.${camelCase(leftEnt)}`,
  );
  assertContains(
    manifest,
    new RegExp(
      `${camelCase(rightEnt)}: r\\.one\\.${rightPlural}\\(\\{ from: r\\.${junctionVar}\\.${rightFk}, to: r\\.${rightPlural}\\.id, optional: false \\}\\)`,
    ),
    `relations manifest: ${junctionVar}.${camelCase(rightEnt)}`,
  );

  log(`relations manifest assertions passed: ${junctionVar}`);
}

/**
 * PATH-0 (#566 / #612): with every path non-default, nothing may land at a
 * default location — init, the subsystem installs, entity and junction codegen
 * all resolve from `paths.*`.
 */
function assertCustomLayout(projectDir: string): void {
  for (const stray of ['src', 'entities']) {
    if (fs.existsSync(path.join(projectDir, stray))) {
      throw new Error(`layout custom: '${stray}/' was created at the project root — a scaffold ignored paths.*`);
    }
  }
  for (const rel of [
    `${P.backendSrc}/app.module.ts`,
    `${P.backendSrc}/main.ts`,
    `${P.backendSrc}/worker.ts`,
    `${P.backendSrc}/schema.ts`,
    `${P.generated}/modules.ts`,
    `${P.generated}/subsystems.ts`,
    `${P.entities}/opportunity.yaml`,
  ]) {
    if (!fs.existsSync(path.join(projectDir, rel))) {
      throw new Error(`layout custom: expected ${rel}`);
    }
  }
  const main = fs.readFileSync(path.join(projectDir, P.backendSrc, 'main.ts'), 'utf8');
  if (!main.includes('JOBS — the job executor (@pattern-stack/jobs, JOBS-3)')) {
    throw new Error(`layout custom: the jobs main.ts hook did not land in ${P.backendSrc}/main.ts`);
  }

  // PATH-1 (#645): every backend module lives under `paths.modules_dir`,
  // and nothing under the default `<backend_src>/modules`.
  if (fs.existsSync(path.join(projectDir, P.backendSrc, 'modules'))) {
    throw new Error(`layout custom: '${P.backendSrc}/modules/' was created — an emitter ignored paths.modules_dir`);
  }
  const { entity, plural, mixin } = CUSTOM_LAYOUT_APP_PATTERN;
  const barrel = fs.readFileSync(path.join(projectDir, P.generated, 'modules.ts'), 'utf8');
  const fromBarrel = path.posix.relative(P.generated, P.modules);
  for (const mod of ['opportunities', 'contacts', plural]) {
    assertContains(
      barrel,
      new RegExp(`from '${fromBarrel.replace(/\./g, '\\.')}/${mod}/${mod}\\.module'`),
      `modules barrel imports ${mod} from ${P.modules}`,
    );
  }
  // PATH-1: the app pattern under `<backend_src>/patterns/` loaded through the
  // derived default glob — the ledger repository applies its mixin.
  const ledgerRepo = fs.readFileSync(path.join(projectDir, P.modules, plural, `${entity}.repository.ts`), 'utf8');
  assertContains(ledgerRepo, new RegExp(`${mixin}\\(`), `${entity} repository applies ${mixin} (app pattern loaded)`);
  assertContains(
    ledgerRepo,
    /from '@modules\/capabilities\/with-audited'/,
    `${entity} repository imports the mixin through @modules/*`,
  );
  log('layout assertions passed: custom');
}

/**
 * #814: the service of an `emits:` entity, which publishes its writes' events (LAYER-3), imports the token from the
 * barrel and the class from the project's own generated bus (package mode), or both from `@shared/subsystems/events`
 * (vendored). Every path derives from `P` and the fixture descriptor, never from a default.
 */
function assertTypedEventBusImports(projectDir: string, runtime: RuntimeMode): void {
  const { entity, plural, context } = CUSTOM_LAYOUT_EMITS_ENTITY;
  const moduleRel = `${P.modules}/${emittedDir(context)}/${emittedDir(plural)}`;
  const rel = `${moduleRel}/${emittedStem(entity)}.service.ts`;
  const abs = path.join(projectDir, rel);
  if (!fs.existsSync(abs)) throw new Error(`#814: expected ${rel}`);
  const src = fs.readFileSync(abs, 'utf8');
  // A service with no table of events compiles too: without this the gate would pass on the wrong subject (rule (c)).
  for (const event of ['created', 'updated', 'deleted']) {
    assertContains(src, new RegExp(`this\\.typedEvents\\.publish\\(\\s*'${entity}_${event}'`), `${rel}: publishes ${entity}_${event}`);
  }
  if (runtime === 'package') {
    const busSpecifier = path.posix.relative(moduleRel, `${P.generated}/events/bus`);
    assertContains(
      src,
      /import \{ TYPED_EVENT_BUS \} from '@pattern-stack\/codegen\/subsystems';/,
      `${rel}: token from the barrel`,
    );
    assertContains(
      src,
      new RegExp(`import \\{ TypedEventBus \\} from '${busSpecifier.replace(/\./g, '\\.')}';`),
      `${rel}: class from the generated bus (${busSpecifier})`,
    );
  } else {
    assertContains(
      src,
      /import \{ TYPED_EVENT_BUS, TypedEventBus \} from '@shared\/subsystems\/events';/,
      `${rel}: single combined vendored import`,
    );
  }
  assertAbsent(
    src,
    /import \{[^}]*\bTypedEventBus\b[^}]*\} from '@pattern-stack\/codegen\/subsystems'/,
    `${rel}: TypedEventBus is not imported from the package barrel`,
  );
  if (runtime === 'package') {
    for (const f of ['bus.ts', 'types.ts']) {
      if (!fs.existsSync(path.join(projectDir, P.generated, 'events', f))) {
        throw new Error(`#814: expected ${P.generated}/events/${f}`);
      }
    }
    assertContains(
      fs.readFileSync(path.join(projectDir, P.generated, 'events', 'types.ts'), 'utf8'),
      /'journal_entry_created'/,
      `${P.generated}/events/types.ts declares journal_entry_created`,
    );
  }
  log(`typed event bus import assertions passed: ${runtime}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// JUNC-0 (#678) — regeneration assertions
// ---------------------------------------------------------------------------

/** Both parents' service + module files, project-relative. */
function parentFiles(scenario: Scenario): string[] {
  const { leftEnt, rightEnt } = SCENARIO_META[scenario];
  return [leftEnt, rightEnt].flatMap((e) => [parentFile(e, 'service'), parentFile(e, 'module')]);
}

function readParents(projectDir: string, scenario: Scenario): Map<string, string> {
  return new Map(
    parentFiles(scenario).map((rel) => [rel, fs.readFileSync(path.join(projectDir, rel), 'utf8')]),
  );
}

/** Every parent file byte-identical to `expected`; names each one that is not. */
function assertParentsIdentical(
  projectDir: string,
  scenario: Scenario,
  expected: Map<string, string>,
  label: string,
): void {
  const drifted = [...readParents(projectDir, scenario)]
    .filter(([rel, src]) => src !== expected.get(rel))
    .map(([rel]) => rel);
  if (drifted.length > 0) {
    throw new Error(`[${label}] parent files are not byte-identical: ${drifted.join(', ')}`);
  }
  log(`parents byte-identical: ${label}`);
}

function runCli(args: string, cwd: string): void {
  const r = runSilent(`bun ${CLI_PATH} ${args}`, cwd);
  if (r.code !== 0) {
    throw new Error(`codegen ${args} exited ${r.code}\n${r.out}\n${r.err}`);
  }
}

async function main(): Promise<number> {
  log(`smoke-junction scenario=${scenarioArg} runtime=${runtimeArg} layout=${layoutArg}`);

  let exitCode = 0;
  let result: Awaited<ReturnType<typeof bootstrapJunctionProject>> | null = null;

  try {
    result = await bootstrapJunctionProject({
      scenario: scenarioArg,
      runtime: runtimeArg,
      layout: layoutArg,
      log,
    });

    // 7.9. READ-1 review R-1 — the composed (WithAudited) ledger's read filters
    // are typed over ITS table: cross-table negatives, compiled by step 8.
    if (layoutArg === 'custom') {
      const { entity, plural } = CUSTOM_LAYOUT_APP_PATTERN;
      const dest = path.join(result.projectDir, P.modules, plural, `${entity}-read-api.type-test.ts`);
      if (!fs.existsSync(path.dirname(dest))) throw new Error(`R-1 type test: no ${plural} module at ${path.dirname(dest)}`);
      fs.copyFileSync(path.join(import.meta.dir, 'fixtures-junction', 'usage', 'ledger-read-api.type-test.ts'), dest);
      log(`copied the composed-repository type test → ${path.relative(result.projectDir, dest)}`);
    }

    // 8. bunx tsc --noEmit --skipLibCheck
    log('running bunx tsc --noEmit --skipLibCheck');
    const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', result.projectDir);
    const consumerErrors = tscGateErrors({ code: tsc.code, output: tsc.out + tsc.err }, result.projectDir);
    if (consumerErrors.length > 0) {
      for (const line of consumerErrors) console.error(line);
      logError(`${consumerErrors.length} typecheck errors in consumer-emitted code`);
      exitCode = 1;
    } else {
      log('tsc OK');
    }

    // 9. Grep assertions on generated output
    if (exitCode === 0) {
      const { junctionName } = SCENARIO_META[scenarioArg];
      const pluralName = junctionName.endsWith('y')
        ? junctionName.slice(0, -1) + 'ies'
        : junctionName + 's';

      assertJunctionEmission(result.projectDir, scenarioArg);
      assertBarrelIncludes(result.projectDir, pluralName);
      const { leftEnt, rightEnt } = SCENARIO_META[scenarioArg];
      assertJunctionRelations(result.projectDir, junctionName, leftEnt, rightEnt);
      assertRuntimeSpecifiers(result.projectDir, scenarioArg, runtimeArg);
      if (layoutArg === 'custom') {
        assertCustomLayout(result.projectDir);
        assertTypedEventBusImports(result.projectDir, runtimeArg);
      }
    }

    // 10. DI-resolution gate — boot the generated AppModule. `tsc` + grep
    // cannot catch a junction module that typechecks but fails to resolve its
    // injected parent repos at runtime (the wiring regression fixed in 0.7.8).
    // NestFactory.create + init instantiates the whole graph, so an unresolved
    // cross-module dependency throws here, not on a consumer's first boot.
    if (exitCode === 0) {
      log('booting AppModule (NestFactory DI resolution gate)');
      // CFG-1: the custom layout declares non-default `jobs.pools`; the booted
      // app's JOBS_LIMITER_CONFIG must carry them as limiters (JOBS-3).
      const boot = runArgv(
        [
          'bun',
          path.join(import.meta.dir, 'verify-boot.ts'),
          result.projectDir,
          `${P.backendSrc}/app.module.ts`,
          ...(layoutArg === 'custom'
            ? ['--expect-pools', JSON.stringify(CUSTOM_LAYOUT_BOOT_CONFIG.jobsPools)]
            : []),
        ],
        result.projectDir,
      );
      if (boot.code !== 0) {
        console.error(boot.out);
        console.error(boot.err);
        logError('AppModule boot failed — DI graph did not resolve');
        exitCode = 1;
      } else {
        for (const line of boot.out.trim().split('\n')) log(line);
        log('boot OK (AppModule DI graph resolves)');
      }
    }

    // 10b. GEN-0 (#652) — the standalone worker.ts was emitted (emit-once) by
    // `subsystem install jobs` BEFORE the custom layout set `jobs.pools` and
    // `jobs.poll_interval_ms`; it must carry no config of its own (JOBS-3: it
    // boots AppModule and starts JOBS_EXECUTOR), and the regenerated
    // app-config it runs on must carry the new values.
    if (exitCode === 0 && layoutArg === 'custom') {
      log('loading worker.ts (GEN-0: the worker runs on the regenerated config)');
      const { jobsExecutor, jobsPools } = CUSTOM_LAYOUT_BOOT_CONFIG;
      const worker = runArgv(
        [
          'bun',
          path.join(import.meta.dir, 'verify-worker.ts'),
          result.projectDir,
          `${P.backendSrc}/worker.ts`,
          `${P.generated}/app-config.ts`,
          JSON.stringify({ pollMs: jobsExecutor.poll_interval_ms, pools: jobsPools }),
        ],
        result.projectDir,
      );
      if (worker.code !== 0) {
        console.error(worker.out);
        console.error(worker.err);
        logError('worker.ts does not carry the regenerated jobs options');
        exitCode = 1;
      } else {
        log(worker.out.trim());
      }
    }

    // 11. CFG-1 (#643) — run the generated main.ts and assert the non-default
    // `openapi.*` reached the running app. The app never reads
    // codegen.config.yaml; these arrive through the generated
    // `<generated>/app-config.ts`. Then the same app without its sign-in:
    // main.ts refuses to serve it (ADR-043 §4).
    if (exitCode === 0 && layoutArg === 'custom') {
      log('running main.ts (CFG-1: boot config reaches the app)');
      const { openapi } = CUSTOM_LAYOUT_BOOT_CONFIG;
      const verifyMain = (...flags: string[]) =>
        runArgv(
          ['bun', path.join(import.meta.dir, 'verify-main.ts'), result.projectDir, `${P.backendSrc}/main.ts`, JSON.stringify(openapi), ...flags],
          result.projectDir,
        );
      const runs = [verifyMain()];
      const appModule = path.join(result.projectDir, P.backendSrc, 'app.module.ts');
      const signedIn = fs.readFileSync(appModule, 'utf8');
      const without = signedIn.replace(SMOKE_SIGN_IN, '');
      if (without === signedIn) throw new Error(`no sign-in to take out of ${appModule}`);
      fs.writeFileSync(appModule, without);
      runs.push(verifyMain('--expect-refusal'));
      fs.writeFileSync(appModule, signedIn);
      for (const run of runs) {
        if (run.code !== 0) {
          console.error(run.out);
          console.error(run.err);
          logError('main.ts did not serve the configured boot values, or served with no sign-in');
          exitCode = 1;
        } else {
          log(run.out.trim());
        }
      }
    }

    // 12. JUNC-0 (#678) — round trip + removal. The parents after
    // entity → junction are the reference: `entity new` again, then
    // `junction new` again, must leave all four byte-identical (before JUNC-0
    // the second `entity new` deleted the injected fan-out, silently). Then
    // delete the junction YAML: the next `entity new` drops its fan-out from
    // both parents, and with the junction's own folder deleted too the project
    // still typechecks.
    let reference: Map<string, string> | null = null;
    if (exitCode === 0) {
      const dir = result.projectDir;
      reference = readParents(dir, scenarioArg);
      log('JUNC-0: entity new --all again');
      runCli('entity new --all --force', dir);
      assertParentsIdentical(dir, scenarioArg, reference, 'entity → junction → entity');
      log('JUNC-0: junction new --all again');
      runCli('junction new --all --force', dir);
      assertParentsIdentical(dir, scenarioArg, reference, 'entity → junction → entity → junction');

      // Every junction YAML of the project goes (the scenario's own, and the Gate 2.5 one that closes a module cycle
      // through a junction): a parent's module keeps a `forwardRef` for each cross-entity import it has — they are
      // all lazy — so the fan-out is proven gone by the junction's NAME and by the SERVICE's `forwardRef`.
      const { junctionName } = SCENARIO_META[scenarioArg];
      const removed = fs.readdirSync(path.join(dir, 'junctions')).filter((f) => f.endsWith('.yaml'));
      for (const f of removed) fs.rmSync(path.join(dir, 'junctions', f));
      log(`JUNC-0: removed junctions/ (${removed.join(', ')}); entity new --all`);
      runCli('entity new --all --force', dir);
      const junctionPascal = pascalCase(junctionName);
      for (const [rel, src] of readParents(dir, scenarioArg)) {
        assertAbsent(src, new RegExp(junctionPascal), `${rel}: no ${junctionPascal} after the junction YAML is removed`);
        if (rel.endsWith('.service.ts')) {
          assertAbsent(src, /forwardRef/, `${rel}: no forwardRef after the junction YAML is removed`);
        }
      }
      // The junction's own folder is the author's to delete, as an entity's is. With no YAML the junction is out of the
      // manifest, so its leftover repository has no scope to read and doesn't compile (LINK-1). With the folder gone,
      // `tsc` proves nothing else still reaches for it.
      for (const f of removed) {
        const folder = path.join(dir, P.modules, emittedDir(pluralize(f.replace(/\.yaml$/, ''))));
        if (!fs.existsSync(folder)) throw new Error(`no generated junction folder at ${folder}`);
        fs.rmSync(folder, { recursive: true });
      }
      const tscAfter = runSilent('bunx tsc --noEmit --skipLibCheck', dir);
      const afterErrors = tscGateErrors({ code: tscAfter.code, output: tscAfter.out + tscAfter.err }, dir);
      if (afterErrors.length > 0) {
        for (const line of afterErrors) console.error(line);
        logError(`${afterErrors.length} typecheck errors after removing the junction YAML`);
        exitCode = 1;
      } else {
        log('JUNC-0: removal OK (fan-out gone from both parents, tsc OK)');
      }
    }

    // 13. JUNC-0 order swap — a second project with the junction YAMLs present
    // before the first `entity new`. The parents must already equal step 12's
    // reference after that first `entity new` (no `junction new` yet — the
    // order-independence claim), and still after `junction new`.
    if (exitCode === 0 && reference) {
      log('JUNC-0: order swap — bootstrapping with junction YAMLs before entity new');
      const swapped = await bootstrapJunctionProject({
        scenario: scenarioArg,
        runtime: runtimeArg,
        layout: layoutArg,
        junctionsFirst: true,
        afterEntityNew: (dir) =>
          assertParentsIdentical(dir, scenarioArg, reference!, 'junction YAMLs → entity (before junction new)'),
        log,
      });
      try {
        assertParentsIdentical(swapped.projectDir, scenarioArg, reference, 'junction YAMLs → entity → junction');
      } finally {
        swapped.cleanup();
      }
    }

  } catch (err: unknown) {
    logError(err instanceof Error ? err.message : String(err));
    if (err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    exitCode = 1;
  } finally {
    if (result) result.cleanup();
  }

  if (exitCode === 0) {
    log(`smoke-junction PASS (${scenarioArg}/${runtimeArg}/${layoutArg})`);
  } else {
    log(`smoke-junction FAIL (${scenarioArg}/${runtimeArg}/${layoutArg})`);
  }
  return exitCode;
}

main().then((code) => process.exit(code));
