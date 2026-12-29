/**
 * Custom fields across files. The typed ones (`custom_fields:`, FIELDS-1) are `customFieldSetIssues`, at the end.
 *
 * EAV-1, EAV-2: an entity with custom fields (`eav: true`) keeps them as rows of a value table
 * (`field_value`), and that table names the entity that defines them (`eav_definition_table:`). Whose a value is, its own
 * row doesn't say: its owner's does, or its definition's. So the rule reads three YAMLs, over the whole set, beside
 * `validate-parts.ts`:
 *
 *   A value entity that holds what belongs to somebody is closed to the network and to the commands table, unless it can
 *   tell whose each row is itself. It can for a tenant (`tenant_scoped`), and never for a user (UPSERT-1).
 *
 * Closed takes both lines. `api: false` alone leaves the entity in the commands table, and `generate: { commands: false }`
 * alone leaves its feed (`GATES.sync`, `src/derived/api/exposure.ts`).
 *
 *   The entity that defines a tenant's custom fields is a tenant's too, or no way in writes it. The same for a person's
 *   custom fields, in an app where anything belongs to a tenant. One rule for both kinds: `eav_definition_table:` and
 *   `defines_custom_fields:` (`definitionProblem`).
 *
 * Reading the definitions every tenant shares may be meant; changing them through a way in never is.
 *
 * Both rules ask the entities beside theirs too: a row is also written through its base, its kinds and its parts, and goes
 * with the row it is a part of (`waysTo`).
 *
 * Pure: it never throws and returns issues; the CLI surfaces them. It reads raw definitions, because `ParsedEntity` carries
 * none of these keys.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { camelCase } from '../config/file-naming.js';
import { sqlTableName } from '../config/table-naming.js';
import { changesDisabledBy, writesDisabledBy } from '../derived/api/entity.js';
import { commandsDisabledBy, exposure, waysInOf } from '../derived/api/exposure.js';
import { pascalCase } from '../derived/api/names.js';
import { customFieldColumnTwice, customFieldTableNames } from '../derived/tables/custom-fields.js';
import { EAV_FIELD_VALUE_ENTITY } from '../derived/wiring/classes.js';
import { hasSeenThrough, hasTenantAxis, hasUserAxis, scopeOfEntity, type ScopeConfigLiteral } from '../emitters/relations/scope.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { deriveRoleRelationships } from '../roles/derive.js';
import { customFieldSetOf, namedKeyColumns } from '../schema/custom-fields.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { inheritanceChildrenOf, inheritsOf, matchPairsOf } from '../schema/inheritance.js';
import { partsOf, tenantSayersOf } from '../schema/parts.js';
import { holdsKey, onDeleteOf, ownsTarget, type RelationshipOnDelete } from '../schema/relationship-kinds.js';
import { isTenantScoped, memberTenantColumn, tenantColumnNotNullIssue } from '../schema/tenancy.js';
import { isSeenThrough } from '../schema/people.js';
import { placeInTenant, tenantEntityOf, type TenancyProject } from '../schema/tenant-entity.js';
import { wayInRow } from '../targets/ways-in.js';

export interface CustomFieldsSource {
	definition: EntityDefinition;
	filePath?: string;
}

/** The project's `tenancy.column` and `tables.prefix`, resolved by the caller. */
export type ValidateCustomFieldsOptions = TenancyProject;

/** Who one entity's rows belong to, or why that can't be worked out. */
type Whose = { readonly name: string } & (
	| {
			readonly tenant: boolean;
			/** Some of its rows are a user's. */
			readonly user: boolean;
			/** Every one of its rows is a user's. */
			readonly onlyUsers: boolean;
			/** They are people seen through a membership (PEOPLE-1): in several tenants, so in no one's. */
			readonly people: boolean;
	  }
	| { readonly unknown: string }
);

/** Whether every row of this scope is some user's: its own, its base's or its owner's. A base's child's owner says nothing of the others. */
const everyRowAUsers = (scope: ScopeConfigLiteral | null): boolean =>
	scope !== null && (scope.userTracking || [scope.baseScope, scope.ownerScope].some((row) => row !== undefined && everyRowAUsers(row.scope)));

/** The two lines that close a value table. */
const API = "'api: false'";
const COMMANDS = "'generate: { commands: false }'";

const belong = (names: readonly string[], to: string) => `${quoted(names)} belong${names.length === 1 ? 's' : ''} to ${to}`;
export const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ').replace(/, (?=[^,]*$)/, ' and ');

