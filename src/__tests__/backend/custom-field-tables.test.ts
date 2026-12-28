/**
 * The tables of the typed custom fields (FIELDS-1): their facts, written by the Postgres constraint renderer, and what
 * the four entities' own files gain. The lines of the two value tables ran on Postgres 16 through drizzle-kit 1.0.0-rc.4.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { buildEntitiesSchemaBarrel } from '../../cli/shared/barrel-generator';
import { customFieldKeyTargets, customFieldRules, customFieldTablesOf, type CustomFieldTable } from '../../derived/tables/custom-fields';
import { drizzlePostgresConstraints as pg } from '../../targets/drizzle/postgres/constraints';
import { exampleDefinitions } from '../_custom-fields';
import { renderAllBackendFiles } from '../derived/_render';

const input = (definitions = exampleDefinitions()) => ({ definitions, tenancyColumn: 'tenant_id', tablePrefix: '' });

const oneLine = (text: string) => text.replace(/\s+/g, ' ');
const keys = (t: CustomFieldTable) => t.foreignKeys.map((f) => oneLine(pg.foreignKey(f, 'tCols')));
const checks = (t: CustomFieldTable) => t.checks.map((c) => pg.check(c, 'tCols'));
const indexes = (t: CustomFieldTable) => t.indexes.map((i) => pg.index(i, 'tCols'));
const columns = (t: CustomFieldTable) => t.columns.map((c) => c.name);

const fk = (name: string, cols: string[], target: string, targetCols: string[], onDelete: string) =>
	`foreignKey({ name: '${name}', columns: [${cols.map((c) => `tCols.${c}`).join(', ')}], ` +
	`foreignColumns: [${targetCols.map((c) => `${target}.${c}`).join(', ')}], }).onDelete('${onDelete}')`;

/** `case when type = '<type>' …`, the check of one value column. */
const valueCheck = (table: string, column: string, prop: string, type: string, rule = '') =>
	`check('${table}_${column}_check', sql\`case when \${tCols.type} = '${type}' then \${tCols.${prop}} is not null${rule} else \${tCols.${prop}} is null end\`)`;

const byValue = (table: string, column: string, prop: string) =>
	`index('${table}_${column}_idx').on(tCols.fieldId, tCols.${prop}, tCols.customerId).where(sql\`\${tCols.${prop}} is not null\`)`;

