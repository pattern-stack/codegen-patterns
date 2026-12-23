/**
 * A `where:` predicate (#784), tokenized into facts (`tokenizePredicate`, TGT-1) and rendered by the drizzle/postgres
 * constraint renderer: column words become `${t.<prop>}`; everything else is copied. An index `expression:` and a
 * `checks:` entry's `sql:` go through the same function (DDL-1), and the word rule refuses a mistyped column in all three.
 */

import { describe, it, expect } from 'bun:test';
import { tokenizePredicate } from '../../../derived/constraints/predicate';
import { drizzlePostgresConstraints } from '../../../targets/drizzle/postgres/constraints';

const renderSqlPredicate = (p: string, columns: Map<string, string>, tableParam: string) =>
  drizzlePostgresConstraints.predicate(tokenizePredicate(p, columns), tableParam);

const cols = new Map<string, string>([
  ['closed_at', 'closedAt'],
  ['name', 'name'],
  ['date', 'date'],
  ['col', 'col'],
  ['status', 'status'],
]);
const r = (p: string) => renderSqlPredicate(p, cols, 't');

describe('a where: predicate, tokenized then rendered', () => {
  it('rewrites a column word', () => {
    expect(r('closed_at IS NULL')).toBe('${t.closedAt} IS NULL');
  });

  it('folds case like Postgres', () => {
    expect(r('Closed_At IS NULL')).toBe('${t.closedAt} IS NULL');
  });

  it('leaves a column name inside a string literal', () => {
    expect(r("status = 'closed_at'")).toBe("${t.status} = 'closed_at'");
  });

  it("handles '' inside a literal", () => {
    expect(r("status = 'it''s name'")).toBe("${t.status} = 'it''s name'");
  });

  it('never rewrites a quoted identifier', () => {
    expect(r('"name" = 1')).toBe('"name" = 1');
  });

  it('rewrites the argument of a function call but not the function', () => {
    expect(r('lower(name) = 1')).toBe('lower(${t.name}) = 1');
    const withFn = new Map(cols).set('lower', 'lower');
    expect(renderSqlPredicate('lower(name)', withFn, 't')).toBe('lower(${t.name})');
  });

  it('does not rewrite a type after :: or a typed literal', () => {
    expect(r('status::date')).toBe('${t.status}::date');
    expect(r("closed_at > date '2024-01-01'")).toBe("${t.closedAt} > date '2024-01-01'");
  });

  it('does not rewrite a qualified name', () => {
    expect(r('x.col = 1')).toBe('x.col = 1');
    expect(r('col.y = 1')).toBe('col.y = 1');
  });

  it('leaves unknown words alone', () => {
    expect(r('now() IS NOT TRUE')).toBe('now() IS NOT TRUE');
  });

  it('matches whole words only: a column name inside a longer word is not that column', () => {
    for (const w of ['name2', 'statuses']) {
      expect(r(`${w} = 1`)).toBe(`${w} = 1`);
    }
    for (const w of ['status_code', 'old_status']) {
      expect(() => r(`${w} = 1`)).toThrow(`'${w}' at offset 0 is not a column of the table`);
    }
  });

  it('keeps a number with an exponent whole', () => {
    expect(r('status > 1e5')).toBe('${t.status} > 1e5');
  });

  it('rejects each forbidden sequence with its offset', () => {
    for (const bad of [';', '--', '/*', '$', '`', '\\']) {
      expect(() => r(`status ${bad} x`)).toThrow(/at offset 7/);
    }
  });

  it('rejects unterminated quotes', () => {
    expect(() => r("status = 'abc")).toThrow(/unterminated ' quote at offset 9/);
    expect(() => r('"abc')).toThrow(/unterminated " quote at offset 0/);
  });

  it('escapes backslash, backtick and ${ inside a literal so the template round-trips', () => {
    const input = "status = 'a\\b`c${d}'";
    const body = r(input);
    expect(body).toContain('\\\\');
    expect(body).toContain('\\`');
    expect(body).toContain('\\${');
    const t = { status: 'STATUS' };
    const evaluated = new Function('t', 'return `' + body + '`')(t);
    expect(evaluated).toBe("STATUS = 'a\\b`c${d}'");
  });
});

describe('the word rule (DDL-1)', () => {
  const table = new Map([
    ['paid_at', 'paidAt'],
    ['status', 'status'],
    ['date', 'date'],
  ]);
  const sql = (p: string) => renderSqlPredicate(p, table, 't');

  it('refuses a snake_case word that is no column, naming it, its place and the columns', () => {
    expect(() => sql("status <> 'paid' OR paid_att IS NOT NULL")).toThrow(
      "'paid_att' at offset 20 is not a column of the table. Columns: paid_at, status, date. If it is something else, put it in double quotes.",
    );
  });

  it("refuses a column's TypeScript name, naming the column", () => {
    expect(() => sql('paidAt IS NOT NULL')).toThrow("'paidAt' at offset 0 is the TypeScript name of the column 'paid_at': write paid_at.");
  });

  it.each([
    ['paid_at > CURRENT_DATE', '${t.paidAt} > CURRENT_DATE'],
    ['paid_at < current_timestamp', '${t.paidAt} < current_timestamp'],
    ['status::my_type = 1', '${t.status}::my_type = 1'],
    ['CAST(status AS my_type) = 1', 'CAST(${t.status} AS my_type) = 1'],
    ["paid_at > now() - interval '1 day'", "${t.paidAt} > now() - interval '1 day'"],
    ["status = my_type 'x'", "${t.status} = my_type 'x'"],
    ['status COLLATE "ucs_basic" = 1', '${t.status} COLLATE "ucs_basic" = 1'],
    ["date_trunc('day', paid_at) = my_schema.my_fn(status)", "date_trunc('day', ${t.paidAt}) = my_schema.my_fn(${t.status})"],
  ])('accepts %s', (input, output) => {
    expect(sql(input)).toBe(output);
  });

  it('a word after AS is a type, even on a table with a column of that name', () => {
    expect(sql('CAST(paid_at AS date) = date')).toBe('CAST(${t.paidAt} AS date) = ${t.date}');
  });

  it('refuses a parenthesis with no partner, at its place', () => {
    expect(() => sql('status = 1)')).toThrow("')' at offset 10 closes nothing.");
    expect(() => sql('lower((status)')).toThrow("'(' at offset 5 is never closed.");
    expect(sql("status = ')'")).toBe("${t.status} = ')'");
  });
});

describe('tokenizePredicate: facts, no target text', () => {
  it('cuts a predicate into copied text and column references', () => {
    expect(tokenizePredicate("closed_at IS NULL AND status = 'x'", cols)).toEqual([
      { column: 'closed_at', prop: 'closedAt' },
      { text: ' IS NULL AND ' },
      { column: 'status', prop: 'status' },
      { text: " = 'x'" },
    ]);
  });

  it('keeps quoted text as written (the renderer escapes it), and cuts out only real column references', () => {
    expect(tokenizePredicate("lower(name) <> '${x}' AND date::text = col", cols)).toEqual([
      { text: 'lower(' },
      { column: 'name', prop: 'name' },
      { text: ") <> '${x}' AND " },
      { column: 'date', prop: 'date' },
      { text: '::text = ' },
      { column: 'col', prop: 'col' },
    ]);
  });

  it('the renderer requires the table parameter', () => {
    expect(() => drizzlePostgresConstraints.predicate([{ text: 'x' }], '')).toThrow(/tableParam/);
  });
});
