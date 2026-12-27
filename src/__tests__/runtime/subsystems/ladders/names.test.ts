/** The lists the runtime keeps because it can't import the generator, each held to the one it repeats. */
import { expect, it } from 'bun:test';

import { SUBJECT_FIELD_TYPES } from '../../../../../runtime/subsystems/ladders/core';
import { FieldTypeSchema } from '../../../../schema/entity-definition.schema';

it('the types a subject\'s field can have are the ones entity YAML has, but for entity_ref', () => {
  // An entity_ref is two columns, a type and an id, so there is no one value to compare.
  expect([...SUBJECT_FIELD_TYPES].sort()).toEqual(FieldTypeSchema.options.filter((type) => type !== 'entity_ref').sort());
});
