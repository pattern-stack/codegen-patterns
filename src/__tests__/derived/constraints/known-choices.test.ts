import { describe, expect, it } from 'bun:test';
import { deriveChecks, deriveIndexes, type RuledTable } from '../../../derived/constraints/declared';
import { assertKnownChoices } from '../../../derived/constraints/known-choices';
import { tokenizePredicate } from '../../../derived/constraints/predicate';
import { targetPairRow } from '../../../targets/pairs';

const columns = [
	{ name: 'status', isArray: false, choices: ['draft', 'sent', "won't"] },
	{ name: 'labels', isArray: true, choices: ['red', 'blue'] },
	{ name: 'title', isArray: false, choices: null },
];

const check = (sql: string) =>
	assertKnownChoices(tokenizePredicate(sql, new Map(columns.map((c) => [c.name, c.name]))), columns, 'the rule');

describe('assertKnownChoices', () => {
	it.each([
		"status = 'piad'",
		"status <> 'piad'",
		"status != 'piad'",
		"'piad' = status",
		"status IN ('draft', 'piad')",
		"status NOT IN ('piad')",
		"status IS DISTINCT FROM 'piad'",
		"status IS NOT DISTINCT FROM 'piad'",
		"status::text = 'piad'::text",
		"status = ANY (ARRAY['draft', 'piad'])",
		"title IS NOT NULL OR status = 'piad'",
		"'piad' = ANY(labels)",
		"labels <@ ARRAY['red', 'piad']",
		"labels @> ARRAY['piad']",
		"labels && ARRAY['piad']::text[]",
		"labels = ARRAY['piad']",
		"labels <> ARRAY['red', 'piad']",
		"'piad' <> ALL(labels)",
	])('refuses %s', (sql) => {
		expect(() => check(sql)).toThrow("the rule: 'piad' is not a choice of");
	});

	it.each([
		"status = 'draft'",
		"status = 'won''t'",
		"status IN ('draft', 'sent') AND title = 'anything'",
		"title = 'piad' AND status <> 'sent'",
		"status = 'dr' || 'aft'",
		"title || status = 'piad'",
		"lower(status) = 'piad'",
		"CASE status WHEN 'piad' THEN false ELSE true END",
		"status IN (title, 'sent')",
		'status IS NOT NULL',
		"labels <@ ARRAY['red']",
		// A literal beside an array is an array, not one of its choices.
		"labels <> '{}'",
		"labels IS DISTINCT FROM '{}'",
		"'{}' <> labels",
		"labels <> '{}'::text[]",
		"labels = '{red}'",
		"labels IN ('{red}', '{blue}')",
		"labels = ANY (ARRAY['{red}', '{blue}'])",
	])('takes %s', (sql) => {
		expect(() => check(sql)).not.toThrow();
	});

	it('names the choices', () => {
		expect(() => check("status = 'piad'")).toThrow("the rule: 'piad' is not a choice of 'status'. Its choices are draft, sent, won't.");
	});
});

describe('the rules an author writes', () => {
	const table: RuledTable = {
		entityName: 'invoice',
		tableName: 'invoices',
		tenantColumn: null,
		baseName: null,
		columns: [
			{
				name: 'status', prop: 'status', path: ['status'], origin: 'field', kind: 'enum', isArray: false, nullable: false,
				default: null, choices: ['draft', 'sent'], maxLength: null, withTimezone: null, generatedId: false,
			},
		],
	};
	const postgres = targetPairRow({ database: 'postgres', orm: 'drizzle' });

	it('are refused by name: a check, and a partial index', () => {
		expect(() => deriveChecks([{ name: 'invoices_sent_check', sql: "status <> 'piad'" }], table)).toThrow(
			/checks\[0\] 'invoices_sent_check': 'piad' is not a choice of 'status'\. Its choices are draft, sent\./,
		);
		expect(() =>
			deriveIndexes([{ fields: ['status'], where: "status = 'piad'" }], table, {
				databaseName: postgres.databaseName,
				indexes: postgres.indexes,
			}),
		).toThrow(/indexes\[0\] where: 'piad' is not a choice of 'status'/);
	});
});
