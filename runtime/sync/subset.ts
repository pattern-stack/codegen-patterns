/**
 * A subset of a feed, as a browser asks for it (SYNC-2, `docs/specs/SYNC-2.md` § A subset): a filter, a sort and a page.
 *
 * **What was sent is never sent on.** It is parsed by a small grammar, every column is looked up in the feed's own and every
 * value is a parameter, and what goes to Electric is printed from the parse. Anything the grammar doesn't have is refused.
 * The grammar is what the pinned `@tanstack/electric-db-collection` prints for a live query (its `sql-compiler.ts`).
 */
import { BadRequestError } from '../errors';

/** The keys a subset may have, as Electric names them. */
export const SUBSET_KEYS = ['where', 'params', 'order_by', 'limit', 'offset'] as const;
export type SubsetKey = (typeof SUBSET_KEYS)[number];

/** A subset, printed: the body Electric is asked with. */
export interface Subset {
  /** Always there: Electric answers a subset that asks for nothing as a plain request of the feed, which has no rows. */
  readonly where: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly order_by?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/** How deep `where` may nest. Deeper than any screen asks, and far from the end of the stack. */
const MAX_DEPTH = 100;

/** A 400 that names what of the subset was not taken. */
export function subsetRefused(key: string, why: string): BadRequestError {
  return new BadRequestError(`${key}: ${why}`, { code: 'subset_refused', details: { key } });
}

const isKey = (key: string): key is SubsetKey => (SUBSET_KEYS as readonly string[]).includes(key);

/**
 * The subset `given` asks for, printed for Electric, or a 400 naming the key.
 *
 * @param columns the columns a subset of this feed may name.
 */
export function parseSubset(given: Readonly<Record<string, unknown>>, columns: readonly string[]): Subset {
  for (const key of Object.keys(given)) if (!isKey(key)) throw subsetRefused(key, `a subset has only ${SUBSET_KEYS.join(', ')}`);
  const { where, params, order_by: orderBy, limit, offset } = given as Readonly<Partial<Record<SubsetKey, unknown>>>;
  const filter = parseFilter(where, params, columns);
  return {
    ...filter,
    ...(orderBy === undefined ? {} : { order_by: parseOrder(text('order_by', orderBy), columns) }),
    ...(limit === undefined ? {} : { limit: count('limit', limit) }),
    ...(offset === undefined ? {} : { offset: count('offset', offset) }),
  };
}

function text(key: SubsetKey, value: unknown): string {
  if (typeof value !== 'string') throw subsetRefused(key, 'expected text');
  return value;
}

function count(key: SubsetKey, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw subsetRefused(key, 'expected a whole number, 0 or more');
  return value;
}

/** The filter and the values it uses, re-numbered from 1. A value it doesn't use, or uses and doesn't have, is refused. */
function parseFilter(where: unknown, params: unknown, columns: readonly string[]): Pick<Subset, 'where' | 'params'> {
  const values = paramsOf(params);
  const used = new Map<string, number>();
  // No filter is every row of the feed, said as the client says it.
  const asked = where === undefined ? 'true = true' : text('where', where);
  const printed = printFilter(new Reader('where', asked, columns).filter(), (n) => {
    if (!values.has(n)) throw subsetRefused('params', `there is no value for $${n}`);
    if (!used.has(n)) used.set(n, used.size + 1);
    return `$${used.get(n)}`;
  });
  for (const n of values.keys()) if (!used.has(n)) throw subsetRefused('params', `where doesn't use $${n}`);
  return {
    // In parentheses, always: it narrows the feed whatever joins it to the feed's own rule, an "or" at its top included.
    where: `(${printed})`,
    ...(used.size === 0 ? {} : { params: Object.fromEntries([...used].map(([n, at]) => [String(at), values.get(n)!])) }),
  };
}

function paramsOf(params: unknown): ReadonlyMap<string, string> {
  if (params === undefined) return new Map();
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw subsetRefused('params', 'expected { "1": "…" }');
  return new Map(
    Object.entries(params).map(([n, value]) => {
      if (!/^[1-9]\d{0,5}$/.test(n)) throw subsetRefused('params', `'${n}' is no parameter number`);
      if (typeof value !== 'string') throw subsetRefused('params', `expected text for $${n}`);
      return [n, value];
    }),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The grammar
// ---------------------------------------------------------------------------------------------------------------------

/** A filter, parsed. Nothing of the text is left but a column's name, which is one of the feed's, and parameter numbers. */
type Filter =
  | { readonly is: 'or' | 'and'; readonly of: readonly Filter[] }
  | { readonly is: 'not'; readonly of: Filter }
  | { readonly is: 'compare'; readonly column: string; readonly op: Operator; readonly param: string; readonly paramFirst: boolean }
  | { readonly is: 'any'; readonly column: string; readonly param: string }
  | { readonly is: 'null'; readonly column: string; readonly not: boolean }
  | { readonly is: 'constant'; readonly value: boolean };

const COMPARISONS = ['=', '<', '<=', '>', '>='] as const;
const MATCHES = ['LIKE', 'ILIKE'] as const;
type Operator = (typeof COMPARISONS)[number] | (typeof MATCHES)[number];

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The filter's text for Electric. A nested AND, OR is always in parentheses, so it reads as it was parsed. */
function printFilter(filter: Filter, param: (n: string) => string): string {
  const nested = (inner: Filter): string => (inner.is === 'or' || inner.is === 'and' ? `(${printFilter(inner, param)})` : printFilter(inner, param));
  switch (filter.is) {
    case 'or':
      return filter.of.map(nested).join(' OR ');
    case 'and':
      return filter.of.map(nested).join(' AND ');
    case 'not':
      return `NOT (${printFilter(filter.of, param)})`;
    case 'compare': {
      const [column, value] = [quoted(filter.column), param(filter.param)];
      return filter.paramFirst ? `${value} ${filter.op} ${column}` : `${column} ${filter.op} ${value}`;
    }
    case 'any':
      return `${quoted(filter.column)} = ANY(${param(filter.param)})`;
    case 'null':
      return `${quoted(filter.column)} IS ${filter.not ? 'NOT ' : ''}NULL`;
    case 'constant':
      return `true = ${filter.value}`;
  }
}

function parseOrder(order: string, columns: readonly string[]): string {
  return new Reader('order_by', order, columns).order();
}

/** One token: a word in upper case, a symbol, a quoted name (`"`) or a parameter's number (`$`). */
interface Lexeme {
  readonly kind: 'word' | 'symbol' | '"' | '$' | 'end';
  readonly text: string;
}
const END: Lexeme = { kind: 'end', text: 'the end' };
const LEXEME = /\s*(?:("(?:[^"]|"")+")|\$([1-9]\d{0,5})(?!\d)|([A-Za-z]+)(?![\w$])|(<=|>=|=|<|>|\(|\)|,))/y;

/** Reads the grammar, one token of lookahead. */
class Reader {
  readonly #lexemes: readonly Lexeme[];
  #at = 0;
  #depth = 0;

  constructor(
    readonly key: 'where' | 'order_by',
    source: string,
    readonly columns: readonly string[],
  ) {
    this.#lexemes = [...this.#split(source)];
  }

  *#split(source: string): Generator<Lexeme> {
    let at = 0;
    const end = source.trimEnd().length;
    while (at < end) {
      LEXEME.lastIndex = at;
      const [all, name, param, word, symbol] = LEXEME.exec(source) ?? [];
      if (all === undefined) throw subsetRefused(this.key, `can't read it from character ${at + 1}`);
      at += all.length;
      if (name !== undefined) yield { kind: '"', text: name.slice(1, -1).replaceAll('""', '"') };
      else if (param !== undefined) yield { kind: '$', text: param };
      else if (word !== undefined) yield { kind: 'word', text: word.toUpperCase() };
      else yield { kind: 'symbol', text: symbol! };
    }
  }

  get #next(): Lexeme {
    return this.#lexemes[this.#at] ?? END;
  }

  /** Whether the next token is this word or symbol; if so, it is read. */
  #skip(token: string): boolean {
    const { kind, text } = this.#next;
    if ((kind !== 'word' && kind !== 'symbol') || text !== token) return false;
    this.#at += 1;
    return true;
  }