describe('the two tables of customer', () => {
	const [values, choices] = customFieldTablesOf('customer', input()) as [CustomFieldTable, CustomFieldTable];
	const v = 'customer_field_values';
	const c = 'customer_field_choices';

	test('their names, columns and primary keys', () => {
		expect([values.name, values.export, choices.name, choices.export]).toEqual([v, v, c, c]);
		expect(columns(values)).toEqual([
			'customer_id', 'field_id', 'tenant_id', 'entity_type', 'type',
			'text_value', 'number_value', 'boolean_value', 'date_value', 'moment_value', 'option_value', 'warehouse_value',
		]);
		expect(columns(choices)).toEqual(['customer_id', 'field_id', 'option_id', 'tenant_id', 'entity_type', 'type']);
		// The tenant last: an upsert names it, so another tenant's finds no row to update.
		expect(values.primaryKey.map((k) => k.prop)).toEqual(['customerId', 'fieldId', 'tenantId']);
		expect(choices.primaryKey.map((k) => k.prop)).toEqual(['customerId', 'fieldId', 'optionId', 'tenantId']);
		const byName = new Map(values.columns.map((col) => [col.name, col]));
		expect(byName.get('entity_type')).toMatchObject({ kind: 'enum', choices: ['customer'], default: { value: 'customer' }, nullable: false });
		expect(byName.get('type')).toMatchObject({ choices: ['text', 'number', 'boolean', 'date', 'moment', 'option', 'warehouse'], default: null });
		expect(byName.get('number_value')).toMatchObject({ kind: 'decimal', nullable: true });
		expect(byName.get('moment_value')).toMatchObject({ kind: 'instant', withTimezone: true });
		expect(choices.columns.find((col) => col.name === 'type')).toMatchObject({ choices: ['options'], default: { value: 'options' } });
	});

	test('their foreign keys', () => {
		const owner = (t: string) => fk(`${t}_customer_id_tenant_fk`, ['customerId', 'tenantId'], 'customers', ['id', 'tenantId'], 'cascade');
		const field = (t: string) =>
			fk(`${t}_field_id_tenant_fk`, ['fieldId', 'entityType', 'type', 'tenantId'], 'field_definitions', ['id', 'entityType', 'type', 'tenantId'], 'no action');
		const option = (t: string, column: string, prop: string) =>
			fk(`${t}_${column}_tenant_fk`, [prop, 'fieldId', 'tenantId'], 'field_options', ['id', 'fieldId', 'tenantId'], 'no action');
		expect(keys(values)).toEqual([
			owner(v),
			field(v),
			option(v, 'option_value', 'optionValue'),
			fk(`${v}_warehouse_value_tenant_fk`, ['warehouseValue', 'tenantId'], 'warehouses', ['id', 'tenantId'], 'cascade'),
		]);
		expect(keys(choices)).toEqual([owner(c), field(c), option(c, 'option_id', 'optionId')]);
	});

	test('their checks', () => {
		expect(checks(values)).toEqual([
			`check('${v}_entity_type_check', sql\`\${tCols.entityType} = 'customer'\`)`,
			`check('${v}_type_check', sql\`\${tCols.type} <> 'options'\`)`,
			valueCheck(v, 'text_value', 'textValue', 'text', " and ${tCols.textValue} <> ''"),
			valueCheck(v, 'number_value', 'numberValue', 'number', " and ${tCols.numberValue} not in ('NaN', 'Infinity', '-Infinity')"),
			valueCheck(v, 'boolean_value', 'booleanValue', 'boolean'),
			valueCheck(v, 'date_value', 'dateValue', 'date', ' and isfinite(${tCols.dateValue})'),
			valueCheck(v, 'moment_value', 'momentValue', 'moment', ' and isfinite(${tCols.momentValue})'),
			valueCheck(v, 'option_value', 'optionValue', 'option'),
			valueCheck(v, 'warehouse_value', 'warehouseValue', 'warehouse'),
		]);
		expect(checks(choices)).toEqual([
			`check('${c}_entity_type_check', sql\`\${tCols.entityType} = 'customer'\`)`,
			`check('${c}_type_check', sql\`\${tCols.type} = 'options'\`)`,
		]);
	});

	test('their indexes, none on the tenant or the field alone', () => {
		expect(indexes(values)).toEqual([
			`index('${v}_text_value_idx').on(tCols.fieldId, sql\`(left(\${tCols.textValue}, 100))\`, tCols.customerId).where(sql\`\${tCols.textValue} is not null\`)`,
			byValue(v, 'number_value', 'numberValue'),
			byValue(v, 'boolean_value', 'booleanValue'),
			byValue(v, 'date_value', 'dateValue'),
			byValue(v, 'moment_value', 'momentValue'),
			`index('${v}_option_value_idx').on(tCols.optionValue, tCols.customerId).where(sql\`\${tCols.optionValue} is not null\`)`,
			`index('${v}_warehouse_value_idx').on(tCols.warehouseValue, tCols.fieldId, tCols.customerId).where(sql\`\${tCols.warehouseValue} is not null\`)`,
		]);
		expect(indexes(choices)).toEqual([`index('${c}_option_id_idx').on(tCols.optionId, tCols.customerId)`]);
	});

	test('an entity without custom fields has none', () => {
		expect(customFieldTablesOf('warehouse', input())).toEqual([]);
		expect(customFieldTablesOf('field_definition', input())).toEqual([]);
	});
});

const shared = (doc: any) => {
	delete doc.tenant_scoped;
	delete doc.fields.tenant_id;
};

