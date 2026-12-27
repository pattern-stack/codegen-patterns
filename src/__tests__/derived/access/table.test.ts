/**
 * The resolved table (ADR-049 §4, ACCESS-1): role × permission with where each tick came from, and every refusal by
 * name. Each error test asserts the message's subject, not just that something failed.
 */

import { describe, expect, it } from 'bun:test';

import { formatChain, type ProjectAccess } from '../../../derived/access';
import { accessOf, entity, messages, oneRole, partOf } from './_access';

const work = (name: string, extra = {}) => entity(name, extra, { context: 'work' });
const ALL = ['read', 'create', 'update', 'delete'];

const grantedTo = (access: ProjectAccess, role: string) => access.table.roles.find((r) => r.name === role)!.permissions;
const why = (access: ProjectAccess, role: string, permission: string) =>
	(access.table.ticks.find((t) => t.role === role && t.permission === permission)?.via ?? []).map((c) => c.label);

describe('grants', () => {
	it('a line grants exactly the actions it names on the entity it names', () => {
		const access = accessOf([entity('task'), entity('note')], { access: oneRole([{ entity: 'task', actions: ['read', 'update'] }], { nobody: ['task.create', 'task.delete', 'note.read', 'note.create', 'note.update', 'note.delete'] }) });
		expect(grantedTo(access, 'member')).toEqual(['task.read', 'task.update']);
		expect(why(access, 'member', 'task.read')).toEqual(['member']);
		expect(access.issues).toEqual([]);
	});

	it('a grant set is expanded, and the tick says it came through the set', () => {
		const access = accessOf([entity('task')], {
			access: {
				grant_sets: { run_tasks: { about: 'Everything on a task.', grants: [{ entity: 'task', actions: ALL }] } },
				roles: { member: { about: 'Does the work.', grants: ['run_tasks'] } },
			},
		});
		expect(grantedTo(access, 'member')).toEqual(['task.read', 'task.create', 'task.update', 'task.delete']);
		expect(why(access, 'member', 'task.delete')).toEqual(['member ← run_tasks']);
		expect(access.table.grantSets).toEqual([{ name: 'run_tasks', about: 'Everything on a task.' }]);
	});

	it('`includes:` gives a role every grant of the roles it includes, through any depth, and says so', () => {
		const access = accessOf([entity('task')], {
			access: {
				default_role: 'member',
				roles: {
					member: { about: 'Reads.', grants: [{ entity: 'task', actions: ['read'] }] },
					admin: { about: 'Changes.', includes: ['member'], grants: [{ entity: 'task', actions: ['create', 'update'] }] },
					owner: { about: 'Removes.', includes: ['admin'], grants: [{ entity: 'task', actions: ['delete'] }] },
				},
			},
		});
		expect(grantedTo(access, 'member')).toEqual(['task.read']);
		expect(grantedTo(access, 'admin')).toEqual(['task.read', 'task.create', 'task.update']);
		expect(grantedTo(access, 'owner')).toEqual(['task.read', 'task.create', 'task.update', 'task.delete']);
		expect(why(access, 'owner', 'task.read')).toEqual(['owner ← admin ← member']);
		expect(why(access, 'owner', 'task.create')).toEqual(['owner ← admin']);
		expect(access.table.roles.map((r) => [r.name, r.default, r.includes])).toEqual([
			['member', true, []],
			['admin', false, ['member']],
			['owner', false, ['admin']],
		]);
		expect(access.table.defaultRole).toBe('member');
		expect(access.issues).toEqual([]);
	});

	it('a permission granted two ways keeps both, shortest first', () => {
		const access = accessOf([entity('task')], {
			access: {
				grant_sets: { see: { about: 'Read tasks.', grants: [{ entity: 'task', actions: ['read'] }] } },
				roles: { member: { about: 'Does the work.', grants: ['see', { entity: 'task', actions: ALL }] } },
			},
		});
		expect(why(access, 'member', 'task.read')).toEqual(['member', 'member ← see']);
	});

	it("each chain carries the line every printer shows, built from its steps", () => {
		const access = accessOf([entity('task')], {
			access: {
				grant_sets: { see: { about: 'Read tasks.', grants: [{ entity: 'task', actions: ALL }] } },
				roles: { member: { about: 'M.', grants: ['see'] }, admin: { about: 'A.', includes: ['member'] } },
			},
		});
		const tick = access.table.ticks.find((t) => t.role === 'admin' && t.permission === 'task.read')!;
		expect(tick.via).toEqual([
			{
				steps: [
					{ kind: 'role', name: 'admin' },
					{ kind: 'role', name: 'member' },
					{ kind: 'grant_set', name: 'see' },
				],
				label: 'admin ← member ← see',
			},
		]);
		for (const t of access.table.ticks) for (const c of t.via) expect(c.label).toBe(formatChain(c.steps));
	});

	it('roles in a cycle each keep only chains that start at themselves and do not repeat a role', () => {
		const access = accessOf([entity('task')], {
			access: {
				roles: {
					r: { about: 'R.', includes: ['a'], grants: [{ entity: 'task', actions: ALL }] },
					a: { about: 'A.', includes: ['r'], grants: [{ entity: 'task', actions: ['read'] }] },
				},
			},
		});
		expect(why(access, 'a', 'task.read')).toEqual(['a', 'a ← r']);
		expect(why(access, 'r', 'task.read')).toEqual(['r', 'r ← a']);
	});
});

