/**
 * The `access:` and `contexts:` blocks of `codegen.config.yaml`, and `permissions:` / `access:` on an entity
 * (ADR-049 §4, ACCESS-1): what the schemas accept, and what they refuse by name.
 */

import { describe, expect, it } from 'bun:test';
import yaml from 'yaml';

import { DEFAULT_ACCESS_YAML, SCAFFOLD_CONTEXT, entitiesReadme } from '../../cli/shared/init-scaffold';
import { parseCodegenConfig } from '../../config/project-config';
import { safeValidateEntityDefinition } from '../../schema/entity-definition.schema';
import { accessOf, entity } from '../derived/access/_access';

const parse = (access: unknown, contexts?: unknown) => parseCodegenConfig({ access, ...(contexts !== undefined ? { contexts } : {}) }, '<test>');
const refusal = (access: unknown, contexts?: unknown): string => {
	try {
		parse(access, contexts);
	} catch (err) {
		return (err as Error).message;
	}
	throw new Error('expected the config to be refused');
};

const role = { about: 'Does the work.' };

describe('access:', () => {
	it('fills the defaults: no grant sets, nobody, no includes, no grants', () => {
		const config = parse({ roles: { member: role } });
		expect(config.access).toEqual({ role_source: 'config', grant_sets: {}, nobody: [], roles: { member: { about: 'Does the work.', includes: [], grants: [] } } });
	});

	it('is absent unless written, and so is contexts:', () => {
		const config = parseCodegenConfig({}, '<test>');
		expect(config.access).toBeUndefined();
		expect(config.contexts).toBeUndefined();
	});

	it("a context's flag is off unless turned on", () => {
		expect(parse({ roles: { member: role } }, { work: {} }).contexts).toEqual({ work: { grant_children_automatically: false } });
	});

	it('a role and a grant set each say what they are for', () => {
		expect(refusal({ roles: { member: {} } })).toContain('access.roles.member.about');
		expect(refusal({ roles: { member: role }, grant_sets: { see: { grants: [{ entity: 'task', actions: ['read'] }] } } })).toContain('access.grant_sets.see.about');
	});

	it('a grant set cannot include another set', () => {
		expect(refusal({ roles: { member: role }, grant_sets: { a: { about: 'A.', grants: ['b'] } } })).toContain('a grant line is { entity, actions } or { context, actions }');
	});

	it('only a role includes: a grant set has no `includes:`', () => {
		expect(refusal({ roles: { member: role }, grant_sets: { a: { about: 'A.', includes: ['b'], grants: [{ entity: 'task', actions: ['read'] }] } } })).toContain('includes');
	});

	it('a line names an entity or a context, with at least one action; nothing else', () => {
		const withGrant = (grant: unknown) => ({ roles: { member: { ...role, grants: [grant] } } });
		expect(() => parse(withGrant({ entity: 'task', actions: ['read'] }))).not.toThrow();
		expect(() => parse(withGrant({ context: 'work', actions: ['read'] }))).not.toThrow();
		// No wildcard, no exclusion, no both-at-once, no empty list: each refused, at the grant.
		expect(refusal(withGrant({ entity: '*', actions: ['read'] }))).toContain('access.roles.member.grants.0.entity: an entity name must be lowercase snake_case');
		expect(refusal(withGrant('!task'))).toContain('access.roles.member.grants.0');
		for (const bad of [{ entity: 'task', actions: [] }, { entity: 'task', context: 'work', actions: ['read'] }, { entity: 'task', actions: ['read'], except: ['delete'] }]) {
			expect(refusal(withGrant(bad))).toContain('access.roles.member.grants.0');
		}
	});

	it('`nobody` lists permissions, each <entity>.<action>', () => {
		expect(() => parse({ roles: { member: role }, nobody: ['task.delete'] })).not.toThrow();
		expect(refusal({ roles: { member: role }, nobody: ['task'] })).toContain('access.nobody lists permissions, each <entity>.<action>');
	});

	it('an unknown key is refused by name', () => {
		expect(refusal({ roles: { member: role }, role_sources: 'config' })).toContain('role_sources');
		expect(refusal({ roles: { member: role } }, { work: { grant_everything: true } })).toContain('grant_everything');
	});
});