describe('who has a tenant', () => {
	const tables = (edit: (d: any) => void) => customFieldTablesOf('customer', input(exampleDefinitions(edit)));

	test("a tenant's entity, shared definitions: the tenant is in the owner's key, and in a reference's when the target has one", () => {
		const [values] = tables((d) => (shared(d.field_definition), shared(d.field_option))) as [CustomFieldTable];
		expect(values.foreignKeys.map((f) => [f.name, f.columns.join(), f.targetColumns.join()])).toEqual([
			['customer_field_values_customer_id_tenant_fk', 'customer_id,tenant_id', 'id,tenant_id'],
			['customer_field_values_field_id_fk', 'field_id,entity_type,type', 'id,entity_type,type'],
			['customer_field_values_option_value_fk', 'option_value,field_id', 'id,field_id'],
			['customer_field_values_warehouse_value_tenant_fk', 'warehouse_value,tenant_id', 'id,tenant_id'],
		]);
	});

	test('all shared: no tenant column at all', () => {
		const [values, choices] = tables((d) => Object.values(d).forEach(shared)) as [CustomFieldTable, CustomFieldTable];
		expect(columns(values)).not.toContain('tenant_id');
		expect(columns(choices)).not.toContain('tenant_id');
		expect(values.primaryKey.map((k) => k.prop)).toEqual(['customerId', 'fieldId']);
		expect(choices.primaryKey.map((k) => k.prop)).toEqual(['customerId', 'fieldId', 'optionId']);
		expect(values.foreignKeys.map((f) => f.name)).toEqual([
			'customer_field_values_customer_id_fk',
			'customer_field_values_field_id_fk',
			'customer_field_values_option_value_fk',
			'customer_field_values_warehouse_value_fk',
		]);
	});

	test("the value tables take the owner's name for the tenant column, and point at the other end's own", () => {
		const [values] = tables((d) => {
			d.warehouse.tenant_scoped = { column: 'organization_id' };
			d.warehouse.fields = { organization_id: { type: 'uuid', required: true }, name: { type: 'string' } };
		}) as [CustomFieldTable];
		const key = values.foreignKeys.find((f) => f.targetExport === 'warehouses')!;
		expect(key.columns).toEqual(['warehouse_value', 'tenant_id']);
		expect(key.targetColumns).toEqual(['id', 'organization_id']);
	});
});

describe('references and names', () => {
	test('an entity may point at itself', () => {
		const [values] = customFieldTablesOf('customer', input(exampleDefinitions((d) => (d.customer.custom_fields = { references: ['customer'] })))) as [CustomFieldTable];
		expect(columns(values)).toContain('customer_value');
		expect(values.foreignKeys.at(-1)).toMatchObject({ name: 'customer_field_values_customer_value_tenant_fk', targetExport: 'customers' });
	});

	test('a name over 63 bytes keeps its first 54 and a hash of the whole', () => {
		const long = 'subscription_renewal_reminder';
		const definitions = exampleDefinitions((d) => {
			d.customer.entity = { name: long, plural: `${long}s` };
		});
		const [values] = customFieldTablesOf(long, input(definitions)) as [CustomFieldTable];
		const whole = `${long}_field_values_warehouse_value_tenant_fk`;
		const names = [values.name, ...values.foreignKeys.map((f) => f.name), ...values.checks.map((x) => x.name), ...values.indexes.map((i) => i.name)];
		expect(names.filter((n) => Buffer.byteLength(n) > 63)).toEqual([]);
		expect(values.foreignKeys.at(-1)!.name).toBe(`${whole.slice(0, 54)}_${createHash('sha256').update(whole).digest('hex').slice(0, 8)}`);
		expect(values.name).toBe(`${long}_field_values`);
	});
});

describe('the primary keys', () => {
	test('are named as Postgres names one by itself', () => {
		const [values, choices] = customFieldTablesOf('customer', input()) as [CustomFieldTable, CustomFieldTable];
		expect([values.primaryKeyName, choices.primaryKeyName]).toEqual(['customer_field_values_pkey', 'customer_field_choices_pkey']);
	});

	test('of a shortened table are no name another thing has', () => {
		const long = 'quarterly_enterprise_subscription_renewal_reminder';
		const definitions = exampleDefinitions((d) => {
			d.customer.entity = { name: long, plural: `${long}s`, table: 'reminders' };
		});
		const tables = customFieldTablesOf(long, { ...input(definitions), tablePrefix: 'app__' });
		expect(tables.map((t) => Buffer.byteLength(t.name))).toEqual([63, 63]);
		const names = tables.flatMap((t) => [
			t.name,
			// drizzle-kit writes `<table>_pkey` for a key without a name.
			t.primaryKeyName ?? `${t.name}_pkey`,
			...t.foreignKeys.map((f) => f.name),
			...t.checks.map((x) => x.name),
			...t.indexes.map((i) => i.name),
		]);
		expect(names.filter((n) => Buffer.byteLength(n) > 63)).toEqual([]);
		expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
	});
});