describe('children', () => {
	const family = [
		entity('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo', 'letter'], required: true } } }),
		entity('memo', { inherits: 'document' }),
	];

	it('a grant on a base ticks the same action on each kind, through the base', () => {
		const access = accessOf(family, { access: oneRole([{ entity: 'document', actions: ALL }]) });
		expect(grantedTo(access, 'member')).toEqual(['document.read', 'document.create', 'document.update', 'document.delete', 'memo.read', 'memo.create', 'memo.update', 'memo.delete']);
		expect(why(access, 'member', 'memo.update')).toEqual(['member ← base document']);
		expect(access.issues).toEqual([]);
	});

	it('a base that turns the flag off passes nothing on: its kind is uncovered until granted by name', () => {
		const access = accessOf([{ ...family[0]!, access: { grant_children_automatically: false } }, family[1]!], {
			access: oneRole([{ entity: 'document', actions: ALL }]),
		});
		expect(grantedTo(access, 'member')).toEqual(['document.read', 'document.create', 'document.update', 'document.delete']);
		expect(access.issues.filter((i) => i.rule === 'coverage').map((i) => i.at)).toEqual(['memo.read', 'memo.create', 'memo.update', 'memo.delete']);
	});

	it('an action only the kinds have is a valid grant on the base', () => {
		// Every kind has a child, so the base has no create of its own.
		const set = [
			entity('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo'], required: true } } }),
			entity('memo', { inherits: 'document' }),
		];
		const access = accessOf(set, { access: oneRole([{ entity: 'document', actions: ALL }]) });
		expect(grantedTo(access, 'member')).toContain('memo.create');
		expect(grantedTo(access, 'member')).not.toContain('document.create');
		expect(access.issues).toEqual([]);
	});

	it('a grant on a context with the flag on covers every entity in it, and nothing outside it', () => {
		const access = accessOf([work('task'), work('project'), entity('note')], {
			contexts: { work: { grant_children_automatically: true } },
			access: oneRole([{ context: 'work', actions: ALL }], { nobody: ['note.read', 'note.create', 'note.update', 'note.delete'] }),
		});
		expect(grantedTo(access, 'member')).toEqual(['project.read', 'project.create', 'project.update', 'project.delete', 'task.read', 'task.create', 'task.update', 'task.delete']);
		expect(why(access, 'member', 'task.read')).toEqual(['member ← context work']);
		expect(access.table.contexts).toEqual([{ name: 'work', grantChildrenAutomatically: true, declared: true, entities: ['project', 'task'] }]);
		expect(access.issues).toEqual([]);
	});

	it('a context is off by default, and a grant that names it is refused, saying what to do', () => {
		const access = accessOf([work('task')], { access: oneRole([{ context: 'work', actions: ['read'] }]) });
		expect(messages(access, 'reference')).toEqual([
			"access.roles.member.grants[0]: grants on the context 'work', which does not grant its entities automatically. " +
				'List its entities (task), or set `contexts: { work: { grant_children_automatically: true } }` so the grant also covers entities added to it later.',
		]);
		expect(grantedTo(access, 'member')).toEqual([]);
	});

	it('the same holds for a context the config names with the flag off', () => {
		const access = accessOf([work('task')], {
			contexts: { work: { grant_children_automatically: false } },
			access: oneRole([{ context: 'work', actions: ['read'] }]),
		});
		expect(messages(access, 'reference')[0]).toContain("the context 'work', which does not grant its entities automatically");
	});

	it('a context grant covers exactly the entities in it: a kind in another context is not reached through its base', () => {
		const access = accessOf(
			[
				entity('document', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['memo', 'letter'], required: true } } }, { context: 'work' }),
				entity('memo', { inherits: 'document' }, { context: 'billing' }),
			],
			{ contexts: { work: { grant_children_automatically: true } }, access: oneRole([{ context: 'work', actions: ALL }]) },
		);
		expect(grantedTo(access, 'member')).toEqual(['document.read', 'document.create', 'document.update', 'document.delete']);
		expect(messages(access, 'coverage').map((m) => m.split(':')[0])).toEqual(['memo.read', 'memo.create', 'memo.update', 'memo.delete']);
	});

	it('a kind in the granted context is covered by the context, whatever its base says', () => {
		const access = accessOf(
			[
				entity(
					'asset',
					{ discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true } }, access: { grant_children_automatically: false } },
					{ context: 'files' },
				),
				entity('image', { inherits: 'asset' }, { context: 'files' }),
			],
			{ contexts: { files: { grant_children_automatically: true } }, access: oneRole([{ context: 'files', actions: ['read'] }], { nobody: ['asset.create', 'asset.update', 'asset.delete', 'image.create', 'image.update', 'image.delete'] }) },
		);
		expect(why(access, 'member', 'image.read')).toEqual(['member ← context files']);
		expect(access.issues).toEqual([]);
	});

	it('a context with no entity yet is a valid grant when the config names it: a new project', () => {
		const access = accessOf([], {
			contexts: { work: { grant_children_automatically: true } },
			access: oneRole([{ context: 'work', actions: ALL }]),
		});
		expect(access.issues).toEqual([]);
		expect(access.table.contexts).toEqual([{ name: 'work', grantChildrenAutomatically: true, declared: true, entities: [] }]);
	});

	it("a grant of a part's built-in action names the owner's permission to grant instead", () => {
		const access = accessOf([entity('invoice'), partOf('invoice_line', 'invoice', 'lines')], {
			access: oneRole([{ entity: 'invoice', actions: ALL }, { entity: 'invoice_line', actions: ['read', 'delete'] }]),
		});
		expect(messages(access, 'reference')).toEqual([
			'access.roles.member.grants[1]: grants invoice_line.read, which does not exist. invoice_line has: none. ' +
				"invoice_line is a part of invoice, and its operations check its owner's permissions: grant invoice.read.",
			'access.roles.member.grants[1]: grants invoice_line.delete, which does not exist. invoice_line has: none. ' +
				"invoice_line is a part of invoice, and its operations check its owner's permissions: grant invoice.update.",
		]);
	});

	it("a part's operations are covered by the grant on its owner: it adds no permission to grant", () => {
		const access = accessOf([entity('invoice'), partOf('invoice_line', 'invoice', 'lines')], {
			access: oneRole([{ entity: 'invoice', actions: ALL }]),
		});
		expect(access.issues).toEqual([]);
	});
});

