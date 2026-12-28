/**
 * TEN-2 through the real CLI: a render of one entity that says who the tenant is renders the tenant's own table with it, and a set
 * that doesn't say which entity is the tenant is not generated at all.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const HOUSEHOLD = '{ type: belongs_to, target: household, foreign_key: household_id }';

const ENTITIES: Record<string, string> = {
	household: 'entity: { name: household, plural: households }\nfields:\n  name: { type: string }\n',
	task: `entity: { name: task, plural: tasks }\ntenant_scoped: true\nrelationships:\n  household: ${HOUSEHOLD}\nfields:\n  title: { type: string }\n`,
	address:
		'entity: { name: address, plural: addresses }\nrelationships:\n' +
		'  household: { type: part_of, target: household, foreign_key: household_id, inverse: addresses }\nfields:\n  street: { type: string }\n',
	country: 'entity: { name: country, plural: countries }\nfields:\n  name: { type: string }\n',
};
const ACCESS =
	'access:\n  roles:\n    member:\n      about: Does the work.\n      grants:\n' +
	['household', 'task', 'country'].map((entity) => `        - { entity: ${entity}, actions: [read, create, update, delete] }\n`).join('') +
	'  default_role: member\n';

let root: string;
beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-entity-render-'));
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: vendored\ntenancy:\n  column: household_id\n${ACCESS}`);
	for (const [name, yaml] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), yaml);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function dryRun(entity: string): { exitCode: number; payload: any } {
	const ran = Bun.spawnSync(['bun', CLI, 'entity', 'new', `entities/${entity}.yaml`, '--dry-run', '--json', '--cwd', root], { cwd: root });
	return { exitCode: ran.exitCode, payload: JSON.parse(ran.stdout.toString()) };
}
const rendered = (entity: string): string[] => dryRun(entity).payload.entities.map((e: { name: string }) => e.name).sort();

describe("the tenant's own table, through `entity new` (TEN-2)", () => {
	it('a render of `task` alone renders `household` and its part; one of `country` alone does not', () => {
		expect(rendered('task')).toEqual(['address', 'household', 'task']);
		expect(rendered('country')).toEqual(['country']);
	}, 60_000);

	it("nothing is generated while the set doesn't say which entity is the tenant", () => {
		const task = path.join(root, 'entities/task.yaml');
		const address = path.join(root, 'entities/address.yaml');
		fs.writeFileSync(task, ENTITIES.task!.replace(`relationships:\n  household: ${HOUSEHOLD}\n`, ''));
		fs.rmSync(address);
		try {
			const { exitCode, payload } = dryRun('country');
			expect(exitCode).toBe(1);
			expect(JSON.stringify(payload)).toContain("Is 'household' the tenant?");
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
		} finally {
			fs.writeFileSync(task, ENTITIES.task!);
			fs.writeFileSync(address, ENTITIES.address!);
		}
	}, 60_000);
});
