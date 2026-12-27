/**
 * The custom-field value table (`eav_value_table: true`): the key its rows are current by, and what the table's YAML must
 * say for it (UPSERT-1).
 *
 * One owner has one current value for one field, so the generator makes these three columns unique and the generated
 * `upsertCurrentValues` conflicts on them. An author can't declare that unique themselves (C4 refuses it said twice).
 */

import type { EntityDefinition } from './entity-definition.schema.js';
import { columnNotNull } from './inheritance.js';
import { holdsKey } from './relationship-kinds.js';
import { userColumnOf } from './user-column.js';

export const EAV_VALUE_KEY = ['entity_type', 'entity_id', 'field_definition_id'] as const;

/** Where the YAML says whether a column can be empty: its foreign key's relationship, or its field. */
function nullabilityPath(def: EntityDefinition, column: string): string[] {
	const rel = Object.entries(def.relationships ?? {}).find(([, r]) => holdsKey(r) && r.foreign_key === column);
	return rel ? ['relationships', rel[0], 'nullable'] : ['fields', column];
}

/** Pure: returns the issues. The Zod refinement adds them, and the backend's locals throw them for a definition that skipped it. */
export function eavValueTableIssues(def: EntityDefinition): Array<{ path: string[]; message: string }> {
	if (def.eav_value_table !== true) return [];
	const issues: Array<{ path: string[]; message: string }> = [];
	const name = def.entity.name;
	const key = EAV_VALUE_KEY.join(', ');
	for (const column of EAV_VALUE_KEY) {
		const notNull = columnNotNull(def, column);
		if (notNull === undefined) {
			issues.push({
				path: ['eav_value_table'],
				message: `'${name}' has no '${column}'. A value table holds one row per (${key}), so it declares each of the three, 'required: true'.`,
			});
		} else if (!notNull) {
			issues.push({
				path: nullabilityPath(def, column),
				message:
					`'${column}' of '${name}' can be empty. A value table holds one row per (${key}), and an empty value never ` +
					`collides, so each save would add a row. Make it NOT NULL ('required: true', or a belongs_to that is not nullable).`,
			});
		}
	}
	if (userColumnOf(def) !== null) {
		issues.push({
			path: ['behaviors'],
			message:
				`'${name}': user_tracking is not supported with eav_value_table, declared or implied. A custom field belongs to the row it ` +
				`describes, not to whoever saved it last: the second user to save it would be refused, and lose the whole save. ` +
				`Drop the behavior; the 'user_id' field stays, and says who saved last.`,
		});
	}
	return issues;
}
