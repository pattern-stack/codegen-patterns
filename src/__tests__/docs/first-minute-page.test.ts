/**
 * A new person's first minute (TEN-2): the page shows the files the parity gate compiles and runs, byte for byte.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const FIXTURES = path.join(ROOT, 'test/smoke/fixtures-hono-parity');
const read = (file: string): string => fs.readFileSync(path.join(FIXTURES, file), 'utf8');

/** What the page calls each file, and where it is in the fixtures. */
const FILES: ReadonlyArray<[onThePage: string, file: string, language: string]> = [
  ['entities/household.yaml', 'household.yaml', 'yaml'],
  ['entities/member.yaml', 'member.yaml', 'yaml'],
  ['codegen.config.yaml', 'usage/households/access.yaml', 'yaml'],
  ['src/households/my-households.ts', 'usage/households/my-households.ts', 'ts'],
  ['src/households/nest.ts', 'usage/households/nest.ts', 'ts'],
  ['src/households/hono.ts', 'usage/households/hono.ts', 'ts'],
  ['first-minute.ts', 'usage/households/first-minute.ts', 'ts'],
];

describe("the first minute's page", () => {
  const page = fs.readFileSync(path.join(ROOT, 'docs/CONSUMER-SETUP.md'), 'utf8');

  test.each(FILES)('shows %s as the file that is run', (onThePage, file, language) => {
    expect(page).toContain(`\`${onThePage}\`:\n\n\`\`\`${language}\n${read(file)}\`\`\`\n`);
  });

  test('shows every one of the files', () => {
    const own = fs.readdirSync(path.join(FIXTURES, 'usage/households')).map((f) => `usage/households/${f}`);
    expect(['household.yaml', 'member.yaml', ...own].sort()).toEqual(FILES.map(([, file]) => file).sort());
  });
});
