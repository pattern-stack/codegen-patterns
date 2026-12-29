/**
 * `seen_through: <membership>` (PEOPLE-1, `docs/specs/PEOPLE-1.md`): a person is in many workspaces, so no tenant holds their row. It is
 * read by whoever shares a workspace with them, which the rows of the entity named here say: each has one key onto the person and
 * one column that is the tenant.
 *
 * What a membership says is read here once (`membershipOf`): the scope derivation prints it (`src/emitters/relations/scope.ts`) and
 * `validate-people.ts` refuses, in the same words, one that says it of nobody. The rules on the person's own file are `personIssues`:
 * the schema's, asked again over the set, when the app's own patterns are loaded and what they imply is known.
 *
 * Hygen-safe: the prompts reach it through the scope.
 */

import { type PatternDeclaration, resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { isDomainPattern } from '../patterns/pattern-definition.js';
import { getPattern } from '../patterns/registry.js';
import { deriveRoleRelationships, type RoleDefinition } from '../roles/derive.js';
import { type FieldNullabilityDeclaration, foreignKeyColumnNullable } from './field-nullability.js';
import { inheritsOf } from './inheritance.js';
import { holdsKey, ownsTarget } from './relationship-kinds.js';
import { isTenantScoped, resolveTenancy, type TenantScopedDeclaration } from './tenancy.js';
import type { ProjectTenant } from './tenant-entity.js';

/** The parts of a definition this file reads; raw YAML and the parsed form both satisfy it. */
export interface PersonSource {
	readonly entity: { readonly name: string; readonly plural?: string } & PatternDeclaration;
	readonly seen_through?: string | null;
	readonly tenant_scoped?: TenantScopedDeclaration;
	readonly inherits?: unknown;
	readonly behaviors?: readonly (string | { name: string })[] | null;
	readonly fields?: Readonly<Record<string, FieldNullabilityDeclaration | null | undefined>> | null;
	readonly relationships?: Readonly<Record<string, PersonRelationship | null | undefined>> | null;
	readonly roles?: Record<string, RoleDefinition> | null;
}

interface PersonRelationship {
	readonly type?: string | null;
	readonly target?: string;
	readonly foreign_key?: string;
	readonly nullable?: boolean | null;
}

export interface PersonIssue {
	readonly path: (string | number)[];
	readonly message: string;
}

const baseNameOf = (def: Pick<PersonSource, 'inherits'>): string | undefined => inheritsOf(def as Parameters<typeof inheritsOf>[0])?.base;

/** Whether an entity's rows are people seen through a membership: its own `seen_through`, or its base's, whose rows a kind's are. */
export function isSeenThrough(def: Pick<PersonSource, 'seen_through' | 'inherits'>, lookup: (name: string) => Pick<PersonSource, 'seen_through'> | null | undefined): boolean {
	const base = baseNameOf(def);
	return (def.seen_through ?? (base === undefined ? undefined : lookup(base)?.seen_through) ?? null) !== null;
}

/** The rules on one file: an entity that says already who reads it, one a sync writes, and a kind. */
export function personIssues(def: PersonSource): PersonIssue[] {
	const membership = def.seen_through;
	if (membership === undefined || membership === null) return [];
	const { name } = def.entity;
	const says = `'${name}' seen_through: '${membership}'`;
	const issues: PersonIssue[] = [];
	const refuse = (message: string) => issues.push({ path: ['seen_through'], message });

	const base = baseNameOf(def);
	if (base !== undefined) {
		refuse(`${says}: '${name}' is a kind of '${base}': write it on its base '${base}', whose rows its rows are.`);
		return issues;
	}
	const already = (line: string) => refuse(`${says}: '${name}' already says who reads it ('${line}'): remove 'seen_through'.`);
	const { tenant_scoped: tenant } = def;
	if (isTenantScoped(tenant)) already(`tenant_scoped: ${tenant === true ? 'true' : JSON.stringify(tenant)}`);
	if (resolvedBehaviorNames(def.behaviors ?? [], def.entity).includes('user_tracking')) already('user_tracking');
	for (const rel of Object.values(def.relationships ?? {})) {
		if (rel?.target !== undefined && ownsTarget(rel as { type: string })) already(`part_of ${rel.target}`);
	}
	if (isIntegrated(def.entity)) {
		refuse(
			`${says}: '${name}' is synced from another system (pattern: Integrated). Most people there have no '${membership}' row, so a sync would not find ` +
				"them again and would lose them. Remove 'seen_through', or sync them into an entity of their own.",
		);
	}
	return issues;
}

/** Whether a sync writes it: `Integrated`, or a pattern of the app's that extends it, at any depth. */
function isIntegrated(entity: PatternDeclaration): boolean {
	const syncs = (name: string, seen: readonly string[]): boolean => {
		if (name === 'Integrated') return true;
		const pattern = getPattern(name);
		return !seen.includes(name) && pattern !== undefined && isDomainPattern(pattern) && (pattern.extends ?? []).some((parent) => syncs(parent, [...seen, name]));
	};
	return [...(entity.pattern ? [entity.pattern] : []), ...(entity.patterns ?? [])].some((name) => syncs(name, []));
}

/** What a membership's row says: who the member is, and of which tenant. */
export interface Membership {
	/** Its key onto the person: the one key no write asks the person's own visibility for (it is what makes them visible). */
	readonly key: string;
	/** Its tenant column. */
	readonly tenantColumn: string;
}

/** The keys one entity holds onto another: its `belongs_to`s, `part_of`s and to-one roles. */
function keysOnto(def: PersonSource, target: string | null) {
	const all = { ...(def.relationships ?? {}), ...deriveRoleRelationships(def.roles ?? undefined) };
	return Object.entries(all).flatMap(([name, rel]) => {
		if (!rel?.target || !rel.foreign_key || !holdsKey(rel as { type: string })) return [];
		if (target !== null && rel.target !== target) return [];
		return [{ name, target: rel.target, column: rel.foreign_key, nullable: foreignKeyColumnNullable(rel.nullable ?? undefined, def.fields?.[rel.foreign_key] ?? undefined) }];
	});
}

const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ');

/** What `def`'s rows say of `person`, or why they say it of nobody, in words that follow `'user' seen_through: 'membership'`. */
export function membershipOf(def: PersonSource, person: string, tenant: ProjectTenant): Membership | { readonly problem: string } {
	const { name } = def.entity;
	const base = baseNameOf(def);
	if (base !== undefined) return { problem: `is a kind of '${base}': name an entity with a table of its own.` };
	if (name === tenant.tenantEntity) return { problem: `is the tenant itself, so it says nothing of who belongs to it. Name the entity that has a row for each member.` };

	const members = keysOnto(def, person);
	const [member] = members;
	if (member === undefined) return { problem: `has no belongs_to to '${person}', so it says of nobody that they belong.` };
	if (members.length > 1) {
		return { problem: `has ${members.length === 2 ? 'two' : members.length} (${quoted(members.map((m) => m.name))}), and one must say who the member is. Make the other a plain uuid field.` };
	}
	if (member.nullable) return { problem: `says who the member is by '${member.column}', and '${member.column}' can be NULL: remove 'nullable: true'.` };

	const own = resolveTenancy(name, def as Parameters<typeof resolveTenancy>[1], tenant.tenancyColumn);
	const inNone = (line: string) => ({ problem: `says whose member somebody is by '${line}', and some of its rows are in no workspace (nullable: true): remove it.` });
	if (own !== null) return own.nullable ? inNone(own.column) : { key: member.column, tenantColumn: own.column };

	const onto = tenant.tenantEntity === null ? [] : keysOnto(def, tenant.tenantEntity);
	const [column] = onto;
	if (column === undefined) {
		const other = tenant.tenantEntity === null ? keysOnto(def, null).find((k) => k.target !== person) : undefined;
		return {
			problem:
				"doesn't say whose member somebody is. Write 'tenant_scoped: true' on it, or give it a belongs_to to the tenant's entity." +
				(other === undefined ? '' : ` If '${other.target}' is the tenant, write 'tenancy: { column: ${other.column} }' in codegen.config.yaml.`),
		};
	}
	if (onto.length > 1) {
		return {
			problem: `points at '${tenant.tenantEntity}' more than once (${quoted(onto.map((k) => k.name))}), and one must say whose member somebody is. Write 'tenant_scoped: { column: ${column.column} }' on it, with the column that does.`,
		};
	}
	return column.nullable ? inNone(column.column) : { key: member.column, tenantColumn: column.column };
}
