/**
 * What reads an entity's custom fields (FIELDS-2), as a generated file imports it: `<Entity>Fields` from the entity's
 * `<name>.field-values.ts`. One owner for whoever names it: the includes, and the feeds' list.
 */
import { entityModuleNaming } from '../config/module-tree.js';
import { customFieldsConstName } from '../derived/api/names.js';

export interface CustomFieldsRead {
	constant: string;
	/** The import specifier. */
	from: string;
}

/** `modulesImport`: the module tree as seen from the file that imports it. */
export const customFieldsRead = (entity: Parameters<typeof entityModuleNaming>[0] & { name: string }, modulesImport: string): CustomFieldsRead => ({
	constant: customFieldsConstName(entity.name),
	from: entityModuleNaming(entity, modulesImport).fieldValuesFile,
});
