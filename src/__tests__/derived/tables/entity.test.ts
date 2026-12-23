/**
 * `entityTableColumns`: the columns of one entity's table from the YAML alone (SYNC-1). The backend templates and the
 * feeds both read it, so the backend's goldens hold its output for every fixture; these hold what a golden cannot: that
 * raw YAML and the parsed definition agree, and that a name the set lacks is refused, never a table with fewer columns.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'yaml';

import { entityTableColumns, type DefinitionOf, type EntityTableDefinition } from '../../../derived/tables/entity';
import { EntityDefinitionSchema } from '../../../schema/entity-definition.schema';
import { REPO_ROOT } from '../_inputs';

const project = { tenancyColumn: 'workspace_id', behaviorsTimezone: true };
const setOf = (defs: EntityTableDefinition[]): DefinitionOf => {
	const byName = new Map(defs.map((d) => [d.entity.name, d]));
	return (name, why) => {
		const found = byName.get(name);
		if (!found) throw new Error(`${why}: no '${name}'`);
		return found;
	};
};

describe('entityTableColumns', () => {
	const dir = join(REPO_ROOT, 'test/fixtures/sync/entities');
	const raw = readdirSync(dir).map((f) => yaml.parse(readFileSync(join(dir, f), 'utf8')) as EntityTableDefinition);
	const parsed = raw.map((d) => EntityDefinitionSchema.parse(d) as EntityTableDefinition);

	it('reads raw YAML and the parsed definition as one table', () => {
		expect(raw.length).toBeGreaterThan(10);
		raw.forEach((definition, i) => {
			const a = entityTableColumns({ definition, definitionOf: setOf(raw), ...project });
			const b = entityTableColumns({ definition: parsed[i]!, definitionOf: setOf(parsed), ...project });
			expect(a).toEqual(b);
		});
	});

	it('gives a `cardinality: one` role its key column, once, however often the roles are merged', () => {
		const meeting: EntityTableDefinition = {
			entity: { name: 'meeting', plural: 'meetings' } as EntityTableDefinition['entity'],
			fields: { title: { type: 'string' } },
			roles: { host: { target: 'person', cardinality: 'one' } },
		};
		const merged = { ...meeting, relationships: { host: { type: 'belongs_to', target: 'person', foreign_key: 'host_person_id' } } };
		for (const definition of [meeting, merged]) {
			expect(entityTableColumns({ definition, definitionOf: setOf([]), ...project }).map((c) => c.name)).toEqual(['id', 'host_person_id', 'title']);
		}
	});

	it('gives a `user_tracking` entity its `user_id`, added or declared, once', () => {
		const added: EntityTableDefinition = { entity: { name: 'pin' }, fields: { label: { type: 'string' } }, behaviors: ['user_tracking'] };
		const declared: EntityTableDefinition = { ...added, fields: { user_id: { type: 'string', required: true }, label: { type: 'string' } } };
		for (const definition of [added, declared]) {
			const names = entityTableColumns({ definition, definitionOf: setOf([]), ...project }).map((c) => c.name);
			expect(names.filter((n) => n === 'user_id')).toEqual(['user_id']);
		}
	});

	it('refuses a base, a `match:` target or an enum’s owner the set does not have, saying what needed it', () => {
		const of = (definition: Partial<EntityTableDefinition>) => () =>
			entityTableColumns({ definition: { entity: { name: 'x' }, ...definition }, definitionOf: setOf([]), ...project });
		expect(of({ inherits: 'gone' })).toThrow("'x' inherits 'gone'");
		expect(of({ relationships: { up: { type: 'belongs_to', target: 'gone', foreign_key: 'up_id', match: ['kind'] } } })).toThrow("'x' relationship 'up' (match:)");
		expect(of({ fields: { kind: { type: 'enum', choices_of: 'gone.kind' } } })).toThrow("'x.kind' choices_of 'gone.kind'");
	});
});
