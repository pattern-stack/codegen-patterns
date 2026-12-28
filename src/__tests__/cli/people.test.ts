/**
 * PEOPLE-1 through the CLI: an app with its own `user` and `member` writes `seen_through: member` on `user`, and `entity new` of
 * that one file changes what reads the person: their repository, the purchase's references and shapes, the manifest, a kind's upsert.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const text = { type: 'string', required: true };
const to = (target: string, foreign_key = `${target}_id`, more: Record<string, unknown> = {}) => ({ type: 'belongs_to', target, foreign_key, ...more });
const entity = (name: string, more: Record<string, unknown>) => ({ entity: { name, plural: `${name}s` }, fields: { title: text }, ...more });
/** A person is a base here, so that a kind of one is there too. */
const user = entity('user', {
	discriminator: 'kind',
	tenant_scoped: false,
	api: false,
	fields: { kind: { type: 'enum', choices: ['driver', 'guest'], required: true }, name: text, email: text },
	shapes: { reference: ['name'] },
	unique_indexes: [{ fields: ['email'], natural_key: true }],
});
const entities = {
	household: entity('household', {}),
	user,
	driver: entity('driver', { inherits: 'user', api: false, fields: { licence: text } }),
	member: entity('member', { tenant_scoped: true, relationships: { household: to('household'), user: to('user') } }),
	purchase: entity('purchase', { tenant_scoped: true, relationships: { household: to('household'), paid_by: to('user', 'paid_by_id'), driven_by: to('driver', 'driven_by_id') } }),
	bare: entity('bare', { tenant_scoped: true, relationships: { household: to('household') } }),
};

function codegen(cwd: string, ...args: string[]): string {
	const { exitCode, stdout, stderr } = Bun.spawnSync(['bun', CLI, ...args, '--json'], { cwd, env: { ...process.env, NO_COLOR: '1' } });
	const said = `${stdout.toString()}${stderr.toString()}`;
	if (exitCode !== 0) throw new Error(`codegen ${args.join(' ')}: ${said}`);
	return said;
}
function read(root: string, name: string): string {
	const found = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => path.basename(file) === name);
	expect(found).toHaveLength(1);
	return fs.readFileSync(path.join(root, found[0]!), 'utf8');
}

describe('entity new of a person who is now seen through a membership (PEOPLE-1)', () => {
	it('gives the person their scope, and what names them its check and their name', () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'people-cli-'));
		dirs.push(root);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'runtime: package\ntenancy: { column: household_id }\n');
		fs.mkdirSync(path.join(root, 'entities'));
		const write = (name: string, doc: unknown) => fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), yaml.stringify(doc));
		for (const [name, doc] of Object.entries(entities)) write(name, doc);
		grantEverything(root);
		codegen(root, 'entity', 'new', '--all', '--force');
		// The error alone says nothing: every kind's upsert names it, for a row it left alone and can't read.
		const checksWhoMayWrite = 'setWhere: and(this.scopeAnd(), ';
		expect(read(root, 'user.repository.ts')).not.toContain('seenThrough');
		expect(read(root, 'driver.repository.ts')).not.toContain(checksWhoMayWrite);
		expect(read(root, 'purchase.repository.ts')).not.toContain('_REFERENCES');
		expect(read(root, 'purchase.shapes.ts')).not.toContain('UserReferenceSchema');
		expect(read(root, 'public.ts')).not.toContain('paidBy:');
		const bare = read(root, 'bare.repository.ts');

		write('user', { ...user, seen_through: 'member' });
		grantEverything(root);
		codegen(root, 'entity', 'new', 'entities/user.yaml', '--force');

		const manifest = read(root, 'relations.ts');
		expect(manifest).toContain(
			"seenThrough: { table: schema.members, key: 'userId', scope: { tenantScoped: true, tenantColumn: 'householdId', softDelete: false, userTracking: false } }",
		);
		expect(manifest).toContain("{ table: schema.users, key: 'paidById', scope: USERS_SCOPE },");
		expect(manifest).not.toContain('MEMBERS_REFERENCES');
		// The same object as the manifest's: `scopeConditions` leaves a condition out by identity.
		expect(read(root, 'user.repository.ts')).toContain('seenThrough: USERS_SCOPE.seenThrough,');
		// A kind's upsert finds a person by their email, so one its caller can't see must be refused.
		expect(read(root, 'driver.repository.ts')).toContain(checksWhoMayWrite);
		expect(read(root, 'purchase.repository.ts')).toContain('references: PURCHASES_REFERENCES,');
		const shapes = read(root, 'purchase.shapes.ts');
		expect(shapes).toContain('paidBy: UserReferenceSchema.nullable()');
		expect(shapes).toContain('drivenBy: DriverReferenceSchema.nullable()');
		// `public<Entity>` keeps the same (HTTP-1).
		const shown = read(root, 'public.ts');
		expect(shown).toContain("paidBy: 'user.reference'");
		expect(shown).toContain("drivenBy: 'driver.reference'");
		expect(read(root, 'bare.repository.ts')).toBe(bare);
	}, 120_000);
});