/** The scope the manifest gives an entity, so a base's and an owner's count. One that can't be worked out is never taken for none. */
export function whoseIn(byName: ByName, { tenancyColumn, tablePrefix }: ValidateCustomFieldsOptions): (name: string) => Whose {
	const input = {
		definitions: () => byName.values(),
		definitionOf: (name: string) => byName.get(name),
		pluralOf: (name: string) => byName.get(name)?.entity.plural,
		tenancyColumn,
		tablePrefix,
	};
	return (name) => {
		try {
			const scope = scopeOfEntity(name, input);
			const tenant = hasTenantAxis(scope);
			return { name, tenant, user: hasUserAxis(scope), onlyUsers: everyRowAUsers(scope), people: !tenant && hasSeenThrough(scope) };
		} catch (err) {
			return { name, unknown: (err as Error).message };
		}
	};
}

/** Whether every row of an entity is one person's. */
export const isAPersonsOwn = (whose: Whose): boolean => !('unknown' in whose) && whose.onlyUsers;

export function validateCustomFields(sources: readonly CustomFieldsSource[], options: ValidateCustomFieldsOptions): AnalysisIssue[] {
	const byName = new Map(sources.map(({ definition }) => [definition.entity.name, definition]));
	const tenant = tenantIn(byName, options);
	// First and alone: the advice below is to make the owner `tenant_scoped`, which this one can't be.
	const onTheTenant = sources.filter(({ definition: d }) => (d.eav === true || d.custom_fields !== undefined) && isTheTenants(d, byName, tenant));
	if (onTheTenant.length > 0) {
		return onTheTenant.map(({ definition: d, filePath }) => ({
			severity: 'error',
			type: 'custom_fields_on_the_tenant',
			entity: d.entity.name,
			message:
				`'${d.entity.name}' is the tenant itself, and it can't have custom fields yet: a create would save their values as those of the tenant it was made from, not of the new one. ` +
				`Take '${d.eav === true ? 'eav: true' : 'custom_fields'}' off it, or put the custom fields on a part of it.`,
			...(filePath === undefined ? {} : { path: filePath }),
		}));
	}
	const whose = whoseIn(byName, options);

	// An owner names no table: its values are in `field_value`, whatever that YAML says of itself.
	const owners = sources.filter(({ definition }) => definition.eav === true).map(({ definition }) => definition.entity.name);
	const ownersIn = (value: EntityDefinition) => (value.entity.name === EAV_FIELD_VALUE_ENTITY ? owners : []);
	const valueTables = sources.map(({ definition }) => definition).filter((d) => d.eav_value_table === true || ownersIn(d).length > 0);
	/** What is open there reaches nobody else's. */
	const aPersonsOwn = (d: EntityDefinition): boolean => isAPersonsOwn(whose(d.entity.name));
	/** What is wrong with a value table (EAV-1). The definitions first, and with no owner in the set too: an app can save values from its own code. */
	const valueProblems = (value: EntityDefinition): string[] => {
		const { name } = value.entity;
		const holds = [...new Set([...(value.eav_definition_table ? [value.eav_definition_table] : []), ...ownersIn(value)])].map(whose);
		const why = cantTellWhose(name, holds, () => whose(name));
		// One mistake, one message: the key it holds is refused already, and closing the table wouldn't mend that.
		if (why.reasons.length === 0 || (why.onlyTheTenant && lacksTheTenantOfAKey(value, byName, options))) return [];
		const tenantOn = lackingTheTenantOf(name, byName, tenant);
		const { written, removed } = waysTo(name, byName);
		return [
			openTable(value, why, tenantOn),
			openBesideTable({
				why,
				written: written.filter((d) => d !== value && waysOpen(d).length > 0),
				removed: removed.filter((d) => aWayInRemoves(d) && !aPersonsOwn(d)),
				tenantOn,
			}),
		].filter((message) => message !== null);
	};
	/** What shows that the app has tenants, if it has: an entity whose YAML says its rows belong to one (a kind's tenant is its base's), or the tenant's own. */
	const scoped = [...byName.values()].filter((d) => isTenantScoped(d.tenant_scoped)).map((d) => d.entity.name).sort()[0];
	const hasTenants = scoped !== undefined ? `'${scoped}' belongs to one` : tenant !== null ? `'${tenant}' is one` : null;
	const customFields = customFieldSetOf(byName.values());
	/** The entities with `custom_fields:` that these define (FIELDS-1). None where two entities say they define them: that is refused by itself. */
	const typedOwners = (d: EntityDefinition): readonly EntityDefinition[] =>
		customFields?.definitions === d && [...byName.values()].filter((other) => other.defines_custom_fields !== undefined).length === 1
			? customFields.owners.map((owner) => owner.definition)
			: [];
	/** What is wrong with the definitions of a tenant's custom fields: the owners' of its value tables or those tables' own (EAV-2), and the entities' with `custom_fields:`. */
	const definitionProblem = (definition: EntityDefinition): string | null => {
		const { name } = definition.entity;
		const tables = valueTables.filter((value) => value.eav_definition_table === name);
		const having = typedOwners(definition);
		if (tables.length + having.length === 0) return null;
		const own = whose(name);
		// Its YAML gives it a tenant: what keeps its scope from being worked out is another rule's to say.
		if ('unknown' in own && tenantColumnOf(definition, byName, options.tenancyColumn) !== null) return null;
		const { written, removed, dragged } = waysTo(name, byName);
		const openOf = (set: readonly EntityDefinition[], open: (d: EntityDefinition) => boolean) => set.filter((d) => open(d) && !aPersonsOwn(d));
		const [writing, removing] = [openOf(written, aWayInWrites), openOf(removed, aWayInRemoves)];
		if (writing.length + removing.length === 0) return null;
		// A value is in its definition's tenant, so whatever holds one and has no tenant needs one with them.
		const needing = [name, ...[...tables, ...having].filter((d) => tenantColumnOf(d, byName, options.tenancyColumn) === null).map((d) => d.entity.name)];
		const tenantOn = [...new Set(needing.flatMap((n) => lackingTheTenantOf(n, byName, tenant)))].sort();
		return openDefinitions({
			own,
			serves: [...new Set([...tables.flatMap((value) => [...ownersIn(value), value.entity.name]), ...having.map((d) => d.entity.name)])].map(whose),
			hasTenants,
			writing,
			removing,
			dragging: dragged.filter(aWayInRemoves).map((d) => d.entity.name),
			tenantOn,
			noTenantFor: tenantOn.flatMap((n) => {
				if (isSeenThrough(byName.get(n)!, (other) => byName.get(other))) return [{ name: n, why: 'its rows are people, who can be in several tenants' }];
				return placeInTenant(n, tenant, (other) => byName.get(other)) === null ? [] : [{ name: n, why: 'it is a part of the tenant itself' }];
			}),
		});
	};

	const open = sources.flatMap(({ definition, filePath }) => {
		const issue = (type: string, message: string | null): AnalysisIssue[] =>
			message === null ? [] : [{ severity: 'error', type, entity: definition.entity.name, message, ...(filePath === undefined ? {} : { path: filePath }) }];
		return [
			...(valueTables.includes(definition) ? valueProblems(definition).flatMap((message) => issue('custom_fields_open_value_entity', message)) : []),
			...issue('custom_fields_open_definition_entity', definitionProblem(definition)),
		];
	});
	return [...open, ...customFieldSetIssues(sources, options)];
}

