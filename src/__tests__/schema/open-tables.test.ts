/**
 * No table of an app with tenants is open to them all without a word (TEN-2). Each case of `open-tables.cases.yaml` is a set of
 * YAML an attack wrote to open one: the tenant's own table, or one that hangs off it.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

import { hasTenantAxis, scopeOfEntity } from '../../emitters/relations/scope';
import { EntityDefinitionSchema, type EntityDefinition } from '../../schema/entity-definition.schema';
import { inheritsOf } from '../../schema/inheritance';
import { ownsTarget } from '../../schema/relationship-kinds';
import { silentAboutTheirTenant, tenantEntityOf } from '../../schema/tenant-entity';

interface Case {
	column?: string;
	prefix?: string;
	refused?: string;
	tenant?: string;
	asked?: string[];
	entities: unknown[];
}
const CASES = parse(fs.readFileSync(path.join(import.meta.dirname, 'open-tables.cases.yaml'), 'utf8')) as Record<string, Case>;

/** It says nothing of tenants and names the default column, so it can't be told from an app that has none. */
const NO_TENANTS = '04-column-matches-nothing';

const setOf = ({ column = 'tenant_id', prefix = '', entities }: Case) => {
	const definitions = entities.map((raw) => EntityDefinitionSchema.parse(raw));
	return { definitions, byName: new Map(definitions.map((d) => [d.entity.name, d])), project: { tenancyColumn: column, tablePrefix: prefix } };
};

describe('an open table of an app with tenants', () => {
	it.each(Object.entries(CASES))('%s', (_name, given) => {
		const { definitions, project } = setOf(given);
		const tenant = tenantEntityOf(definitions, project);
		if (tenant.kind === 'refused') return expect(tenant.problems[0]!.type as string).toBe(given.refused ?? `not refused: ${tenant.problems[0]!.message}`);
		expect(given.refused).toBeUndefined();
		expect(tenant.kind === 'entity' ? tenant.name : 'outside').toBe(given.tenant!);
		expect(silentAboutTheirTenant(definitions, project).map((s) => s.entity)).toEqual(given.asked ?? []);
	});

	// The rule itself, over whatever the scopes are printed from: not a list somebody wrote down.
	it.each(Object.entries(CASES).filter(([name, { refused }]) => refused === undefined && name !== NO_TENANTS))('%s: every open one is asked about, or has its answer', (_name, given) => {
		const { definitions, byName, project } = setOf(given);
		const scopes = { ...project, definitions: () => byName.values(), definitionOf: (n: string) => byName.get(n), pluralOf: (n: string) => byName.get(n)?.entity.plural };
		const asked = new Set(silentAboutTheirTenant(definitions, project).map((s) => s.entity));
		const targets = (d: EntityDefinition, only: (r: { type: string }) => boolean) =>
			Object.values(d.relationships ?? {}).flatMap((r) => (only(r) ? [byName.get((r as { target: string }).target)!] : []));
		const settled = (d: EntityDefinition): boolean => {
			const says = byName.get(inheritsOf(d)?.base ?? '') ?? d;
			return (
				asked.has(says.entity.name) ||
				says.tenant_scoped !== undefined ||
				targets(says, ownsTarget).some(settled) || // a part is open exactly when its owner is
				targets(d, (r) => r.type === 'belongs_to').some((t) => (byName.get(inheritsOf(t)?.base ?? '') ?? t).tenant_scoped) // refused by KEY-1
			);
		};
		const open = definitions.filter((d) => !hasTenantAxis(scopeOfEntity(d.entity.name, scopes)));
		expect(open.filter((d) => !settled(d)).map((d) => d.entity.name)).toEqual([]);
	});
});