describe('a grant names only what exists', () => {
	const base = [entity('task'), entity('audit_entry', { generate: { writes: false } })];
	const covered = { nobody: ['task.read', 'task.create', 'task.update', 'task.delete', 'audit_entry.read'] };
	const refused = (access: unknown) => messages(accessOf(base, { access }), 'reference');

	it('an entity that does not exist', () => {
		expect(refused(oneRole([{ entity: 'tsak', actions: ['read'] }], covered))).toEqual([
			"access.roles.member.grants[0]: grants on the entity 'tsak', which does not exist. Entities: audit_entry, task.",
		]);
	});

	it('a permission that does not exist: writes are off, so there is no update to grant', () => {
		expect(refused(oneRole([{ entity: 'audit_entry', actions: ['read', 'update'] }], { nobody: covered.nobody.slice(0, 4) }))).toEqual([
			'access.roles.member.grants[0]: grants audit_entry.update, which does not exist. audit_entry has: audit_entry.read.',
		]);
	});

	it('an action nobody declared', () => {
		expect(refused(oneRole([{ entity: 'task', actions: ['reassign'] }], covered))).toEqual([
			'access.roles.member.grants[0]: grants task.reassign, which does not exist. task has: task.read, task.create, task.update, task.delete.',
		]);
	});

	it('a grant set that does not exist', () => {
		expect(refused(oneRole(['do_the_work'], covered))).toEqual([
			"access.roles.member.grants[0]: names the grant set 'do_the_work', which does not exist. Grant sets: none.",
		]);
	});

	it('a bad line inside a grant set is reported once, at the set, however many roles use it', () => {
		const access = {
			grant_sets: { see: { about: 'Read.', grants: [{ entity: 'tsak', actions: ['read'] }] } },
			roles: { a: { about: 'A.', grants: ['see'] }, b: { about: 'B.', grants: ['see'] } },
			...covered,
		};
		expect(refused(access)).toEqual(["access.grant_sets.see.grants[0]: grants on the entity 'tsak', which does not exist. Entities: audit_entry, task."]);
	});

	it('a grant set no role uses is still checked', () => {
		const access = { grant_sets: { see: { about: 'Read.', grants: [{ entity: 'tsak', actions: ['read'] }] } }, roles: { a: { about: 'A.' } }, ...covered };
		expect(refused(access)).toEqual(["access.grant_sets.see.grants[0]: grants on the entity 'tsak', which does not exist. Entities: audit_entry, task."]);
	});

	it('a `contexts:` entry no entity is in reaches nothing, and says so', () => {
		const access = accessOf([work('task')], {
			contexts: { wrok: { grant_children_automatically: true } },
			access: oneRole([{ context: 'wrok', actions: ['read'] }, { entity: 'task', actions: ALL }]),
		});
		expect(messages(access)).toEqual([
			"contexts.wrok: no entity is in the context 'wrok', so a grant on it covers nothing. Contexts your entities are in: work. " +
				'Put an entity in it (`context: wrok`), or remove the entry.',
		]);
		expect(access.issues.map((i) => [i.rule, i.severity])).toEqual([['unused', 'warning']]);
	});

	it('a context no entity is in and the config does not name', () => {
		expect(refused(oneRole([{ context: 'wrok', actions: ['read'] }], covered))).toEqual([
			"access.roles.member.grants[0]: grants on the context 'wrok', which no entity is in and `contexts:` does not name. Contexts: none.",
		]);
	});

	it('an action no entity of the context has', () => {
		const access = accessOf([work('task')], {
			contexts: { work: { grant_children_automatically: true } },
			access: oneRole([{ context: 'work', actions: [...ALL, 'reassign'] }]),
		});
		expect(messages(access, 'reference')).toEqual([
			"access.roles.member.grants[0]: grants 'reassign' on the context 'work', but no entity in it has that action. Its actions: read, create, update, delete.",
		]);
	});

	it('an included role that does not exist', () => {
		expect(refused({ roles: { admin: { about: 'A.', includes: ['membr'] } }, ...covered })).toEqual([
			"access.roles.admin.includes[0]: includes the role 'membr', which does not exist. Roles: admin.",
		]);
	});

	it('roles that include each other', () => {
		expect(refused({ roles: { a: { about: 'A.', includes: ['b'] }, b: { about: 'B.', includes: ['a'] } }, ...covered })).toEqual([
			// Each is reported where the cycle closes on the role being resolved.
			'access.roles.b.includes[0]: roles include each other in a cycle: a → b → a.',
			'access.roles.a.includes[0]: roles include each other in a cycle: b → a → b.',
		]);
	});

	it('a `default_role` that is not a role', () => {
		expect(refused({ default_role: 'visitor', roles: { member: { about: 'M.' } }, ...covered })).toEqual([
			"access.default_role: names the role 'visitor', which does not exist. Roles: member.",
		]);
	});

	it("a `default_role` that is the app's own work's (ACCESS-2b-1)", () => {
		expect(refused({ default_role: 'system', roles: { member: { about: 'M.' }, system: { about: 'S.' } }, ...covered })).toEqual([
			"access.default_role: names 'system', the role the app's own work runs as. It grants nothing to anybody else. Name a role people have, or leave it out.",
		]);
	});
});

