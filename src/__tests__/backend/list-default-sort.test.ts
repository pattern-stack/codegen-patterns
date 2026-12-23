/**
 * Template rendering tests for the backend list/search default sort
 * (#604 / GATE-2).
 *
 * The default sort used to be `desc(<plural>.createdAt), desc(<plural>.id)`
 * unconditionally. `resolveListQuery` defaults `sort_by` to `created_at`, so an
 * entity with no `timestamps` behavior ALWAYS took that branch — and emitted a
 * file that did not compile (`Property 'createdAt' does not exist on type
 * PgTableWithColumns<…>`). Six of eight fixture entities in the
 * integration-patterns set hit it, visibly, for as long as
 * `just test-smoke-integration` carved those errors out of its failure check.
 *
 * The rule these tests pin: **the default sort may only name a column the
 * entity actually declares.** Without `timestamps`, the uuid primary key alone
 * is the default — already a total order, which is the property the `id`
 * tie-break exists for.
 *
 * REL-2 (#587) changed the SHAPE, not the rule: the list read now emits the
 * sort as column KEYS (`ListOptions.sort`) rather than a rendered SQL fragment,
 * because the `with`-include path goes through the relational query builder,
 * which ALIASES the root table — so a fragment naming `accounts` references a
 * table that is not in scope there (measured; REL-2 §2.4). The assertions below
 * follow the new shape and keep asserting the same property.
 *
 * LAYER-2 moved the list's body from the list use case into the service's `page` (and the search's into its
 * `search`), so these render the service and read the one method.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';

const TEMPLATE_ROOT = resolve(
  import.meta.dir,
  '../../../templates/entity/new/backend',
);

/** Strip the Hygen front-matter so we render only the body, as Hygen does. */
function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  const end = lines.indexOf('---', 1);
  return end === -1 ? source : lines.slice(end + 1).join('\n');
}

function render(relPath: string, definition: unknown): string {
  const body = extractBody(readFileSync(resolve(TEMPLATE_ROOT, relPath), 'utf8'));
  const locals = buildBackendLocals(definition, withEntities());
  return ejs.render(body, locals, { rmWhitespace: false });
}

/** One method of the rendered service, from its doc comment to its closing brace. */
function serviceMethod(definition: unknown, name: string): string {
  const out = render('service.ejs.t', definition);
  const start = out.indexOf(`  async ${name}`);
  if (start === -1) throw new Error(`the service has no '${name}'`);
  const docStart = out.lastIndexOf('  /**', start);
  const end = out.indexOf('\n  }\n', start);
  return out.slice(docStart, end + 4);
}

const page = (definition: unknown) => serviceMethod(definition, 'page<');

// ---------------------------------------------------------------------------
// Fixtures: the same entity with and without the `timestamps` behavior.
// ---------------------------------------------------------------------------

const withoutTimestamps = {
  entity: { name: 'account', plural: 'accounts', pattern: 'Base' },
  fields: {
    name: { type: 'string', required: true },
  },
  behaviors: [],
};

const withTimestamps = { ...withoutTimestamps, behaviors: ['timestamps'] };

/** Same pair, carrying a `search` query so search.ejs.t renders its body. */
const searchQuery = [{ name: 'search', filters: ['name'], search: 'name' }];
const searchWithoutTimestamps = { ...withoutTimestamps, queries: searchQuery };
const searchWithTimestamps = { ...withTimestamps, queries: searchQuery };

// ===========================================================================
// service.ejs.t — `page`
// ===========================================================================

