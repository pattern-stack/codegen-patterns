/**
 * C5 — every name an entity table's extra-config callback declares (index, unique, composite FK, CHECK) is at most 63 bytes.
 *
 * Postgres keeps 63 bytes of an identifier and truncates the rest without a
 * word, so two names that differ only after byte 63 are one constraint to the
 * database. Those names pass through `assertDistinctConstraints`, so the
 * rule is stated once, there. NOT covered: the names Drizzle derives for a single-column `.references()` FK,
 * pgEnum type names, and junction / relationship tables
 * (explicit FK names are #921's).
 */

import { describe, expect, it } from 'bun:test';

import {
  assertDistinctConstraints,
  buildBackendLocals,
  PG_IDENTIFIER_MAX_BYTES,
} from '../../../templates/entity/new/backend/entity-locals.js';
import { columnIndex } from '../../derived/constraints/declared';
import { targetPairRow } from '../../targets/pairs';
import { withEntities } from './_entity-lookup';

const entry = (name: string, source = 'test', column = 'a') => ({
  name,
  builder: 'index',
  expr: `index('${name}')`,
  source,
  fact: columnIndex(name, { column, prop: column }),
});

const PG = targetPairRow({ database: 'postgres', orm: 'drizzle' });

describe('assertDistinctConstraints — C5, the 63-byte limit', () => {
  it('accepts a name of exactly 63 bytes', () => {
    expect(() => assertDistinctConstraints([entry('a'.repeat(PG_IDENTIFIER_MAX_BYTES))], 'thing', PG)).not.toThrow();
  });

  it('rejects 64 bytes, naming the entity, the name and entity.table: as the escape hatch', () => {
    const name = 'a'.repeat(PG_IDENTIFIER_MAX_BYTES + 1);
    expect(() => assertDistinctConstraints([entry(name)], 'thing', PG)).toThrow(/'thing'.*64 bytes.*entity\.table:/s);
  });

  it('says to write a name: only where the YAML entry has that key', () => {
    const name = 'a'.repeat(PG_IDENTIFIER_MAX_BYTES + 1);
    expect(() => assertDistinctConstraints([entry(name, 'indexes[0]')], 'thing', PG)).toThrow('or give the entry a `name:`.');
    expect(() => assertDistinctConstraints([entry(name, "field 'a' (index: true)")], 'thing', PG)).toThrow(/rename the entity or relationship\.$/);
    // A field's `unique: true` has no name of its own, but the same rule as an entry has.
    expect(() => assertDistinctConstraints([entry(name, "field 'a' (unique: true)")], 'thing', PG)).toThrow(
      'or declare it under `unique_indexes:` instead, with a `name:`.',
    );
    const both = [entry('x', "field 'a' (index: true)"), entry('x', 'indexes[0]', 'b')];
    expect(() => assertDistinctConstraints(both, 'thing', PG)).toThrow(
      "constraint name 'x' is used by both field 'a' (index: true) and indexes[0]. Give one of them another `name:`.",
    );
  });

  it('refuses two indexes that differ only in name', () => {
    expect(() => assertDistinctConstraints([entry('x', "field 'a' (index: true)"), entry('y', 'indexes[1]')], 'thing', PG)).toThrow(
      "[codegen] 'thing': field 'a' (index: true) and indexes[1] are the same index: declare it once.",
    );
  });

  it('counts bytes, not characters', () => {
    expect(() => assertDistinctConstraints([entry('é'.repeat(32))], 'thing', PG)).toThrow(/64 bytes/);
  });

  it('a long entity name fails generation on its own tenant index, a name that predates RFC-0006', () => {
    const long = 'a_very_long_entity_name_that_overflows_the_limit_of_sixty_three';
    const def = {
      entity: { name: long, plural: `${long}s`, pattern: 'Base' },
      fields: { title: { type: 'string', required: true, index: true } },
      relationships: {},
      behaviors: [],
    };
    expect(() => buildBackendLocals(def, withEntities())).toThrow(/Postgres keeps 63/);
  });

  it('entity.table: shortens every name, which is the way out', () => {
    const long = 'a_very_long_entity_name_that_overflows_the_limit_of_sixty_three';
    const def = {
      entity: { name: long, plural: `${long}s`, table: 'short_table', pattern: 'Base' },
      fields: { title: { type: 'string', required: true, index: true } },
      relationships: {},
      behaviors: [],
    };
    expect(() => buildBackendLocals(def, withEntities())).not.toThrow();
  });
});
