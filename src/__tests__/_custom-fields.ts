/** The custom-field example the tests of `custom_fields:` share: four entities, as YAML and as definitions. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

import { type EntityDefinition, EntityDefinitionSchema } from '../schema/entity-definition.schema';

export const EXAMPLE_YAML: Readonly<Record<string, string>> = {
	customer: `
entity: { name: customer, plural: customers }
tenant_scoped: true
fields:
  tenant_id: { type: uuid, required: true }
  name: { type: string, required: true }
  status: { type: enum, choices: [open, won, lost], required: true, index: true }
custom_fields:
  references: [warehouse]
`,
	warehouse: `
entity: { name: warehouse, plural: warehouses }
tenant_scoped: true
fields:
  tenant_id: { type: uuid, required: true }
  name: { type: string, required: true }
`,
	field_definition: `
entity: { name: field_definition, plural: field_definitions }
tenant_scoped: true
behaviors: [timestamps, soft_delete]
defines_custom_fields: { options: field_option }
fields:
  tenant_id: { type: uuid, required: true }
  label: { type: string, required: true }
`,
	field_option: `
entity: { name: field_option, plural: field_options }
tenant_scoped: true
relationships:
  field: { type: part_of, target: field_definition, foreign_key: field_id, inverse: options, match: [type] }
fields:
  tenant_id: { type: uuid, required: true }
  label: { type: string, required: true }
`,
};

/** The example with some documents changed: `edit` gets each parsed YAML document, by entity name. */
export function exampleDocuments(edit: (docs: Record<string, any>) => void = () => {}): Record<string, any> {
	const docs: Record<string, any> = Object.fromEntries(Object.entries(EXAMPLE_YAML).map(([name, text]) => [name, parse(text)]));
	edit(docs);
	return docs;
}

export function exampleDefinitions(edit?: (docs: Record<string, any>) => void): EntityDefinition[] {
	return Object.values(exampleDocuments(edit)).map((doc) => EntityDefinitionSchema.parse(doc));
}

/** Write the example's YAML files into `dir/entities` and return that folder. */
export function writeExample(dir: string): string {
	const entities = join(dir, 'entities');
	mkdirSync(entities, { recursive: true });
	for (const [name, text] of Object.entries(EXAMPLE_YAML)) writeFileSync(join(entities, `${name}.yaml`), text);
	return entities;
}