describe('access.role_source (ACCESS-2a)', () => {
	it("is a row of the runtime's ROLE_SOURCES; another value is refused by name, with the rows there are", () => {
		expect(parse({ roles: { member: role }, role_source: 'config' }).access!.role_source).toBe('config');
		expect(refusal({ roles: { member: role }, role_source: 'database' })).toContain("access.role_source: 'database' isn't a role source: use one of config");
	});
});

describe("the init scaffold's block", () => {
	const scaffold = yaml.parse(DEFAULT_ACCESS_YAML) as { access: unknown; contexts: unknown };

	it("parses, with member / admin / owner, `system` for the app's own work, and member as the default role", () => {
		const config = parse(scaffold.access, scaffold.contexts);
		expect(Object.keys(config.access!.roles)).toEqual(['member', 'admin', 'owner', 'system']);
		expect(config.access!.default_role).toBe('member');
		expect(config.contexts).toEqual({ [SCAFFOLD_CONTEXT]: { grant_children_automatically: true } });
	});

	it('is valid on a project with no entity yet', () => {
		expect(accessOf([], scaffold).issues).toEqual([]);
	});

	it("covers the entity init's README shows an author how to write: a new project starts with no warning", () => {
		const example = /```yaml\n([\s\S]*?)```/.exec(entitiesReadme())![1]!;
		const doc = yaml.parse(example) as { entity: { context?: string } };
		expect(doc.entity.context).toBe(SCAFFOLD_CONTEXT);
		expect(accessOf([doc], scaffold).issues).toEqual([]);
	});

	it('lets every role do everything to an entity in the scaffold context, including one added later', () => {
		const access = accessOf([entity('task', {}, { context: SCAFFOLD_CONTEXT }), entity('project', {}, { context: SCAFFOLD_CONTEXT })], scaffold);
		expect(access.issues).toEqual([]);
		for (const r of access.table.roles) expect(r.permissions).toHaveLength(8);
	});

	it("the `system` role is the block a project without it is told to add, so what init writes is what the fix says", () => {
		const { system, ...roles } = (scaffold.access as { roles: Record<string, unknown> }).roles;
		const without = { ...scaffold, access: { ...(scaffold.access as object), roles }, ownWork: { installed: new Set(['jobs'] as const), eventsNameTheirTenant: false } };
		const [issue] = accessOf([], without).issues;
		expect(yaml.parse(issue!.message.slice(issue!.message.indexOf('\n')))).toEqual({ system });
	});

	it('leaves an entity outside that context uncovered, and says so', () => {
		const access = accessOf([entity('task')], scaffold);
		expect(access.issues.map((i) => [i.rule, i.at])).toEqual([
			// The scaffold's context has no entity yet: its grant covers nothing.
			['unused', `contexts.${SCAFFOLD_CONTEXT}`],
			['coverage', 'task.read'],
			['coverage', 'task.create'],
			['coverage', 'task.update'],
			['coverage', 'task.delete'],
		]);
		expect(access.issues[1]!.message).toContain(`or put task in a context a grant covers (\`context: ${SCAFFOLD_CONTEXT}\`)`);
	});
});

describe('on an entity', () => {
	const base = { entity: { name: 'task', plural: 'tasks' }, fields: { title: { type: 'string', required: true } } };
	const issues = (extra: Record<string, unknown>) => {
		const result = safeValidateEntityDefinition({ ...base, ...extra });
		return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
	};

	it('`permissions:` takes a name, or a name with what it means', () => {
		expect(issues({ permissions: ['reassign', { name: 'escalate', about: 'Send it up a level.' }] })).toEqual([]);
	});

	it('refuses a name that is not snake_case, an entry with no `about`, and a name listed twice', () => {
		expect(issues({ permissions: ['Reassign'] }).join()).toContain("a 'permissions' entry must be a snake_case action name");
		expect(issues({ permissions: [{ name: 'escalate' }] }).length).toBeGreaterThan(0);
		expect(issues({ permissions: ['reassign', 'reassign'] })).toEqual(["permissions.1: permissions: 'reassign' is listed twice"]);
	});

	it('`access:` belongs on a base', () => {
		expect(issues({ access: { grant_children_automatically: false } }).join()).toContain('`access:` belongs on a base entity');
		const onBase = { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['a', 'b'], required: true } }, access: { grant_children_automatically: false } };
		expect(issues(onBase)).toEqual([]);
		expect(issues({ ...onBase, access: { grant_everything: true } }).join()).toContain('grant_everything');
	});
});