describe('backend service page — default sort', () => {
  it('never accesses a createdAt column for an entity without timestamps (#604)', () => {
    const out = page(withoutTimestamps);

    // The assertion that would have caught #604. Matched as a PROPERTY ACCESS
    // (`<table>.createdAt`), not as a substring: the emitted prose explains why
    // there is no `created_at` here, and must be allowed to say the words. What
    // may not survive is a read of a column the entity does not declare — that
    // is the thing that does not compile.
    expect(out).not.toMatch(/\.createdAt\b/);
    // And no line of code (as opposed to comment) may mention it at all.
    const code = out
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .join('\n');
    expect(code).not.toContain('createdAt');
    expect(code).not.toContain('created_at');
  });

  it('defaults to the primary key alone when there are no timestamps', () => {
    const out = page(withoutTimestamps);

    expect(out).toContain(": [{ column: 'id', direction: 'desc' }];");
  });

  it('keeps created_at + id as the default when timestamps are declared', () => {
    const out = page(withTimestamps);

    expect(out).toContain("{ column: 'createdAt', direction: 'desc' },");
    expect(out).toContain("{ column: 'id', direction: 'desc' },");
  });

  it('keeps the id tie-break on the caller-supplied-sort branch either way', () => {
    const tieBreak = "{ column: sortColumn, direction: resolvedQuery.sortOrder },";

    for (const definition of [withoutTimestamps, withTimestamps]) {
      const out = page(definition);
      expect(out).toContain(tieBreak);
      // The tie-break follows the caller's column in the SAME array literal.
      const callerBranch = out.slice(out.indexOf(tieBreak));
      expect(callerBranch).toStartWith(
        `${tieBreak}\n          { column: 'id', direction: 'desc' },`,
      );
    }
  });

  it('documents the sort it actually emits, in both shapes', () => {
    expect(page(withTimestamps)).toContain(
      'sort `created_at desc, id desc`',
    );
    expect(page(withoutTimestamps)).toContain('sort `id desc`');
  });

  it('does not promise a keyset seam it cannot have without timestamps', () => {
    const out = page(withoutTimestamps);

    // The seam directive itself (`// KEYSET SEAM (deferred …`) must be gone —
    // the replacement comment explains its absence, so match the directive, not
    // the phrase.
    expect(out).not.toMatch(/^\s*\/\/ KEYSET SEAM \(/m);
    expect(out).toContain('No KEYSET SEAM here');
    expect(out).toContain('nextCursor` is always null here');
    // …and it is still there where it is real.
    expect(page(withTimestamps)).toMatch(
      /^\s*\/\/ KEYSET SEAM \(/m,
    );
  });

  it('renders valid TypeScript in both shapes (balanced ternary, one sort)', () => {
    for (const definition of [withoutTimestamps, withTimestamps]) {
      const out = page(definition);
      expect(out.match(/const sortTerms: RuntimeSortTerm\[\] = isKnownColumn/g)).toHaveLength(1);
      // Exactly one `?` branch and one `:` branch survive the EJS conditionals.
      expect(out.match(/^\s+\? \[/gm)).toHaveLength(1);
      expect(out.match(/^\s+: \[/gm)).toHaveLength(1);
      // …and exactly one call passes it down.
      expect(out.match(/^\s+sort: sortTerms,$/gm)).toHaveLength(1);
    }
  });
});

// ===========================================================================
// service.ejs.t — `search`: no sort of its own: it pages through `page` (#744),
// so the rule above is the search's rule too, in one place.
// ===========================================================================

describe('backend service search — sorts through the page', () => {
  it('names no sort column and pages through `page`, in both shapes', () => {
    for (const definition of [searchWithoutTimestamps, searchWithTimestamps]) {
      const out = serviceMethod(definition, 'search(');

      expect(out).not.toMatch(/orderBy|\.createdAt\b|this\.repository\./);
      expect(out.match(/this\.page\(/g)).toHaveLength(1);
    }
  });

  it('the search use case is one line onto it', () => {
    const out = render('use-cases/search.ejs.t', searchWithTimestamps);
    expect(out.match(/return this\.service\.search\(searchInput\);/g)).toHaveLength(1);
    expect(out).not.toMatch(/listUseCase|rowFilter/);
  });
});
