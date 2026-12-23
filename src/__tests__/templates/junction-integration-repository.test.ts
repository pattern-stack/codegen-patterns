/**
 * Template-emission tests for the junction integration surface (#374).
 *
 * Invokes templates/junction/new/prompt.js against fixtures (so the derivation
 * is under test, not hand-built locals), then renders repository.ejs.t and
 * asserts:
 *   - TIntegrationWrite / TIntegrationProjection (role + role-less)
 *   - JunctionIntegrationConfig literal with LIVE refTable handles, deduped imports
 *   - extends JunctionIntegrationRepository<E, EWrite, EProjection>
 *   - roleColumn emitted as 'role' / null (not HTML-escaped)
 *   - the two pairing finders are preserved
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import ejs from 'ejs';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import promptModule from '../../../templates/junction/new/prompt.js';

const REPO_TEMPLATE = readFileSync(
  resolve(import.meta.dir, '../../../templates/junction/new/repository.ejs.t'),
  'utf8',
);

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i] === '---') { end = i; break; }
  return end === -1 ? source : lines.slice(end + 1).join('\n');
}

/** The endpoints' entity YAMLs — prompt.js reads each endpoint's plural from its own (NAME-0). */
const ENDPOINTS: Record<string, string> = {
  opportunity: 'opportunities',
  contact: 'contacts',
  activity: 'activities',
};

/**
 * Write a junction YAML (and its endpoints' entity YAMLs under `entities/`) to
 * a temp project and run the real prompt.js against it from there.
 */
async function localsFromYaml(yaml: string): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(resolve(tmpdir(), 'junction-integration-'));
  mkdirSync(resolve(dir, 'entities'));
  for (const [name, plural] of Object.entries(ENDPOINTS)) {
    writeFileSync(resolve(dir, 'entities', `${name}.yaml`), `entity:\n  name: ${name}\n  plural: ${plural}\n`);
  }
  const file = resolve(dir, 'junction.yaml');
  writeFileSync(file, yaml, 'utf8');
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return (await promptModule.prompt({ args: { yaml: file } })) as Record<string, unknown>;
  } finally {
    process.chdir(cwd);
  }
}

const render = (locals: Record<string, unknown>) =>
  ejs.render(extractBody(REPO_TEMPLATE), locals, { rmWhitespace: false });

// The identity role is declared with `choices:` (`values:` is a schema error, #690).
const ROLE_YAML = `pattern: Junction
between: [opportunity, contact]
fields:
  role:
    type: enum
    choices: [champion, decision_maker, influencer]
    nullable: false
`;

const ROLELESS_YAML = `pattern: Junction
between: [opportunity, activity]
`;

describe('junction integration emission — role-bearing (opportunity_contact)', () => {
  it('derives the integration write/projection locals + parent imports', async () => {
    const locals = await localsFromYaml(ROLE_YAML);
    expect(locals.leftIntegrationWriteKey).toBe('opportunityExternalId');
    expect(locals.rightIntegrationWriteKey).toBe('contactExternalId');
    expect(locals.roleColumnCamel).toBe('role');
    expect((locals.junctionIntegrationConfig as any).leftRefTable).toBe('opportunities');
    expect((locals.junctionIntegrationConfig as any).rightRefTable).toBe('contacts');
    expect(locals.integrationParentImports).toHaveLength(2);
  });

  it('emits TIntegrationWrite with both external ids + role union + userId', async () => {
    const out = render(await localsFromYaml(ROLE_YAML));
    expect(out).toContain('export interface OpportunityContactIntegrationWrite {');
    expect(out).toContain('readonly opportunityExternalId: string;');
    expect(out).toContain('readonly contactExternalId: string;');
    expect(out).toContain("readonly role: 'champion' | 'decision_maker' | 'influencer';");
    expect(out).toContain('readonly userId: string;');
  });

  it('emits TIntegrationProjection with composite id + local FKs + role + timestamps', async () => {
    const out = render(await localsFromYaml(ROLE_YAML));
    expect(out).toContain('export interface OpportunityContactIntegrationProjection {');
    expect(out).toContain('readonly id: string;');
    expect(out).toContain('readonly opportunityId: string;');
    expect(out).toContain('readonly contactId: string;');
    expect(out).toContain('readonly createdAt: Date;');
  });

  it('extends JunctionIntegrationRepository with the three params + live refTables', async () => {
    const out = render(await localsFromYaml(ROLE_YAML));
    expect(out).toContain('extends JunctionIntegrationRepository<');
    expect(out).toContain('OpportunityContactIntegrationWrite,');
    expect(out).toContain('OpportunityContactIntegrationProjection');
    expect(out).toContain("left: { column: 'opportunityId', refTable: opportunities }");
    expect(out).toContain("right: { column: 'contactId', refTable: contacts }");
    expect(out).toContain("roleColumn: 'role'");
    expect(out).not.toContain('&#39;');
  });

  it('imports the parent tables (deduped) and keeps both pairing finders', async () => {
    const out = render(await localsFromYaml(ROLE_YAML));
    expect(out).toContain("import { opportunities } from '../opportunities/opportunity.entity';");
    expect(out).toContain("import { contacts } from '../contacts/contact.entity';");
    expect(out).toContain('async findByOpportunityId(');
    expect(out).toContain('async findByContactId(');
    expect(out).toContain('integrationUpsertOne, findByExternalIdProjected, softDeleteByExternalId');
  });
});

describe('junction integration emission — role-less (opportunity_activity)', () => {
  it('emits roleColumn: null and omits role from the interfaces', async () => {
    const locals = await localsFromYaml(ROLELESS_YAML);
    expect(locals.roleColumnCamel).toBeNull();
    const out = render(locals);
    expect(out).toContain('roleColumn: null');
    expect(out).not.toContain('readonly role:');
  });

  // LINK-1: both ends here are unscoped, and the line is still printed. `entity new` rewrites the manifest and not a
  // junction's files, so a condition decided now would leave the link unscoped the day an end becomes scoped.
  it("reads the link's ends from the manifest, whatever they are today", async () => {
    const out = render(await localsFromYaml(ROLELESS_YAML));
    expect(out).toContain('ends: SCOPES.opportunityActivities.ends,');
    expect(out).toContain("import { SCOPES, type Relations } from '");
  });
});