describe('nothing is open or closed by accident', () => {
	const full = oneRole([{ entity: 'task', actions: ALL }]);

	it('every permission granted: no issue', () => {
		expect(accessOf([entity('task')], { access: full }).issues).toEqual([]);
	});

	it("every permission's coverage is in the table, in catalog order", () => {
		const access = accessOf([entity('task')], { access: oneRole([{ entity: 'task', actions: ['read', 'create'] }], { nobody: ['task.delete'] }) });
		expect(access.table.coverage).toEqual([
			{ permission: 'task.read', state: 'granted' },
			{ permission: 'task.create', state: 'granted' },
			{ permission: 'task.update', state: 'ungranted' },
			{ permission: 'task.delete', state: 'nobody' },
		]);
	});

	it('removing one grant names that permission, and only that one', () => {
		const access = accessOf([entity('task')], { access: oneRole([{ entity: 'task', actions: ['read', 'create', 'update'] }]) });
		expect(messages(access)).toEqual([
			'task.delete: task.delete is granted to no role. Grant it (`{ entity: task, actions: [delete] }` in a role or a grant set), or list it under `access.nobody`.',
		]);
		expect(access.issues[0]).toMatchObject({ rule: 'coverage', severity: 'warning' });
	});

	it('`nobody` settles it', () => {
		const access = accessOf([entity('task')], { access: oneRole([{ entity: 'task', actions: ['read', 'create', 'update'] }], { nobody: ['task.delete'] }) });
		expect(access.issues).toEqual([]);
		expect(access.table.nobody).toEqual(['task.delete']);
	});

	it('a declared action is covered like any other', () => {
		const access = accessOf([entity('task', { permissions: ['reassign'] })], { access: full });
		expect(access.issues.map((i) => i.at)).toEqual(['task.reassign']);
	});

	it('a permission `nobody` lists that a role is also granted is refused, naming the role', () => {
		const access = accessOf([entity('task')], { access: { ...full, nobody: ['task.delete'] } });
		expect(messages(access, 'reference')).toEqual([
			'access.nobody[0]: lists task.delete as granted to nobody, but member is granted it. Remove one or the other.',
		]);
	});

	it('a permission `nobody` lists that does not exist is refused', () => {
		const access = accessOf([entity('task')], { access: { ...full, nobody: ['task.reassign'] } });
		expect(messages(access, 'reference')).toEqual(['access.nobody[0]: lists task.reassign, which does not exist.']);
	});

	it('an uncovered entity in a context a grant can cover is told so', () => {
		const access = accessOf([work('task')], { contexts: { work: { grant_children_automatically: true } }, access: oneRole([]) });
		expect(messages(access, 'coverage')[0]).toBe(
			'task.read: task.read is granted to no role. Grant it (`{ entity: task, actions: [read] }` in a role or a grant set, or `{ context: work, actions: [read] }`), or list it under `access.nobody`.',
		);
	});

	it('an uncovered entity in no context is told about the context a grant covers', () => {
		const access = accessOf([entity('task')], { contexts: { work: { grant_children_automatically: true } }, access: oneRole([]) });
		expect(messages(access, 'coverage')[0]).toContain('or put task in a context a grant covers (`context: work`)');
	});
});

