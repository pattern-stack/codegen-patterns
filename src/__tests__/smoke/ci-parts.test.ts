/**
 * CI runs `just test-all` and `just test-integration` in parts, side by side. A part that a list forgets, or a file that no
 * part takes, is a test that silently runs nowhere, so this holds the three lists to each other (the justfile's parts, the
 * recipe that is all of them, the workflow's matrix) and the two checks `main` asks for to every part. It runs twice in CI:
 * with the unit tests, and in the job `test-all` itself, because a part that is gone can't say so. That job installs no
 * packages, so this file imports none.
 */
import { YAML } from 'bun';
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_GATES, LEGS } from '../../../test/scaffold/integration-legs';

const REPO = path.resolve(import.meta.dir, '../../..');

interface Job {
	name: string;
	if?: string;
	needs?: string[];
	strategy?: { matrix: { part: string[] } };
	steps: { name?: string; run?: string; env?: Record<string, string> }[];
}
const WORKFLOW = YAML.parse(fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8')) as { on: unknown; jobs: Record<string, Job> };
const JOBS = WORKFLOW.jobs;
const runs = (job: Job) => job.steps.flatMap((s) => (s.run === undefined ? [] : [s.run]));

/** The justfile as `just` reads it: each recipe's dependencies, an argument kept beside its name (`test-unit 1/4`), and its lines. */
const { stdout: dump, status: dumped, stderr: dumpSaid } = spawnSync('just', ['--justfile', path.join(REPO, 'justfile'), '--dump', '--dump-format', 'json'], { encoding: 'utf8' });
if (dumped !== 0 || !dump.trimEnd().endsWith('}')) throw new Error(`just --dump came back unfinished: exit ${dumped}, ${dump.length} characters. ${dumpSaid}`);
const { recipes } = JSON.parse(dump) as {
	recipes: Record<string, { dependencies: { recipe: string; arguments: string[] }[]; body: (string | unknown[])[][] }>;
};
const RECIPES = new Map(Object.entries(recipes).map(([name, r]) => [name, r.dependencies.map((d) => [d.recipe, ...d.arguments].join(' '))]));
const allLines = (name: string) => recipes[name]!.body.map((line) => line.map((text) => (typeof text === 'string' ? text : '{{…}}')).join(''));
/** Without the comments: a gate's line that is commented out runs nothing. */
const lines = (name: string) => allLines(name).filter((line) => !/^\s*@?#(?!!)/.test(line));
/**
 * Lines whose red `just` never sees: it goes on after one that begins with `-`, and takes the exit of a pipe's or a `;` list's
 * last command. `||` is for the two recipes named, which are red all the same: `[ … ] || (install)`, and `each`'s own count.
 */
const FORGIVES = /^@?-|\|\||;|(^|[^|])\|([^|]|$)|&\s*$/;
const MAY_SAY_OR: Record<string, RegExp> = { 'test-studio': /^\[ -d "[^"]+" \] \|\| \(cd "[^"]+" && bun install\)$/ };
/** The two checks: the recipe that is all its parts, the prefix of a part, the job that runs them and the job `main` asks for. */
const CHECKS = [
	{ all: 'test-all', prefix: 'test-part-', matrix: 'part', gate: 'test' },
	{ all: 'test-integration', prefix: 'test-integration-part-', matrix: 'integration-part', gate: 'integration' },
] as const;
const partsOf = (prefix: string) => [...RECIPES.keys()].filter((name) => name.startsWith(prefix));
const PARTS = CHECKS.flatMap(({ prefix }) => partsOf(prefix));
/** What a part runs. `each` stands for the recipes it is given. */
const inParts = PARTS.flatMap((part) => RECIPES.get(part)!.flatMap((dep) => (dep.startsWith('each ') ? dep.split(' ').slice(1) : [dep])));

/** Test recipes that are in no part on purpose, and who runs each. */
const ELSEWHERE: Record<string, string> = {
	'test-all': 'the parts, one after another',
	'test-integration': 'its parts, one after another',
	'test-unit': 'in the parts by shard',
	'test-post-publish': '`just publish-ci` runs the same before it publishes',
	'test-integration-quick': 'the parts `scaffold` and `apps` without generating again, for work at the desk',
	'test-parity-hono': 'the part `apps` runs it, with its Postgres',
	'test-family': 'three files of the part `scaffold`, by hand',
	'typecheck-baseline': '`test-baseline` runs it',
	baseline: 'no test: it writes the snapshots',
	compare: '`test-baseline` runs it',
	'publish-ci': 'the job `publish` runs it',
	'refresh-integration-fixture': 'no test: it copies a fixture, and says which test to run after',
};

describe('each check runs in parts, and CI runs every one', () => {
	test.each([...CHECKS])('the justfile, `$all` and the workflow name the same parts', ({ all, prefix, matrix }) => {
		const parts = partsOf(prefix).sort();
		expect(parts.length).toBeGreaterThan(1);
		expect([...RECIPES.get(all)!].sort()).toEqual(parts);
		expect(JOBS[matrix]!.strategy!.matrix.part.map((part) => `${prefix}${part}`).sort()).toEqual(parts);
		expect(runs(JOBS[matrix]!)).toContain(`just ${prefix}\${{ matrix.part }}`);
	});

	test('nothing in the workflow skips a job or a step, or forgives a red one', () => {
		const found: string[] = [];
		const walk = (value: unknown, at: string): void => {
			if (value === null || typeof value !== 'object') return;
			for (const [key, child] of Object.entries(value)) {
				const here = at ? `${at}.${key}` : key;
				if (['if', 'continue-on-error', 'fail-fast', 'include', 'exclude', 'shell', 'defaults'].includes(key)) found.push(`${here}: ${child}`);
				walk(child, here);
			}
		};
		walk(JOBS, '');
		const upload = JOBS.part!.steps.findIndex((s) => s.name === 'Upload test artifacts on failure');
		expect(found.sort()).toEqual(
			[
				'part.strategy.fail-fast: false',
				`part.steps.${upload}.if: failure()`,
				'test.if: always()',
				'integration-part.strategy.fail-fast: false',
				'integration.if: always()',
				"publish.if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
			].sort(),
		);
		// Every pull request, whatever its base: one in a stack needs the check too.
		expect(WORKFLOW.on).toEqual({ pull_request: null, push: { branches: ['main'] }, workflow_dispatch: null });
	});

	test('every test recipe is in exactly one part, or CI runs it elsewhere', () => {
		const isGate = (name: string) => /test|smoke|typecheck/.test(name) || lines(name).some((line) => /\bbun test(\s|\/\S*run-)/.test(line));
		const gates = [...RECIPES.keys()].filter((name) => isGate(name) && !PARTS.includes(name));
		expect(gates.length).toBeGreaterThan(25);
		const times = (name: string) => inParts.filter((dep) => dep === name).length;
		expect(gates.filter((name) => times(name) !== (name in ELSEWHERE ? 0 : 1))).toEqual([]);
		expect(Object.keys(ELSEWHERE).filter((name) => !RECIPES.has(name))).toEqual([]);
		// A gate that can't fail, and one that runs nothing.
		const run = [...gates, ...PARTS].filter((name) => !(name in ELSEWHERE));
		expect(run.filter((name) => lines(name).some((line) => FORGIVES.test(line) && !MAY_SAY_OR[name]?.test(line)))).toEqual([]);
		expect(run.filter((name) => !RECIPES.get(name)!.length && lines(name).every((line) => /^\s*$/.test(line)))).toEqual([]);
	});

	test('every file and leg that needs Docker is in one part', () => {
		const said = [...RECIPES.keys()].flatMap((name) => (inParts.includes(name) || PARTS.includes(name) ? lines(name) : [])).join('\n');
		// What bun takes for a test file, in a folder below too.
		const files = (fs.readdirSync(path.join(REPO, 'test/integration'), { recursive: true }) as string[]).filter((file) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(file));
		expect(files.length).toBeGreaterThan(5);
		const times = (text: string) => said.split(text).length - 1;
		expect(files.filter((file) => times(`/test/integration/${file}"`) !== 1)).toEqual([]);
		expect(times('run-integration.ts')).toBe(LEGS.length);
		expect(LEGS.filter((leg) => !new RegExp(`run-integration\\.ts --only ${leg}$`, 'm').test(said))).toEqual([]);
	});

	test('the leg `apps` runs every smoke that takes a Postgres, each once', () => {
		const smokes = fs.readdirSync(path.join(REPO, 'test/smoke')).filter((file) => /^run-.*\.ts$/.test(file));
		const takes = smokes.filter((file) => fs.readFileSync(path.join(REPO, 'test/smoke', file), 'utf8').includes("'--postgres'"));
		expect(takes.length).toBeGreaterThan(2);
		expect(APP_GATES.map(({ script }) => script).sort()).toEqual(takes.sort());
	});

	test('a part that needs Docker builds the two packages first: no other part does it for it', () => {
		for (const part of partsOf('test-integration-part-')) expect([part, RECIPES.get(part)!.slice(0, 2)]).toEqual([part, ['build-jobs', 'build-wiring']]);
	});

	test('`each` runs every recipe it is given, and is red when any was', () => {
		const each = (...names: string[]) => spawnSync('just', ['--justfile', path.join(REPO, 'justfile'), 'each', ...names], { encoding: 'utf8' });
		const red = each('no-such-a', 'no-such-b');
		expect(red.status).toBe(1);
		expect(red.stderr).toContain('red: no-such-a no-such-b');
		// `--list` stands for a recipe that passes.
		expect(each('--list').status).toBe(0);
		expect(each('no-such-a', '--list').status).toBe(1);
	});

	test('the unit parts are every shard of one count, each once', () => {
		const shards = inParts.flatMap((dep) => /^test-unit (\d+)\/(\d+)$/.exec(dep) ?? []).filter((_, i) => i % 3 !== 0).map(Number);
		const pairs = shards.flatMap((n, i) => (i % 2 === 0 ? [[n, shards[i + 1]!]] : []));
		expect(pairs.length).toBeGreaterThan(1);
		expect(pairs).toEqual(pairs.map((_, i) => [i + 1, pairs.length]));
		expect(recipes['test-unit']!.body).toEqual([
			['bun test --timeout 30000 --shard=', [['variable', 'shard']], ' "', [['call', 'justfile_directory']], '/src/__tests__/"'],
		]);
	});

	test('bun deals each file to exactly one shard', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shards-'));
		try {
			const files = Array.from({ length: 11 }, (_, i) => `${'ab'[i % 2]}/f${i}.${i % 3 ? 'test' : 'spec'}.ts`);
			for (const file of files) {
				fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
				fs.writeFileSync(path.join(dir, file), `import { test } from 'bun:test';\ntest('x', () => console.log('ran ${file}'));\n`);
			}
			const ran = [1, 2, 3, 4].flatMap((n) => {
				const { status, stdout } = spawnSync(process.execPath, ['test', `--shard=${n}/4`, `${dir}/`], { cwd: dir, encoding: 'utf8' });
				expect(status).toBe(0);
				return [...stdout.matchAll(/^ran (\S+)$/gm)].map((m) => m[1]!);
			});
			expect(ran.sort()).toEqual(files.sort());
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.each([...CHECKS])('the check `main` asks for: $all', ({ all, matrix, gate }) => {
	const named = Object.values(JOBS).filter((job) => job.name === all);

	test('is one job by that name, which always runs and needs the parts', () => {
		expect(named).toEqual([JOBS[gate]!]);
		expect(named[0]).toMatchObject({ needs: [matrix], if: 'always()' });
	});

	test('passes only when every part did', () => {
		const step = named[0]!.steps[0]!;
		expect(step.env).toEqual({ PARTS: `\${{ needs.${matrix}.result }}` });
		// As GitHub runs a step.
		const exit = (PARTS: string) => spawnSync('bash', ['-e', '-c', step.run!], { env: { ...process.env, PARTS } }).status;
		expect(exit('success')).toBe(0);
		for (const result of ['failure', 'cancelled', 'skipped', '']) expect([result, exit(result)]).toEqual([result, 1]);
	});

});

test('the job `test-all` runs this file itself: with the part that holds it gone, nothing else would', () => {
	expect(runs(JOBS.test!)).toContain(`bun test ${path.relative(REPO, import.meta.path)}`);
});

test('both checks stand before a publish', () => {
	expect(JOBS.publish!.needs).toEqual(CHECKS.map(({ gate }) => gate));
});