/**
 * One warning for the whole set: `eav:` is removed in the next release, and `custom_fields:` is what to write. `entity new` says it, and
 * `entity validate` doesn't: an app that waits for the next release would fail its `--strict` run meanwhile.
 */
export function eavIsRemovedNext(sources: readonly CustomFieldsSource[]): AnalysisIssue[] {
	const using = sources
		.map(({ definition }) => definition)
		.filter((d) => d.eav === true || d.eav_value_table === true)
		.map((d) => d.entity.name)
		.sort();
	if (using.length === 0) return [];
	const message =
		`'eav:' is removed in the next release, and ${quoted(using)} ${using.length === 1 ? 'uses' : 'use'} it. Write new custom fields with 'custom_fields:'. ` +
		`What replaces each key, and what to wait for: "From eav:" in custom-fields.md of the entities skill.`;
	return [{ severity: 'warning', type: 'eav_removed_next', entity: using[0]!, message }];
}

/** The tenant's own entity (TEN-2); `null` when the tenant is outside the app, or can't be told, which `validateTenancy` refuses. */
function tenantIn(byName: ByName, project: TenancyProject): string | null {
	const tenant = tenantEntityOf(byName.values(), project);
	return tenant.kind === 'entity' ? tenant.name : null;
}

/** Whether an entity is the tenant itself, or a kind of it, which shares its row. Its rows are each their own tenant's, by `id`. */
const isTheTenants = (d: EntityDefinition, byName: ByName, tenant: string | null): boolean =>
	placeInTenant(d.entity.name, tenant, (name) => byName.get(name)) === 'itself';

/** Whether a way in, or the commands table, writes the entity. Every one of them runs its commands, and a feed only reads. */
const aWayInWrites = ({ entity, generate }: EntityDefinition): boolean =>
	commandsDisabledBy({ generate }) === null && writesDisabledBy({ entity, generate }) === null;

/** Whether one of them deletes its rows. An `insert_only` entity's are only added. */
export const aWayInRemoves = (definition: EntityDefinition): boolean => aWayInWrites(definition) && changesDisabledBy({ insert_only: definition.insert_only }) === null;

type ByName = ReadonlyMap<string, EntityDefinition>;

/** An entity on the way to a row. `asBase`: its row is the base of one kind, so what is reached under it is no other kind's. */
interface Reached {
	readonly definition: EntityDefinition;
	readonly asBase: boolean;
}

