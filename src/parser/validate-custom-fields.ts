/**
 * Custom fields across files (EAV-1). An entity with custom fields (`eav: true`) keeps them as rows of a value table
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
 * Pure: it never throws and returns issues; the CLI surfaces them. It reads raw definitions, because `ParsedEntity` carries
 * none of these keys.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { commandsDisabledBy, exposure, waysInOf } from '../derived/api/exposure.js';
import { EAV_FIELD_VALUE_ENTITY } from '../derived/wiring/classes.js';
import { hasUserAxis, scopeOfEntity } from '../emitters/relations/scope.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { wayInRow } from '../targets/ways-in.js';

export interface CustomFieldsSource {
	definition: EntityDefinition;
	filePath?: string;
}

export interface ValidateCustomFieldsOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema`. */
	tenancyColumn: string;
}

/** Who one entity's rows belong to, or why that can't be worked out. */
type Whose = { readonly name: string } & ({ readonly tenant: boolean; readonly user: boolean } | { readonly unknown: string });

const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ').replace(/, (?=[^,]*$)/, ' and ');

export function validateCustomFields(sources: readonly CustomFieldsSource[], options: ValidateCustomFieldsOptions): AnalysisIssue[] {
	const byName = new Map(sources.map(({ definition }) => [definition.entity.name, definition]));
	const scopeInput = {
		definitions: () => byName.values(),
		definitionOf: (name: string) => byName.get(name),
		pluralOf: (name: string) => byName.get(name)?.entity.plural,
		tenancyColumn: options.tenancyColumn,
	};
	/** The scope the manifest gives it, so a base's and an owner's count. One that can't be worked out is never taken for none. */
	const whose = (name: string): Whose => {
		try {
			const scope = scopeOfEntity(name, scopeInput);
			return { name, tenant: scope?.tenantScoped === true, user: hasUserAxis(scope) };
		} catch (err) {
			return { name, unknown: (err as Error).message };
		}
	};

	// An owner names no table: its values are in `field_value`, whatever that YAML says of itself.
	const owners = sources.filter(({ definition }) => definition.eav === true).map(({ definition }) => definition.entity.name);
	return sources.flatMap(({ definition, filePath }) => {
		const { name } = definition.entity;
		const held = name === EAV_FIELD_VALUE_ENTITY ? owners : [];
		if (definition.eav_value_table !== true && held.length === 0) return [];
		// The definitions first, and with no owner in the set too: an app can save values from its own code.
		const holds = new Set([...(definition.eav_definition_table ? [definition.eav_definition_table] : []), ...held]);
		const message = openTable(definition, [...holds].map(whose), () => whose(name));
		if (message === null) return [];
		return [{ severity: 'error', type: 'custom_fields_open_value_entity', entity: name, message, ...(filePath === undefined ? {} : { path: filePath }) }];
	});
}

/** What is wrong with leaving a value entity open, or null: it is closed, or it can tell whose each of its rows is. */
function openTable(value: EntityDefinition, holds: readonly Whose[], own: () => Whose): string | null {
	const { name } = value.entity;
	const onNetwork = exposure(value, 'sync').exposed;
	const inCommands = commandsDisabledBy(value) === null;
	if (!onNetwork && !inCommands) return null;

	const known = holds.flatMap((w) => ('unknown' in w ? [] : [w]));
	const ofUsers = known.filter((w) => w.user).map((w) => w.name);
	const ofTenants = known.filter((w) => w.tenant && !w.user).map((w) => w.name);
	const table = ofTenants.length > 0 ? own() : null;
	const needsTenant = table !== null && !('tenant' in table && table.tenant);
	const belong = (names: readonly string[], to: string) => `${quoted(names)} belong${names.length === 1 ? 's' : ''} to ${to}`;

	const reasons: string[] = [];
	if (ofUsers.length > 0) {
		reasons.push(`${belong(ofUsers, 'a user')}, and a value table can't say which one: whoever reaches '${name}' has everybody's custom fields.`);
	}
	if (needsTenant) reasons.push(`${belong(ofTenants, 'a tenant')}, and '${name}' doesn't: whoever reaches it has every tenant's custom fields.`);
	for (const w of [...holds, ...(table === null ? [] : [table])]) {
		if ('unknown' in w) reasons.push(`Whose the rows of '${w.name}' are can't be worked out, so neither can whose custom fields '${name}' holds (${w.unknown}).`);
	}
	if (reasons.length === 0) return null;

	const open = [
		...waysInOf(value).map((way) => wayInRow(way).label),
		...(onNetwork ? ['a feed'] : []),
		...(inCommands ? ['the commands table'] : []),
	];
	const missing = [...(onNetwork ? ["'api: false'"] : []), ...(inCommands ? ["'generate: { commands: false }'"] : [])];
	const close = `lose it: add ${missing.join(' and ')}. Whatever calls '${name}' itself then stops working.`;
	const tenantIsEnough = needsTenant && ofUsers.length === 0;
	return [
		...reasons,
		`Its YAML leaves open: ${open.join(', ')}.`,
		tenantIsEnough
			? `Add 'tenant_scoped: true' to it, and fill the new column for the rows it has before the new code runs. Or c${close}`
			: `C${close}`,
	].join(' ');
}
