/**
 * KEY-1 (`docs/specs/KEY-1.md`, "A shared row takes no tenant's rows"): a row that no one tenant owns is deleted by a person
 * of one tenant, and `on_delete: cascade` takes the rows of every other tenant along, with no error. No key forbids it: one
 * onto a table without a tenant can't hold one.
 *
 * Refused where a way in, or the commands table, really deletes such a row. A warning where the delete empties the
 * references of every tenant (`set_null`, a custom field's value). What only the app's own code deletes is its own word, and
 * what only a sync deletes is `validate-sync-deletes.ts`'s to warn of.
 *
 * One person's row (`user_tracking`) isn't refused: only who can read it can point at it (REF-2), which is its user, and a
 * requester whose scope reaches past their own rows (an organization's admin). Its delete then takes rows that one of them
 * chose to point there, not every tenant's. What anybody can point at is a shared row under it, and there it is refused.
 *
 * Whether a permission is granted isn't asked: a grant is one line of config, and it isn't where anybody looks for this.
 *
 * Pure: it never throws and returns issues.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { type CascadeStep, type DeletedRow, takenWith } from '../derived/cascades/index.js';
import { deriveRoleRelationships } from '../roles/derive.js';
import { customFieldSetOf } from '../schema/custom-fields.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { inheritsOf } from '../schema/inheritance.js';
import { onDeleteOf } from '../schema/relationship-kinds.js';
import { isTenantScoped } from '../schema/tenancy.js';
import { deletedAtSource, softDeletes, tenantRowsIn, type TenantRowsInput, tenantsAmong } from './tenant-rows.js';
import { aWayInRemoves, isAPersonsOwn, quoted, whoseIn, writeWays } from './validate-custom-fields.js';

/** An entity no one tenant owns, whose rows a way in really deletes. */
interface SharedDelete {
	readonly definition: EntityDefinition;
	/** The tenants' entities whose rows go with one of its rows, each with its way there. */
	readonly takes: readonly string[];
	/** The tenants' references it empties: `price_line.vendor`. */
	readonly empties: readonly string[];
}

function sharedDeletes(input: TenantRowsInput): SharedDelete[] {
	const { byName, isATenants, steps } = tenantRowsIn(input);
	const baseOf = (d: EntityDefinition) => inheritsOf(d)?.base;
	const whose = whoseIn(byName, input);
	const aPersonsOwn = (name: string) => isAPersonsOwn(whose(name));
	// A tenant's kind reached by a key of its own: the repository asks whose each one is before it deletes anything, and
	// refuses (FAM-1, `CrossTenantDeleteError`). What hangs under it is the same tenant's.
	const refusedWhenRun = (step: CascadeStep) => step.base !== undefined && isTenantScoped(byName.get(step.base)?.tenant_scoped);
	const unguarded = new Map([...steps].map(([from, out]) => [from, out.filter((step) => !refusedWhenRun(step))]));
	const references = input.definitions
		.filter((d) => isATenants(d.entity.name))
		.flatMap((d) => Object.entries({ ...d.relationships, ...deriveRoleRelationships(d.roles) }).map(([name, rel]) => ({ at: `${d.entity.name}.${name}`, rel })))
		.filter(({ rel }) => onDeleteOf(rel) === 'set_null');
	// The value goes and the record stays, so to its tenant the field is empty.
	const values = (customFieldSetOf(input.definitions)?.owners ?? []).filter(({ definition }) => isATenants(definition.entity.name));

	return input.definitions
		.filter((d) => aWayInRemoves(d) && !isATenants(d.entity.name) && !softDeletes(byName.get(baseOf(d) ?? '') ?? d))
		.map((definition) => {
			const { name } = definition.entity;
			const base = baseOf(definition);
			const starts: DeletedRow[] = [{ name }, ...(base === undefined ? [] : [{ name: base, asBase: true }])];
			// A base's row of a kind that is a part of the tenant is found by its own tenant alone (FAM-2).
			const from = new Map(unguarded).set(name, (unguarded.get(name) ?? []).filter((step) => step.key !== 'id' || !isATenants(step.to)));
			const sharedUnder = (rows: readonly DeletedRow[]) => [...takenWith(rows, from).keys()].filter((taken) => !isATenants(taken));
			const named = aPersonsOwn(name) ? sharedUnder(starts).filter((taken) => !aPersonsOwn(taken)).map((taken) => ({ name: taken })) : starts;
			const reached = takenWith(named, from);
			const shared = new Set(sharedUnder(named));
			return {
				definition,
				takes: tenantsAmong(starts, from, (taken) => isATenants(taken) && reached.has(taken)),
				empties: [
					...references.filter(({ rel }) => shared.has(rel.target)).map(({ at }) => at),
					...values.filter((owner) => owner.references.some((target) => shared.has(target))).map((owner) => `the custom fields of ${owner.definition.entity.name}`),
				],
			};
		})
		.sort((x, y) => x.definition.entity.name.localeCompare(y.definition.entity.name));
}