/** How one row reaches the next, over a set. */
function edgesOf(byName: ByName) {
	const named = (names: readonly (string | undefined)[], asBase = false): Reached[] =>
		names.flatMap((name) => {
			const definition = byName.get(name ?? '');
			return definition === undefined ? [] : [{ definition, asBase }];
		});
	return {
		parts: ({ definition }: Reached) => named(partsOf(definition.entity.name, byName.values()).map((d) => d.name)),
		kinds: ({ definition, asBase }: Reached) => (asBase ? [] : named(inheritanceChildrenOf(definition.entity.name, byName.values()).map((d) => d.name))),
		base: ({ definition }: Reached) => named([inheritsOf(definition)?.base], true),
		/** The row it is a part of (`version_of` too). */
		owner: ({ definition }: Reached) => named(Object.values(definition.relationships ?? {}).flatMap((rel) => (ownsTarget(rel) ? [rel.target] : []))),
		/** The rows it points at whose delete does one of `actions` to it, a to-one role's included. */
		pointsAt: ({ definition }: Reached, actions: readonly RelationshipOnDelete[]) =>
			named(
				[...Object.values(definition.relationships ?? {}), ...Object.values(deriveRoleRelationships(definition.roles))].flatMap((rel) => {
					const action = onDeleteOf(rel);
					return action !== null && actions.includes(action) ? [rel.target] : [];
				}),
			),
	};
}

/** Every row reached from `start` by `next`, the start included. A base reached whole and as one kind's is walked as both. */
function reached(start: readonly Reached[], next: (at: Reached) => readonly Reached[]): EntityDefinition[] {
	return [...new Set(walked(start, next).map((at) => at.definition))];
}
function walked(start: readonly Reached[], next: (at: Reached) => readonly Reached[]): Reached[] {
	const found = new Map<string, Reached>();
	const walk = (at: Reached): void => {
		const key = `${at.definition.entity.name} ${at.asBase}`;
		if (found.has(key)) return;
		found.set(key, at);
		next(at).forEach(walk);
	};
	start.forEach(walk);
	return [...found.values()];
}

/**
 * The entities through which a row of `name` is changed or removed:
 *
 * - `written`: a write there changes the row. Itself; its base, whose update and delete reach every kind's rows; its kinds;
 *   its parts, because changing a part is changing what it is a part of (`onOwner`, `src/access/actions.ts`); and the
 *   base, kinds and parts of each of those. Not another kind of its base: that is another row.
 * - `removed`: a delete there takes one of those rows along. What it is a part of, upward, with that one's base and kinds.
 * - `dragged`: the same by an `on_delete: cascade` its author wrote on a reference, or `set_null`, which empties the key.
 *   A tenant on the row wouldn't stop that delete, so it is said and not refused.
 */
function waysTo(name: string, byName: ByName): { written: EntityDefinition[]; removed: EntityDefinition[]; dragged: EntityDefinition[] } {
	const edges = edgesOf(byName);
	const definition = byName.get(name);
	const rows = walked(definition === undefined ? [] : [{ definition, asBase: false }], (at) => [...edges.base(at), ...edges.kinds(at), ...edges.parts(at)]);
	const written = [...new Set(rows.map((at) => at.definition))];
	const above = (start: readonly Reached[], keys: (at: Reached) => readonly Reached[]) =>
		reached(start, (at) => [...edges.base(at), ...edges.kinds(at), ...keys(at)]);
	const removed = above(rows.flatMap(edges.owner), edges.owner).filter((d) => !written.includes(d));
	const dragged = above(
		rows.flatMap((at) => edges.pointsAt(at, ['cascade', 'set_null'])),
		(at) => edges.pointsAt(at, ['cascade']),
	).filter((d) => !written.includes(d) && !removed.includes(d));
	return { written, removed, dragged };
}

/** An entity's tenant column: its own, or its base's. `null` when it has no tenant. */
function tenantColumnOf(definition: EntityDefinition, byName: ByName, projectColumn: string): string | null {
	return memberTenantColumn(definition.tenant_scoped, byName.get(inheritsOf(definition)?.base ?? '')?.tenant_scoped, projectColumn);
}

/**
 * Whether an entity has no tenant and holds a key onto a tenant's row. `validateReferences` refuses that, or `validateParts` when
 * the row is its owner, open or closed, and the tenant is the way out that both name.
 */
function lacksTheTenantOfAKey(definition: EntityDefinition, byName: ByName, { tenancyColumn, tablePrefix }: ValidateCustomFieldsOptions): boolean {
	if (tenantColumnOf(definition, byName, tenancyColumn) !== null) return false;
	const isATenants = (target: EntityDefinition | undefined) => target !== undefined && tenantColumnOf(target, byName, tenancyColumn) !== null;
	const holding = [...Object.values(definition.relationships ?? {}), ...Object.values(deriveRoleRelationships(definition.roles))].filter((rel) => holdsKey(rel));
	if (holding.some((rel) => rel.cross_tenant !== true && isATenants(byName.get(rel.target)))) return true;
	return Object.entries(definition.fields ?? {}).some(([column, field]) => {
		if (!field.foreign_key || holding.some((rel) => rel.foreign_key === column)) return false;
		const table = field.foreign_key.split('.')[0];
		return isATenants([...byName.values()].find((d) => sqlTableName(d.entity, tablePrefix) === table));
	});
}

