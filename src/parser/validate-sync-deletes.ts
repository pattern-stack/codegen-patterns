/**
 * SYNC-DELETE-1 (`docs/specs/SYNC-DELETE-1.md`): a synced entity without `soft_delete` is really deleted when its source
 * deletes the record, so a reference that holds on to the row (`restrict`, the default) makes that record fail. One
 * warning for the whole model names each such entity and what can stop it. An `on_delete:` that the YAML writes, `restrict`
 * too, is the author's word and isn't named. A junction link has no `on_delete:` to write; a link written as an entity is a
 * reference like any other.
 *
 * A second warning: such a delete, where every tenant shares the entity, comes from one tenant's sync, and each
 * `on_delete: cascade` on the way down takes the rows of the others. Written or not makes no difference there. Where a person
 * can delete the row too, `validate-shared-deletes.ts` refuses the model and names the sync with the ways in.
 *
 * Beside the warnings, two refusals (errors) that turn on `soft_delete`, which an app's own pattern can imply: `soft`
 * without it and `hard` with it, and a declared `deleted_at_source` on a synced entity that has it. They are asked here,
 * with the patterns loaded, and not of one file.
 *
 * Pure: it never throws and returns issues.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { sinkDeleteRefusal } from '../derived/integration/sink-delete.js';
import { doubledColumnIssues } from '../schema/doubled-columns.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { deletedAtSource, softDeletes, tenantRowsIn, type TenantRowsInput, tenantsAmong } from './tenant-rows.js';
import { heldReferences } from './validate-parts.js';
import { refusedSharedDeletes } from './validate-shared-deletes.js';

/** `definitions` beside the parsed entities: `ParsedEntity` carries no `integration:`. */
export interface ValidateSyncDeletesOptions extends TenantRowsInput {
	/** The set's links. */
	readonly junctions: readonly { readonly name: string; readonly between: readonly string[] }[];
}

function refusals(entities: ParsedEntity[], definitions: readonly EntityDefinition[]): AnalysisIssue[] {
	const paths = new Map(entities.map((e) => [e.name, e.sourcePath]));
	return definitions.flatMap((definition) => {
		const name = definition.entity.name;
		const written = definition.integration?.sink?.delete;
		const refusal = written ? sinkDeleteRefusal(written, softDeletes(definition)) : null;
		const messages = [
			...(refusal === null ? [] : [`'${name}': integration.sink.delete: ${refusal}`]),
			...doubledColumnIssues(definition, true).map((issue) => issue.message),
		];
		return messages.map((message) => ({ severity: 'error' as const, type: 'sync_delete_model', entity: name, message, path: paths.get(name) }));
	});
}

export function validateSyncDeletes(entities: ParsedEntity[], options: ValidateSyncDeletesOptions): AnalysisIssue[] {
	return [...refusals(entities, options.definitions), ...refusedDeletes(entities, options), ...otherTenantsRows(options)];
}

/** The synced entities that all tenants share and that a delete at the source really deletes, with whose rows go along. */
function otherTenantsRows(input: TenantRowsInput): AnalysisIssue[] {
	const { isATenants, steps } = tenantRowsIn(input);
	// A person can delete it too: that refusal names the sync.
	const refused = refusedSharedDeletes(input);
	const named = input.definitions
		.filter((d) => deletedAtSource(d) && !isATenants(d.entity.name) && !refused.has(d.entity.name))
		.map(({ entity: { name } }) => ({ name, gone: tenantsAmong([{ name }], steps, isATenants) }))
		.filter(({ gone }) => gone.length > 0)
		.sort((x, y) => x.name.localeCompare(y.name));
	if (named.length === 0) return [];
	const message = [
		"These synced entities are every tenant's, and a delete at the source, synced by one tenant, really deletes the row. By 'on_delete: cascade'",
		`the rows of other tenants go with it: ${named.map(({ name, gone }) => `${name} (${gone.join(', ')})`).join('; ')}.`,
		"Write 'on_delete: restrict' or 'set_null' on the reference, or 'soft_delete' or 'integration.sink.delete: tombstone' on the synced entity.",
	].join(' ');
	return [{ severity: 'warning', type: 'sync_delete_other_tenants', message }];
}

function refusedDeletes(entities: ParsedEntity[], options: ValidateSyncDeletesOptions): AnalysisIssue[] {
	const deleted = new Set(options.definitions.filter(deletedAtSource).map((d) => d.entity.name));
	if (deleted.size === 0) return [];

	const byName = new Map(entities.map((e) => [e.name, e]));
	const holders = new Map<string, string[]>();
	// A family child's row leaves with its base's, so what holds the child holds the base's delete.
	const holds = (target: string, by: string): boolean => {
		const synced = byName.get(target)?.inherits?.base ?? target;
		if (!deleted.has(synced)) return false;
		holders.set(synced, [...(holders.get(synced) ?? []), by]);
		return true;
	};

	let ofAField = false;
	for (const entity of entities) {
		for (const reference of heldReferences(entity, entities, byName)) {
			if (reference.written) continue;
			if (holds(reference.target.name, `${entity.name}.${reference.at}`)) ofAField ||= reference.ofAField;
		}
	}
	let ofALink = false;
	for (const link of options.junctions) {
		for (const end of new Set(link.between)) ofALink = holds(end, `the link ${link.name}`) || ofALink;
	}
	if (holders.size === 0) return [];

	const named = [...holders].sort(([a], [b]) => a.localeCompare(b)).map(([name, by]) => `${name} (${by.join(', ')})`);
	const message = [
		`A delete at the source really deletes the row of a synced entity without 'soft_delete'. These can refuse it: ${named.join('; ')}.`,
		"Write 'on_delete:' on each reference: 'restrict' to keep the row, 'cascade' to delete them with it, 'set_null' to empty the reference.",
		...(ofAField ? ["A key under 'fields:' has no 'on_delete': declare it under 'relationships:'."] : []),
		...(ofALink ? ["A junction link takes no 'on_delete': write it as an entity instead (entities skill, links.md), or write 'integration.sink.delete: tombstone' on the entity."] : []),
	].join(' ');
	return [{ severity: 'warning', type: 'sync_delete_refused', message }];
}