describe('what the four entities gain', () => {
	test('the column sets other tables point at', () => {
		expect(customFieldKeyTargets('customer', input())).toEqual([['tenant_id']]);
		expect(customFieldKeyTargets('warehouse', input())).toEqual([['tenant_id']]);
		expect(customFieldKeyTargets('field_definition', input())).toEqual([['entity_type', 'type', 'tenant_id']]);
		expect(customFieldKeyTargets('field_option', input())).toEqual([['field_id', 'tenant_id']]);
		const allShared = input(exampleDefinitions((d) => Object.values(d).forEach(shared)));
		expect(customFieldKeyTargets('customer', allShared)).toEqual([]);
		expect(customFieldKeyTargets('field_definition', allShared)).toEqual([['entity_type', 'type']]);
		expect(customFieldKeyTargets('field_option', allShared)).toEqual([['field_id']]);
	});

	test('rules only for the definitions and the option', () => {
		expect(customFieldRules('customer', input())).toEqual({ uniques: [], checks: [], anyValues: {} });
		expect(customFieldRules('warehouse', input())).toEqual({ uniques: [], checks: [], anyValues: {} });
		expect(customFieldRules('field_definition', input()).checks.map((x) => x.fact.name)).toEqual([
			'field_definitions_entity_type_check',
			'field_definitions_type_check',
			'field_definitions_key_check',
		]);
	});

	const files = () =>
		renderAllBackendFiles({ entities: exampleDefinitions() as never, junctions: [] }, ['customer', 'warehouse', 'field_definition', 'field_option']);
	const file = (suffix: string) => {
		const found = [...files()].find(([path]) => path.endsWith(suffix));
		if (!found) throw new Error(`no file '${suffix}'`);
		return found[1];
	};

	test('the definitions table', () => {
		const text = file('field-definition.entity.ts');
		for (const line of [
			"entityType: text('entity_type', { enum: ['customer'] }).notNull()",
			"type: text('type', { enum: ['text', 'number', 'boolean', 'date', 'moment', 'option', 'options', 'warehouse'] }).notNull()",
			"unique('field_definitions_id_entity_type_type_tenant_id_uniq').on(tCols.id, tCols.entityType, tCols.type, tCols.tenantId)",
			"unique('field_definitions_id_type_tenant_id_uniq').on(tCols.id, tCols.type, tCols.tenantId)",
			"uniqueIndex('field_definitions_key_uniq').on(tCols.tenantId, tCols.entityType, tCols.key).where(sql`${tCols.deletedAt} is null`)",
			"check('field_definitions_entity_type_check', sql`${tCols.entityType} in ('customer')`)",
			"check('field_definitions_type_check', sql`${tCols.type} in ('text', 'number', 'boolean', 'date', 'moment', 'option', 'options') or (${tCols.entityType} = 'customer' and ${tCols.type} in ('warehouse'))`)",
			"check('field_definitions_key_check', sql`${tCols.key} ~ '^[A-Za-z][A-Za-z0-9_]*$'`)",
		]) {
			expect(text).toContain(line);
		}
		expect(text).not.toContain('pgEnum');
	});

	test('the option table', () => {
		const text = file('field-option.entity.ts');
		for (const line of [
			"unique('field_options_id_field_id_tenant_id_uniq').on(tCols.id, tCols.fieldId, tCols.tenantId)",
			"unique('field_options_key_uniq').on(tCols.tenantId, tCols.fieldId, tCols.key).nullsNotDistinct()",
			"check('field_options_type_check', sql`${tCols.type} in ('option', 'options')`)",
			"check('field_options_key_check', sql`${tCols.key} <> ''`)",
		]) {
			expect(text).toContain(line);
		}
		expect(text).not.toContain('pgEnum');
	});

	test('an entity with custom fields, and a reference, offer (id, tenant)', () => {
		expect(file('customer.entity.ts')).toContain("unique('customers_id_tenant_id_uniq').on(tCols.id, tCols.tenantId)");
		expect(file('warehouse.entity.ts')).toContain("unique('warehouses_id_tenant_id_uniq').on(tCols.id, tCols.tenantId)");
	});

	test("an entity with custom fields that others refer to has one unique for all of their keys, whichever file comes first", () => {
		const order = (d: Record<string, any>) =>
			(d.order = {
				entity: { name: 'order', plural: 'orders' },
				tenant_scoped: true,
				fields: { number: { type: 'integer', required: true } },
				relationships: { customer: { type: 'belongs_to', target: 'customer', foreign_key: 'customer_id' } },
			});
		const defs = exampleDefinitions(order);
		const printed = [defs, [...defs].reverse()].map(
			(entities) => renderAllBackendFiles({ entities: entities as never, junctions: [] }, ['customer']).get('src/modules/customers/customer.entity.ts')!,
		);
		expect(printed[0]!.split('.on(tCols.id, tCols.tenantId)')).toHaveLength(2);
		expect(printed[0]).toContain("unique('customers_id_tenant_id_uniq').on(tCols.id, tCols.tenantId)");
		expect(printed[1]).toBe(printed[0]!);
	});

	test('an option whose field is not there keeps to the check on its type, so the key refuses it and names the field', () => {
		expect(file('field-option.repository.ts')).toMatch(/key: 'type',\n.*\n    anyValue: 'option',\n    sources: \[\n      \{ fkKey: 'fieldId'/);
	});

	test('their comments are printed as written', () => {
		expect(file('field-definition.entity.ts')).toContain("// defines_custom_fields: a field's key is a name");
		expect(file('field-option.entity.ts')).toContain("// defines_custom_fields: an option's key is not empty");
	});

	test("the DTOs' examples keep the key's own rule", () => {
		expect(file('create-field-definition.dto.ts')).toContain("key: 'budget'");
		expect(file('create-field-option.dto.ts')).toContain("key: 'won'");
	});
});

describe('the file of the value tables', () => {
	const all = ['customer', 'warehouse', 'field_definition', 'field_option'];
	const render = (names: string[], edit?: (d: any) => void) =>
		renderAllBackendFiles({ entities: exampleDefinitions(edit) as never, junctions: [] }, names);

	test('is, byte for byte, the file that ran on Postgres', () => {
		const written = render(['customer']).get('src/modules/customers/customer.custom-fields.ts');
		const expected = readFileSync(join(import.meta.dir, '../_custom-fields.customer.txt'), 'utf-8');
		expect(written?.trimStart()).toBe(expected);
	});

	test('an entity pointing at itself imports its table once', () => {
		const text = render(['customer'], (d) => (d.customer.custom_fields = { references: ['customer'] })).get('src/modules/customers/customer.custom-fields.ts')!;
		expect(text.split("import { customers } from './customer.entity';")).toHaveLength(2);
		expect(text).toContain("customerValue: uuid('customer_value'),");
	});

	test('one entity at a time, in any order, gives the bytes of the whole set', () => {
		const whole = render(all);
		const oneByOne = new Map([...all].reverse().flatMap((name) => [...render([name])]));
		expect([...oneByOne].sort()).toEqual([...whole].sort());
	});

	test('only an entity with custom fields has one, and only the file that hands them to the store mentions the tables beside it', () => {
		const files = render(all);
		expect([...files.keys()].filter((path) => path.endsWith('.custom-fields.ts'))).toEqual(['src/modules/customers/customer.custom-fields.ts']);
		const mentions = [...files].filter(([path, text]) => !path.endsWith('.custom-fields.ts') && /customer_field_(values|choices)/.test(text));
		expect(mentions.map(([path]) => path)).toEqual(['src/modules/customers/customer.field-values.ts']);
	});

	test('is in the schema barrel', () => {
		const barrel = buildEntitiesSchemaBarrel(
			[{ name: 'customer', plural: 'customers', customFields: true }, { name: 'warehouse', plural: 'warehouses' }],
			'/app/src/generated/entities-schema.ts',
			{ modules_dir: '/app/src/modules' } as never,
		);
		expect(barrel).toContain("export * from '../modules/customers/customer.custom-fields';");
		expect(barrel).not.toContain('warehouse.custom-fields');
	});
});

describe("the Nest controller's list of custom fields", () => {
	const text = renderAllBackendFiles({ entities: exampleDefinitions() as never, junctions: [] }, ['customer']).get('src/modules/customers/customer.controller.ts')!;
	const body = /const fields = await[\s\S]*?return fields;/.exec(text)![0];

	/** The printed handler, run on a list with this version. The response refuses an undefined value, as Node's does. */
	const answered = async (version: string | undefined) => {
		const headers: Record<string, string> = {};
		const response = {
			setHeader(name: string, value: string) {
				if (value === undefined) throw new TypeError(`Invalid value "undefined" for header "${name}"`);
				headers[name] = value;
			},
		};
		const run = new Function('fieldsVersionOf', 'RUNTIME_FIELDS_VERSION_HEADER', `return async function (response) { ${body} }`)(() => version, 'fields-version');
		return { fields: await run.call({ customFieldsUseCase: { execute: async () => ['a field'] } }, response), headers };
	};

	test('says the version of its fields, and answers without it for a list the app has copied', async () => {
		expect(await answered('v-1')).toEqual({ fields: ['a field'], headers: { 'fields-version': 'v-1' } });
		expect(await answered(undefined)).toEqual({ fields: ['a field'], headers: {} });
	});
});
