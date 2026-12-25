/**
 * `insert_only: true` (VERSION-1, part 2): an entity whose rows are only ever added, such as a log. What it can't be
 * combined with, from its own file: each is a way to change or hide a row that is there.
 */

import { writeEventType } from '../derived/api/names.js';
import { type PatternDeclaration, resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { isVersionOf } from './relationship-kinds.js';

/** The parts of an entity definition this file reads. */
interface InsertOnlyInput {
	readonly entity: { readonly name: string } & PatternDeclaration;
	readonly insert_only?: boolean;
	readonly behaviors?: readonly (string | { name: string })[] | null;
	readonly relationships?: Readonly<Record<string, { type: string }>> | null;
	readonly inherits?: unknown;
	readonly discriminator?: string;
	readonly eav?: boolean;
	readonly eav_value_table?: boolean;
	readonly custom_fields?: unknown;
	readonly emits?: readonly string[] | null;
}

export interface InsertOnlyIssue {
	readonly path: (string | number)[];
	readonly message: string;
}

export function insertOnlyIssues(def: InsertOnlyInput): InsertOnlyIssue[] {
	if (def.insert_only !== true) return [];
	const { name } = def.entity;
	const issues: InsertOnlyIssue[] = [];
	const refuse = (path: (string | number)[], message: string) => issues.push({ path, message: `'${name}' is insert_only: ${message}` });

	const behaviors = resolvedBehaviorNames(def.behaviors ?? [], def.entity);
	if (behaviors.includes('soft_delete')) {
		refuse(['behaviors'], 'soft_delete marks a row that is there, and these are never changed. Remove soft_delete. A row goes with its owner, or by a cascade.');
	}
	if (behaviors.includes('external_id_tracking')) {
		refuse(['entity'], "external ids (Integrated, external_id_tracking) are refused: a sync updates the row it finds. Remove one of the two; 'natural_key: true' on a unique adds a row once.");
	}
	for (const [rel, { type }] of Object.entries(def.relationships ?? {})) {
		if (isVersionOf({ type })) refuse(['relationships', rel], `a ${type} changes when it is published, and freezes by itself. Remove insert_only; put it on a log beside the versions.`);
	}
	if (def.inherits !== undefined || def.discriminator !== undefined) {
		refuse([def.inherits !== undefined ? 'inherits' : 'discriminator'], 'a family is not built: its rows are written through two repositories. Use one entity with an enum field for the kind.');
	}
	const customFields = [
		['eav', def.eav],
		['eav_value_table', def.eav_value_table],
		['custom_fields', def.custom_fields],
	].find(([, declared]) => declared);
	if (customFields) {
		refuse([customFields[0] as string], 'custom fields are refused: their values change after the row is added. Declare what the row holds as fields.');
	}
	for (const [what, write] of [['updates', 'updated'], ['deletes', 'deleted']] as const) {
		const event = writeEventType(name, write);
		const at = (def.emits ?? []).indexOf(event);
		if (at !== -1) refuse(['emits', at], `nothing ${what} a row, so nothing would publish '${event}'. Remove it from emits.`);
	}
	return issues;
}