describe('no `access:` block', () => {
	it('derives the catalog, declares no role, and is one coverage issue: nothing is granted', () => {
		const access = accessOf([entity('task')]);
		expect(access.table).toMatchObject({ configured: false, roles: [], ticks: [], nobody: [], source: 'config' });
		expect(access.catalog.permissions).toHaveLength(4);
		expect(access.table.coverage.every((c) => c.state === 'ungranted')).toBe(true);
		expect(access.issues.map((i) => [i.rule, i.severity, i.at])).toEqual([['coverage', 'warning', 'access']]);
		expect(access.issues[0]!.message).toContain('none of the 4 permissions is granted to a role');
		expect(access.notices).toEqual(['No `access:` block in codegen.config.yaml: no roles are declared, so no permission is granted to anyone.']);
	});

	it('a project with no permission yet has nothing to grant: no issue', () => {
		expect(accessOf([]).issues).toEqual([]);
	});

	it('still reports a wrong `permissions:` declaration', () => {
		expect(messages(accessOf([entity('task', { permissions: ['read'] })]), 'reference')).toHaveLength(1);
	});

	it('lists the contexts the entities name, each off', () => {
		expect(accessOf([work('task')]).table.contexts).toEqual([{ name: 'work', grantChildrenAutomatically: false, declared: false, entities: ['task'] }]);
	});
});
