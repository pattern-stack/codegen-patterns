/**
 * emitJobHandlers write-orchestration tests (RFC-0005, breakdown #7b).
 *
 * Verifies the file layout + the seam-split write semantics: the @generated base
 * reflows on every run (byte-idempotent), and the emit-once subclass is written
 * once then skipped (author edits survive regen).
 */

import { describe, it, expect, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readFileSync as read } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { JobDefinitionSchema, type JobDefinition } from '../../schema/job-definition.schema';
import { emitJobHandlers, jobLoadRejections, jobSubsystemRejections } from '../../cli/shared/emit-jobs';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = resolve(__dirname, '../../cli/index.ts');
const FIXTURE_DIR = resolve(__dirname, '../../../test/fixtures/jobs');
const loadJob = (name: string): JobDefinition =>
	JobDefinitionSchema.parse(parseYaml(read(resolve(FIXTURE_DIR, name), 'utf8')));

const drivePoll = loadJob('drive_poll.yaml');
const reconcilePoll = loadJob('reconcile_poll.yaml');
const inboundSync = loadJob('inbound_sync.yaml');

const tmpDirs: string[] = [];
function tmpJobsDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'emit-jobs-'));
	tmpDirs.push(dir);
	return dir;
}
afterEach(() => {
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
});

describe('emitJobHandlers', () => {
	it('writes a @generated base + an emit-once subclass per job', () => {
		const dir = tmpJobsDir();
		const res = emitJobHandlers({ jobs: [drivePoll, reconcilePoll], jobsHandlersDir: dir });
		expect(res.basesWritten).toHaveLength(2);
		expect(res.scaffoldsWritten).toHaveLength(2);
		expect(res.scaffoldsSkipped).toEqual([]);
		expect(existsSync(join(dir, 'drive_poll.job.generated.ts'))).toBe(true);
		expect(existsSync(join(dir, 'drive_poll.job.ts'))).toBe(true);
		expect(readFileSync(join(dir, 'drive_poll.job.generated.ts'), 'utf8')).toContain('@generated');
	});

	// Through the command: the registry is written before the YAML jobs' files under Nest, so `entity new` hands it what it
	// is about to write (`plannedJobs`). Without that, a job is listed from the second run on.
	for (const [wiring, target] of [
		['Nest', ''],
		['pattern-stack', 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: none }\n'],
	] as const) {
		it(`the first \`entity new\` lists the jobs it just wrote, and the next writes the same, under ${wiring} (review #969)`, () => {
			const root = tmpJobsDir();
			const write = (rel: string, text: string) => {
				mkdirSync(dirname(join(root, rel)), { recursive: true });
				writeFileSync(join(root, rel), text);
			};
			write('codegen.config.yaml', `runtime: package\n${target}subsystems: { install: [events, jobs, bridge, integration] }\n`);
			write('entities/note.yaml', 'entity:\n  name: note\n  plural: notes\nfields:\n  title: { type: string }\n');
			write(
				'definitions/jobs/note_poll.yaml',
				'type: note_poll\npool: batch\ntriggers:\n  - schedule: { every: 15m, align: true }\narms:\n  - kind: poll\n    domain: note\n    read:\n' +
					'      mode: poll\n      poll:\n        cursor: { kind: timestamp, field: updated_at }\n      mapping:\n        - { source: id, target: external_id }\n',
			);
			grantEverything(root);
			const run = () => {
				const { status, stdout, stderr } = spawnSync('bun', [CLI, 'entity', 'new', '--all'], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
				expect({ status, out: status === 0 ? '' : stdout + stderr }).toEqual({ status: 0, out: '' });
				return readFileSync(join(root, 'src/generated/jobs.ts'), 'utf8');
			};
			const first = run();
			expect(first).toContain('notePollJob');
			expect(run()).toBe(first);
		}, 60_000);
	}

	it('reflows the base but PRESERVES author edits to the subclass on re-emit', () => {
		const dir = tmpJobsDir();
		emitJobHandlers({ jobs: [drivePoll], jobsHandlersDir: dir });
		const subPath = join(dir, 'drive_poll.job.ts');
		// Simulate an author edit to the emit-once subclass.
		writeFileSync(subPath, '// AUTHOR EDIT — do not clobber\n', 'utf8');

		const res2 = emitJobHandlers({ jobs: [drivePoll], jobsHandlersDir: dir });
		// The subclass is skipped (author edit survives); the base reflows.
		expect(res2.scaffoldsSkipped).toEqual([subPath]);
		expect(res2.scaffoldsWritten).toEqual([]);
		expect(readFileSync(subPath, 'utf8')).toBe('// AUTHOR EDIT — do not clobber\n');
		expect(readFileSync(join(dir, 'drive_poll.job.generated.ts'), 'utf8')).toContain('defineDrivePollJob');
	});

	it('dryRun computes paths without writing', () => {
		const dir = tmpJobsDir();
		const res = emitJobHandlers({ jobs: [drivePoll], jobsHandlersDir: dir, dryRun: true });
		expect(res.basesWritten).toHaveLength(1);
		expect(existsSync(join(dir, 'drive_poll.job.generated.ts'))).toBe(false);
	});
});

describe('jobLoadRejections (JOBS-2, #664)', () => {
	it('an issue with no path — file null, no stale base derived', () => {
		const dir = mkdtempSync(join(tmpdir(), 'job-rej-'));
		try {
			const rejections = jobLoadRejections(
				[
					{ severity: 'error', type: 'parse_error', message: 'first' },
					{ severity: 'error', type: 'schema_error', message: 'second' },
					{ severity: 'warning', type: 'no_files', message: 'ignored' },
				],
				dir,
			);
			expect(rejections).toEqual([{ file: null, message: 'first', details: ['second'] }]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('jobSubsystemRejections (#745)', () => {
	const missing = (job: string, arm: string, kind: string) =>
		`job '${job}' arm '${arm}' (kind: ${kind}) has a \`read:\` block, which types against the integration subsystem — not installed. Run \`codegen subsystem install integration\`.`;

	it('integration installed — no rejection', () => {
		expect(
			jobSubsystemRejections([drivePoll, inboundSync], new Set(['jobs', 'integration']), '/p/definitions/jobs'),
		).toEqual([]);
	});

	it('integration not installed — one rejection per job: the first arm is the message, the rest are details', () => {
		expect(
			jobSubsystemRejections([drivePoll, inboundSync], new Set(['events', 'jobs', 'bridge']), '/p/definitions/jobs'),
		).toEqual([
			{
				file: '/p/definitions/jobs/drive_poll.yaml',
				message: missing('drive_poll', drivePoll.arms[0]!.domain, 'poll'),
				details: [],
			},
			{
				file: '/p/definitions/jobs/inbound_sync.yaml',
				message: missing('inbound_sync', 'message', 'realtime'),
				details: inboundSync.arms.slice(1).map((a) => missing('inbound_sync', a.domain, a.kind)),
			},
		]);
	});

	it('no jobs — no rejection, whatever is installed', () => {
		expect(jobSubsystemRejections([], new Set(), '/p/definitions/jobs')).toEqual([]);
	});
});