  #expect(token: string): void {
    if (!this.#skip(token)) this.#refuse(token);
  }

  #refuse(expected: string): never {
    const { kind, text } = this.#next;
    const found = { '"': `"${text}"`, $: `$${text}`, word: text, symbol: text, end: text }[kind];
    throw subsetRefused(this.key, `expected ${expected}, found ${found}`);
  }

  /** A column of the feed. Always quoted, as the client prints it: a bare name is refused. */
  #column(): string {
    const { kind, text } = this.#next;
    if (kind !== '"') this.#refuse('a quoted column');
    if (!this.columns.includes(text)) throw subsetRefused(this.key, `the feed has no column "${text}"`);
    this.#at += 1;
    return text;
  }

  #param(): string {
    const { kind, text } = this.#next;
    if (kind !== '$') this.#refuse('a parameter ($1)');
    this.#at += 1;
    return text;
  }

  #done(): void {
    if (this.#next !== END) this.#refuse('the end');
  }

  order(): string {
    const printed: string[] = [];
    do {
      const column = quoted(this.#column());
      const direction = this.#skip('DESC') ? ' DESC' : this.#skip('ASC') ? ' ASC' : '';
      let nulls = '';
      if (this.#skip('NULLS')) {
        if (this.#skip('FIRST')) nulls = ' NULLS FIRST';
        else {
          this.#expect('LAST');
          nulls = ' NULLS LAST';
        }
      }
      printed.push(`${column}${direction}${nulls}`);
    } while (this.#skip(','));
    this.#done();
    return printed.join(', ');
  }

  filter(): Filter {
    const filter = this.#or();
    this.#done();
    return filter;
  }

  #or(): Filter {
    this.#depth += 1;
    if (this.#depth > MAX_DEPTH) throw subsetRefused(this.key, `more than ${MAX_DEPTH} levels of parentheses`);
    const of = [this.#and()];
    while (this.#skip('OR')) of.push(this.#and());
    this.#depth -= 1;
    return of.length === 1 ? of[0]! : { is: 'or', of };
  }

  #and(): Filter {
    const of = [this.#not()];
    while (this.#skip('AND')) of.push(this.#not());
    return of.length === 1 ? of[0]! : { is: 'and', of };
  }

  #not(): Filter {
    if (this.#skip('NOT')) {
      this.#expect('(');
      return { is: 'not', of: this.#closed() };
    }
    return this.#skip('(') ? this.#closed() : this.#test();
  }

  /** What follows a `(`, and its `)`. */
  #closed(): Filter {
    const inner = this.#or();
    this.#expect(')');
    return inner;
  }

  #test(): Filter {
    if (this.#skip('FALSE')) return { is: 'constant', value: false };
    if (this.#skip('TRUE')) {
      // `true = true` is how the client asks for a subset with no filter.
      if (this.#skip('=')) this.#expect('TRUE');
      return { is: 'constant', value: true };
    }
    if (this.#next.kind === '$') {
      const param = this.#param();
      const op = this.#operator(COMPARISONS);
      return { is: 'compare', column: this.#column(), op, param, paramFirst: true };
    }
    const column = this.#column();
    if (this.#skip('IS')) {
      const not = this.#skip('NOT');
      this.#expect('NULL');
      return { is: 'null', column, not };
    }
    const op = this.#operator([...COMPARISONS, ...MATCHES]);
    if (op === '=' && this.#skip('ANY')) {
      this.#expect('(');
      const param = this.#param();
      this.#expect(')');
      return { is: 'any', column, param };
    }
    return { is: 'compare', column, op, param: this.#param(), paramFirst: false };
  }

  #operator(allowed: readonly Operator[]): Operator {
    return allowed.find((op) => this.#skip(op)) ?? this.#refuse(allowed.join(', '));
  }
}