/** The entities that have to say `tenant_scoped` for `name` to have a tenant, and don't. */
function lackingTheTenantOf(name: string, byName: ByName, tenant: string | null): string[] {
	return tenantSayersOf(
		name,
		[...byName.values()].map((d) => ({
			name: d.entity.name,
			base: inheritsOf(d)?.base ?? null,
			owners: Object.values(d.relationships ?? {}).flatMap((rel) => (ownsTarget(rel) ? [rel.target] : [])),
		})),
		tenant,
	).filter((n) => !isTenantScoped(byName.get(n)?.tenant_scoped));
}

/** What an entity's YAML leaves open: the ways in, its feed, the commands table. */
const waysOpen = (d: EntityDefinition): string[] => [
	...waysInOf(d).map((way) => wayInRow(way).label),
	...(exposure(d, 'sync').exposed ? ['a feed'] : []),
	...(commandsDisabledBy(d) === null ? ['the commands table'] : []),
];
/** The ones that write it: a feed only reads. */
export const writeWays = (d: EntityDefinition): string => `'${d.entity.name}' (${waysOpen(d).filter((way) => way !== 'a feed').join(', ')})`;
const namesOf = (definitions: readonly EntityDefinition[]): string => quoted(definitions.map((d) => d.entity.name));
/** The line that gives rows a tenant, on every entity that needs it. Codegen's column is NOT NULL, so it asks for no field beside it. */
const giveTenant = (tenantOn: readonly string[]): string => `dd 'tenant_scoped: true' to ${quoted(tenantOn)}`;

