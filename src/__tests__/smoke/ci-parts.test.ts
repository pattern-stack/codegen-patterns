/**
 * CI runs `just test-all` in parts, side by side. A part that a list forgets, or a file that no shard takes, is a test that
 * silently runs nowhere, so this holds the three lists to each other (the justfile's parts, `test-all`, the workflow's
 * matrix) and the check `main` asks for to every part. It runs twice in CI: with the unit tests, and in the job `test-all`
 * itself, because a part that is gone can't say so. That job installs no packages, so this file imports none.
 */
import { YAML } from 'bun';
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
const { stdout: dump } = spawnSync('just', ['--justfile', path.join(REPO, 'justfile'), '--dump', '--dump-format', 'json'], { encoding: 'utf8' });
const { recipes } = JSON.parse(dump) as {
	recipes: Record<string, { dependencies: { recipe: string; arguments: string[] }[]; body: (string | unknown[])[][] }>;
};
const RECIPES = new Map(Object.entries(recipes).map(([name, r]) => [name, r.dependencies.map((d) => [d.recipe, ...d.arguments].join(' '))]));
const lines = (name: string) => recipes[name]!.body.map((line) => line.map((text) => (typeof text === 'string' ? text : '{{…}}')).join(''));
const PARTS = [...RECIPES.keys()].filter((name) => name.startsWith('test-part-'));
const inParts = PARTS.flatMap((part) => RECIPES.get(part)!);

/** Test recipes that are in no part on purpose, and who runs each. A step of the integration job needs no row. */
const ELSEWHERE: Record<string, string> = {
	'test-all': 'the parts, one after another',
	'test-unit': 'in the parts by shard',
	'test-post-publish': '`just publish-ci` runs the same before it publishes',
	'test-integration-quick': '`test-integration` without generating again, for work at the desk',
	'test-parity-hono': '`test-integration` runs it, with its Postgres',
	'test-family': 'three files of `test-integration`, by hand',
	'typecheck-baseline': '`test-baseline` runs it',
	baseline: 'no test: it writes the snapshots',
	compare: '`test-baseline` runs it',
	'publish-ci': 'the job `publish` runs it',
	'refresh-integration-fixture': 'no test: it copies a fixture, and says which test to run after',
};

describe('test-all runs in parts, and CI runs every one', () => {
	test('the justfile, `test-all` and the workflow name the same parts', () => {
		expect(PARTS.length).toBeGreaterThan(1);
		expect([...RECIPES.get('test-all')!].sort()).toEqual([...PARTS].sort());
		expect(JOBS.part!.strategy!.matrix.part.map((part) => `test-part-${part}`).sort()).toEqual([...PARTS].sort());
		expect(runs(JOBS.part!)).toContain('just test-part-${{ matrix.part }}');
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
				"publish.if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
			].sort(),
		);
		// Every pull request, whatever its base: one in a stack needs the check too.
		expect(WORKFLOW.on).toEqual({ pull_request: null, push: { branches: ['main'] }, workflow_dispatch: null });
	});

	test('every test recipe is in exactly one part, or CI runs it elsewhere', () => {
		const integration = runs(JOBS.integration!).map((run) => run.replace(/^just /, ''));
		const isGate = (name: string) => /test|smoke|typecheck/.test(name) || lines(name).some((line) => /\bbun test(\s|\/\S*run-)/.test(line));
		const gates = [...RECIPES.keys()].filter((name) => isGate(name) && !name.startsWith('test-part-'));
		expect(gates.length).toBeGreaterThan(25);
		const times = (name: string) => inParts.filter((dep) => dep === name).length;
		const ranElsewhere = (name: string) => name in ELSEWHERE || integration.includes(name);
		expect(gates.filter((name) => times(name) !== (ranElsewhere(name) ? 0 : 1))).toEqual([]);
		expect(Object.keys(ELSEWHERE).filter((name) => !RECIPES.has(name))).toEqual([]);
		// A gate that can't fail: `just` goes on after a line that begins with `-`, however it ended. And one that runs nothing.
		const run = gates.filter((name) => !(name in ELSEWHERE));
		expect(run.filter((name) => lines(name).some((line) => /^@?-|\|\|\s*(true|:)/.test(line)))).toEqual([]);
		expect(run.filter((name) => !RECIPES.get(name)!.length && lines(name).every((line) => /^\s*(#|$)/.test(line)))).toEqual([]);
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

describe('the check `main` asks for', () => {
	const gate = Object.values(JOBS).filter((job) => job.name === 'test-all');

	test('is one job by that name, which always runs and needs the parts', () => {
		expect(gate).toHaveLength(1);
		expect(gate[0]).toMatchObject({ needs: ['part'], if: 'always()' });
	});

	test('passes only when every part did', () => {
		const step = gate[0]!.steps[0]!;
		expect(step.env).toEqual({ PARTS: '${{ needs.part.result }}' });
		// As GitHub runs a step.
		const exit = (PARTS: string) => spawnSync('bash', ['-e', '-c', step.run!], { env: { ...process.env, PARTS } }).status;
		expect(exit('success')).toBe(0);
		for (const result of ['failure', 'cancelled', 'skipped', '']) expect([result, exit(result)]).toEqual([result, 1]);
	});

	test('runs this file itself: with the part that holds it gone, nothing else would', () => {
		expect(runs(gate[0]!)).toContain(`bun test ${path.relative(REPO, import.meta.path)}`);
	});

	test('stands before a publish, with the integration job', () => {
		expect(JOBS.publish!.needs).toEqual(['test', 'integration']);
		expect(JOBS.test).toBe(gate[0]!);
	});
});
