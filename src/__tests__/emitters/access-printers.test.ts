/**
 * The access printers (ACCESS-1): `permissions.ts` at its edges (no entity, no `access:` block), and the rule every
 * emitted file follows for lib globals (#813).
 */

import { describe, expect, it } from 'bun:test';

import { renderAccessMarkdown, renderPermissionsModule, ticksByChain } from '../../emitters/access';
import { accessOf, entity, oneRole } from '../derived/access/_access';

describe('permissions.ts', () => {
	it('with no entity and no `access:` block is still a module: empty arrays, a null default role', () => {
		const text = renderPermissionsModule(accessOf([]));
		expect(text).toContain('export const PERMISSIONS = [] as const;');
		expect(text).toContain('export const ROLES = [] as const;');
		expect(text).toContain('export const DEFAULT_ROLE: Role | null = null;');
		expect(text).toContain('export const ROLE_GRANTS = {} as const satisfies globalThis.Readonly<\n\tglobalThis.Record<Role,');
	});

	it('lists each role with what it is granted and on which rows, a role with nothing as an empty object', () => {
		const text = renderPermissionsModule(
			accessOf([entity('task')], {
				access: {
					default_role: 'member',
					roles: { member: { about: 'Reads.', grants: [{ entity: 'task', actions: ['read'] }] }, guest: { about: 'Nothing yet.' } },
					nobody: ['task.create', 'task.update', 'task.delete'],
				},
			}),
		);
		expect(text).toContain("export const DEFAULT_ROLE: Role | null = 'member';");
		expect(text).toContain("\tmember: {\n\t\t'task.read': ['tenant'],\n\t},\n\tguest: {},\n}");
	});

	it('names lib globals through globalThis, so an entity called `record` cannot shadow one (#813)', () => {
		const text = renderPermissionsModule(accessOf([entity('record')], { access: oneRole([{ entity: 'record', actions: ['read', 'create', 'update', 'delete'] }]) }));
		expect(text).toContain("'record.read',");
		expect(text.match(/(?<!globalThis\.)\b(Record|Readonly|Partial)</g)).toBeNull();
	});
});

describe('ACCESS.md', () => {
	it('says so when the project declares no roles', () => {
		const text = renderAccessMarkdown(accessOf([entity('task')]));
		expect(text).toContain('No `access:` block in codegen.config.yaml');
		expect(text).toContain('| task.read |');
		expect(text).not.toContain('## Roles');
	});

	it('says an actor with no role is refused when there is no default_role', () => {
		const text = renderAccessMarkdown(accessOf([entity('task')], { access: oneRole([{ entity: 'task', actions: ['read', 'create', 'update', 'delete'] }]) }));
		expect(text).toContain('There is no `default_role`: an actor whose way in names no role holds nothing.');
	});
});

describe('ticksByChain', () => {
	it("groups one role's ticks by the chain that granted them", () => {
		const access = accessOf([entity('task'), entity('note')], {
			access: {
				grant_sets: { see: { about: 'Read.', grants: [{ entity: 'task', actions: ['read'] }, { entity: 'note', actions: ['read'] }] } },
				roles: { member: { about: 'M.', grants: ['see', { entity: 'task', actions: ['update'] }] } },
			},
		});
		expect(ticksByChain(access.table.ticks, 'member')).toEqual([
			{ chain: 'member ← see', permissions: ['note.read', 'task.read'] },
			{ chain: 'member', permissions: ['task.update'] },
		]);
	});
});