/** What is wrong with definitions that a way in writes or deletes, or null: they are a tenant's or a person's, or what they serve doesn't need that. */
function openDefinitions(input: {
	readonly own: Whose;
	/** The entities whose custom fields they define, and the tables those are in. */
	readonly serves: readonly Whose[];
	/** What shows that the app has tenants, or null: it has none, and its people share one set. */
	readonly hasTenants: string | null;
	/** The entities whose YAML leaves a way in that writes them, and those where one deletes them. Never both empty. */
	readonly writing: readonly EntityDefinition[];
	readonly removing: readonly EntityDefinition[];
	/** The open entities whose delete reaches them by an `on_delete:` on a reference. */
	readonly dragging: readonly string[];
	/** Who has to say `tenant_scoped` for the definitions to have a tenant: they, and whatever holds a value of theirs and has none. */
	readonly tenantOn: readonly string[];
	/** Those of them that can't, and why: then sharing one set is the only way out. */
	readonly noTenantFor: ReadonlyArray<{ readonly name: string; readonly why: string }>;
}): string | null {
	const { own, serves, hasTenants, writing, removing, dragging } = input;
	const { name } = own;
	const deletes = `Open, and deleting a row there deletes its definitions: ${removing.map(writeWays).join(', ')}.`;
	// A person's are written by nobody else, and still go with a row that isn't that person's: a colleague's delete too, so no tenant and no owner of theirs settles it.
	if (!('unknown' in own) && own.onlyUsers) {
		if (removing.length === 0) return null;
		return (
			`'${name}' defines custom fields. Each row of it is one person's, and it goes with a row that isn't. ` +
			`${deletes} Add 'generate: { writes: false }' to ${namesOf(removing)}: then only the app's own code deletes one.`
		);
	}
	if (!('unknown' in own) && own.tenant) return null;
	const known = serves.flatMap((w) => ('unknown' in w ? [] : [w]));
	const ofTenants = known.filter((w) => w.tenant).map((w) => w.name);
	const ofPeople = hasTenants === null || ofTenants.length > 0 ? [] : known.filter((w) => w.user || w.people).map((w) => w.name);
	const unknown = [own, ...serves].flatMap((w) => ('unknown' in w ? [w] : []));
	const somebodys = ofTenants.length + ofPeople.length > 0;
	if (!somebodys && unknown.length === 0) return null;

	const lacksTenant = somebodys && !('unknown' in own);
	const canHaveTenant = lacksTenant && input.noTenantFor.length === 0;
	const its = ofTenants.length + ofPeople.length === 1 ? 'its' : 'their';
	const except = dragging.length === 0 ? '' : `, except that deleting a row of ${quoted(dragging)} still deletes or changes the definitions that point at it ('on_delete')`;
	const share =
		`dd 'generate: { writes: false }' to ${namesOf([...writing, ...removing])}: ` +
		`then only the app's own code changes them${except}, and every tenant still reads all of them.`;
	return [
		...(lacksTenant && ofTenants.length > 0
			? [`${belong(ofTenants, 'a tenant')}, and '${name}', which defines ${its} custom fields, doesn't: every tenant reads and changes everybody's definitions.`]
			: []),
		...(lacksTenant && ofPeople.length > 0
			? [
					`${belong(ofPeople, 'a person')}, and '${name}', which defines ${its} custom fields, to nobody. This app has tenants (${hasTenants}): ` +
						"the people of each read and change everybody's definitions.",
				]
			: []),
		...unknown.map((w) => `Whose the rows of '${w.name}' are can't be worked out, so neither can whose custom fields '${name}' defines (${w.unknown}).`),
		...(writing.length > 0 ? [`Open for writing: ${writing.map(writeWays).join(', ')}.`] : []),
		...(removing.length > 0 ? [deletes] : []),
		...(lacksTenant && !canHaveTenant
			? [`They can't be each tenant's own: ${input.noTenantFor.map((e) => `'${e.name}' can't be 'tenant_scoped' (${e.why})`).join(', ')}.`]
			: []),
		...(canHaveTenant
			? [
					`A${giveTenant(input.tenantOn)}. Give every row there its tenant before the new code runs: ` +
						'a definition that several tenants use becomes a copy for each, with their values pointed at it.',
				]
			: []),
		canHaveTenant ? `Or, if every tenant is meant to share one set, a${share}` : `A${share}`,
	].join(' ');
}

/** Why a value entity can't be open: what it holds is somebody's, and it can't tell whose. */
interface CantTellWhose {
	/** Empty when it can tell, or what it holds is nobody's. */
	readonly reasons: readonly string[];
	/** A tenant on it is a way out: no user and no person is among them. */
	readonly tenantIsEnough: boolean;
	/** …and the one thing wrong. */
	readonly onlyTheTenant: boolean;
}

function cantTellWhose(name: string, holds: readonly Whose[], own: () => Whose): CantTellWhose {
	const known = holds.flatMap((w) => ('unknown' in w ? [] : [w]));
	const ofUsers = known.filter((w) => w.user).map((w) => w.name);
	const people = known.filter((w) => w.people && !w.user).map((w) => w.name);
	const ofTenants = known.filter((w) => w.tenant && !w.user).map((w) => w.name);
	const table = ofTenants.length > 0 ? own() : null;
	const needsTenant = table !== null && !('tenant' in table && table.tenant);

	const reasons: string[] = [];
	if (ofUsers.length > 0) {
		reasons.push(`${belong(ofUsers, 'a user')}, and a value table can't say which one: whoever reaches '${name}' has everybody's custom fields.`);
	}
	if (people.length > 0) {
		reasons.push(
			`The rows of ${quoted(people)} are people seen through a membership ('seen_through'), and a value table can't say whose colleagues they are: ` +
				`whoever reaches '${name}' has the custom fields of everybody in every tenant.`,
		);
	}
	if (needsTenant) reasons.push(`${belong(ofTenants, 'a tenant')}, and '${name}' doesn't: whoever reaches it has every tenant's custom fields.`);
	for (const w of [...holds, ...(table === null ? [] : [table])]) {
		if ('unknown' in w) reasons.push(`Whose the rows of '${w.name}' are can't be worked out, so neither can whose custom fields '${name}' holds (${w.unknown}).`);
	}
	const tenantIsEnough = needsTenant && ofUsers.length + people.length === 0;
	return { reasons, tenantIsEnough, onlyTheTenant: tenantIsEnough && reasons.length === 1 };
}

/** What is wrong with leaving a value entity open, or null: it is closed, or it can tell whose each of its rows is. */
function openTable(value: EntityDefinition, { reasons, tenantIsEnough }: CantTellWhose, tenantOn: readonly string[]): string | null {
	const { name } = value.entity;
	const open = waysOpen(value);
	if (open.length === 0) return null;

	const missing = [...(exposure(value, 'sync').exposed ? [API] : []), ...(commandsDisabledBy(value) === null ? [COMMANDS] : [])];
	const close = `lose it: add ${missing.join(' and ')}. Whatever calls '${name}' itself then stops working.`;
	return [
		...reasons,
		`Its YAML leaves open: ${open.join(', ')}.`,
		tenantIsEnough
			? `A${giveTenant(tenantOn)}, and fill the new column for the rows there are before the new code runs. Or c${close}`
			: `C${close}`,
	].join(' ');
}

/** What is wrong with leaving the entities beside a value entity open, or null: closing it doesn't close its kinds, its parts or what it is a part of. */
function openBesideTable(input: {
	readonly why: CantTellWhose;
	/** Its open kinds and parts: a kind's row is its row. */
	readonly written: readonly EntityDefinition[];
	/** The open entities where deleting a row deletes its rows. */
	readonly removed: readonly EntityDefinition[];
	readonly tenantOn: readonly string[];
}): string | null {
	const { written, removed } = input;
	const { reasons, tenantIsEnough } = input.why;
	if (written.length + removed.length === 0) return null;
	return [
		...reasons,
		...(written.length > 0
			? [`Its rows, or their parts, are reached through ${written.map((d) => `'${d.entity.name}' (${waysOpen(d).join(', ')})`).join(', ')} too: close ${written.length === 1 ? 'it' : 'each'} with ${API} and ${COMMANDS}.`]
			: []),
		...(removed.length > 0 ? [`Deleting a row of ${removed.map(writeWays).join(', ')} deletes its rows: add 'generate: { writes: false }' to ${namesOf(removed)}.`] : []),
		...(tenantIsEnough ? [`Or a${giveTenant(input.tenantOn)}.`] : []),
	].join(' ');
}

/** What the option of a custom field may not declare: the columns codegen adds, and `type`, which comes from `match:`. */
const OPTION_COLUMNS = ['key', 'position', 'type'] as const;

/**
 * `custom_fields:` and `defines_custom_fields:` over the whole set (FIELDS-1). Whatever would stop the tables from being
 * derived (a missing entity) is refused first and alone, so a set with something to refuse never reaches a render.
 */
function customFieldSetIssues(sources: readonly CustomFieldsSource[], options: ValidateCustomFieldsOptions): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const byName = new Map(sources.map((source) => [source.definition.entity.name, source]));
	const refuse = (entity: string, message: string) => {
		const filePath = byName.get(entity)?.filePath;
		issues.push({ severity: 'error', type: 'custom_fields_set', entity, message, ...(filePath === undefined ? {} : { path: filePath }) });
	};
	const all = sources.map(({ definition }) => definition);
	const defining = all.filter((d) => d.defines_custom_fields !== undefined).map((d) => d.entity.name).sort();
	const having = all.filter((d) => d.custom_fields !== undefined).map((d) => d.entity.name).sort();

	const set = customFieldSetOf(all);
	if (!set) {
		for (const name of having) {
			refuse(name, `'${name}' has custom fields, and no entity defines them: write 'defines_custom_fields: { options: <entity> }' on the one that does.`);
		}
		return issues;
	}
	const definitions = set.definitions.entity.name;
	if (defining.length > 1) {
		const who = defining.map((n) => `'${n}'`).join(' and ');
		refuse(definitions, `${who} ${defining.length === 2 ? 'both' : 'all'} say 'defines_custom_fields'. A project has one set of custom fields: take it off one of them.`);
		return issues;
	}
	if (having.length === 0) {
		refuse(definitions, `'${definitions}' defines custom fields, and no entity has any: add 'custom_fields: true' to one.`);
		return issues;
	}
	const optionName = set.definitions.defines_custom_fields!.options;
	const whose = whoseIn(new Map(all.map((d) => [d.entity.name, d])), options);
	/** A part of a person, or a link onto one: in no tenant of its own, as they are. What can't be worked out is another rule's to say. */
	const readWithAPerson = (name: string): boolean => {
		const of = whose(name);
		return 'people' in of && of.people;
	};
	if (!set.option) refuse(definitions, `defines_custom_fields.options names '${optionName}', and there is no such entity.`);
	for (const owner of set.owners) {
		for (const reference of owner.references) {
			const target = byName.get(reference)?.definition;
			if (target === undefined) refuse(owner.definition.entity.name, `custom_fields.references names '${reference}', and there is no such entity.`);
			// A field's record is asked for in the tenant of the record that holds the field, and a person's row is in none (PEOPLE-1).
			else if (isSeenThrough(target, (n) => byName.get(n)?.definition)) {
				refuse(
					owner.definition.entity.name,
					`custom_fields.references names '${reference}', whose rows are people seen through a membership ('seen_through'): a custom field can't point at a person yet. ` +
						`Take it out, and give '${owner.definition.entity.name}' a belongs_to to '${reference}'.`,
				);
			} else if (readWithAPerson(reference)) {
				refuse(
					owner.definition.entity.name,
					`custom_fields.references names '${reference}', whose rows are read only with people seen through a membership ('seen_through'): a custom field can't point at one yet. ` +
						`Take it out, and give '${owner.definition.entity.name}' a belongs_to to '${reference}'.`,
				);
			}
		}
	}
	if (!set.option || issues.length > 0) return issues;

	const tied = Object.values(set.option.relationships ?? {}).some(
		(rel) =>
			rel.type === 'part_of' &&
			rel.target === definitions &&
			rel.foreign_key === 'field_id' &&
			matchPairsOf(rel).some(([local, target]) => local === 'type' && target === 'type'),
	);
	if (!tied) {
		refuse(
			optionName,
			`'${optionName}' holds the options of '${definitions}', so it needs under 'relationships:' ` +
				`field: { type: part_of, target: ${definitions}, foreign_key: field_id, inverse: options, match: [type] }.`,
		);
	}
	if (resolvedBehaviorNames(set.option.behaviors ?? [], set.option.entity).includes('soft_delete')) {
		refuse(
			optionName,
			`'${optionName}' holds the options of custom fields, and an option in use can't be deleted: with 'soft_delete' it would look deleted while records still have it. Take 'soft_delete' out of 'behaviors:'.`,
		);
	}
	// A column codegen added is marked; one without the mark is the author's.
	const declared = OPTION_COLUMNS.find((column) => {
		const field = set.option!.fields?.[column];
		return field !== undefined && !('added_for_custom_fields' in field);
	});
	const optionAdds = `'${optionName}' holds the options of custom fields, so codegen adds 'key', 'position' and 'type' with their rules: `;
	if (declared !== undefined) refuse(optionName, `${optionAdds}remove '${declared}' under 'fields:'.`);
	for (const { column, key, path } of namedKeyColumns(set.option, OPTION_COLUMNS)) {
		refuse(optionName, `${optionAdds}remove '${key}: ${column}' under '${path.join('.')}'.`);
	}

	const definitionOf: ByName = new Map(all.map((d) => [d.entity.name, d]));
	const baseOf = (def: EntityDefinition): EntityDefinition | undefined => definitionOf.get(inheritsOf(def)?.base ?? '');
	const tenantOf = (def: EntityDefinition) => tenantColumnOf(def, definitionOf, options.tenancyColumn);
	const tenantItself = tenantIn(definitionOf, options);
	const definitionsAreTenanted = tenantOf(set.definitions) !== null;
	/** Each entity a key carries the tenant of, with the first entity whose custom fields do. */
	const keyed = new Map<string, string>();
	for (const { definition: owner, references } of set.owners) {
		const name = owner.entity.name;
		const targets = references.map((reference) => byName.get(reference)!.definition);
		for (const def of [owner, set.definitions, ...targets]) {
			if (!keyed.has(def.entity.name)) keyed.set(def.entity.name, name);
		}
		const tenant = tenantOf(owner);
		if (tenant === null) {
			if (definitionsAreTenanted) {
				refuse(
					name,
					`'${name}' is shared by every tenant, and '${definitions}' is a tenant's: a value would be one tenant's on a row every tenant reads. ` +
						`Make '${name}' tenant_scoped, or '${definitions}' shared.`,
				);
			}
			for (const target of targets.filter((t) => tenantOf(t) !== null || isTheTenants(t, definitionOf, tenantItself))) {
				refuse(name, `'${name}' is shared by every tenant, so its custom fields can't point at '${target.entity.name}', which is a tenant's.`);
			}
		}
		// An entity exports its table as its plural, and its row types from its name: neither may be one the value tables' file exports.
		for (const table of Object.values(customFieldTableNames(owner.entity, ''))) {
			const makes = `codegen makes for the custom fields of '${name}'`;
			for (const { entity } of all) {
				const type = pascalCase(entity.name);
				if (type === table.rowType) {
					refuse(entity.name, `'${entity.name}' is the table ${makes}: give your entity another name.`);
				} else if (entity.plural === table.export) {
					refuse(entity.name, `'${entity.name}' has 'plural: ${entity.plural}', the name of a table ${makes}: give your entity another plural.`);
				} else if (type === table.insertType) {
					refuse(entity.name, `'${entity.name}' has the class name '${type}', a type ${makes}: give your entity another name.`);
				}
			}
		}
		// A part's `inverse` is an edge of its owner, as a relationship is.
		for (const part of partsOf(name, all)) {
			if (camelCase(part.inverse) !== 'fields') continue;
			refuse(
				part.name,
				`'${name}' has custom fields, and its answers keep them under 'fields': rename the parts 'fields' ('inverse:' of '${part.name}.relationships.${part.relationship}').`,
			);
		}
		const twice = customFieldColumnTwice(name, references, tenant);
		if (twice !== null) {
			refuse(name, `'${name}' has custom fields, and the table of its values would have two columns '${twice}': give the entity another name.`);
		}
	}
	for (const [name, owner] of keyed) {
		const def = byName.get(name)!.definition;
		const base = baseOf(def);
		// A family child's tenant column is its base's.
		const holder = base ?? def;
		const message = tenantColumnNotNullIssue(holder.entity.name, holder, options.tenancyColumn, `The custom fields of '${owner}' carry the tenant in their keys, so a row with none could have no value`);
		if (message !== null) refuse(name, message);
	}
	return issues;
}