/** The entities `validateSharedDeletes` refuses, by name. */
export const refusedSharedDeletes = (input: TenantRowsInput): Set<string> =>
	new Set(sharedDeletes(input).flatMap(({ definition, takes }) => (takes.length > 0 ? [definition.entity.name] : [])));

export function validateSharedDeletes(input: TenantRowsInput): AnalysisIssue[] {
	const all = sharedDeletes(input);
	const taking = all.filter(({ takes }) => takes.length > 0);
	const emptying = all.filter(({ empties }) => empties.length > 0);
	return [
		...(taking.length === 0 ? [] : [{ severity: 'error' as const, type: 'shared_delete_takes_tenants_rows', message: refusal(taking) }]),
		...(emptying.length === 0 ? [] : [{ severity: 'warning' as const, type: 'shared_delete_empties_tenants_rows', message: warning(emptying) }]),
	];
}

function refusal(taking: readonly SharedDelete[]): string {
	const definitions = taking.map(({ definition }) => definition);
	const synced = definitions.filter(deletedAtSource);
	const ways = (d: EntityDefinition) => `${writeWays(d)}${synced.includes(d) ? ', and a delete at its source' : ''}`;
	const names = (of: (d: EntityDefinition) => string) => quoted([...new Set(definitions.map(of))]);
	return [
		"No one tenant owns the rows of these entities, so a person of one tenant deletes a row for all of them, and by 'on_delete: cascade' the rows of the other tenants go with it, with no error.",
		`Open for deleting, and what goes along: ${taking.map(({ definition, takes }) => `${ways(definition)}: ${takes.join(', ')}`).join('; ')}.`,
		"On a reference along the way, write 'on_delete: restrict': the delete is refused while a row points there.",
		"Or 'on_delete: set_null' with 'nullable: true': the rows stay, and the delete still empties the reference in every tenant.",
		`Or add 'soft_delete' to the 'behaviors:' of ${names((d) => inheritsOf(d)?.base ?? d.entity.name)}: a deleted row is then only marked.`,
		`Or add 'generate: { writes: false }' to ${names((d) => d.entity.name)}: then only the app's own code creates, changes and deletes a row.`,
		...(synced.length === 0 ? [] : [`That doesn't stop a sync: for a delete at the source, write 'integration.sink.delete: tombstone' on ${quoted(synced.map((d) => d.entity.name))}.`]),
	].join(' ');
}

const warning = (emptying: readonly SharedDelete[]): string =>
	[
		"No one tenant owns the rows of these entities, so a person of one tenant deletes a row for all of them, and that empties what points at it in the rows of every tenant ('on_delete: set_null', or a custom field):",
		`${emptying.map(({ definition, empties }) => `${writeWays(definition)}: ${empties.join(', ')}`).join('; ')}.`,
		"If that isn't meant, write 'on_delete: restrict' on the reference, or 'soft_delete' or 'generate: { writes: false }' on the entity.",
	].join(' ');
