/**
 * Codegen needs no name from `@pattern-stack/jobs` that the published version lacks (ACCESS-2b-1).
 *
 * The two packages are released apart, and an app takes whichever jobs version codegen's peer range allows. Every other
 * gate packs this checkout's own copy, so a name added here and used by codegen's runtime passes them all, and the app
 * that installs both from npm doesn't start.
 *
 * `published-exports.json` is what the version at the bottom of that range exports, read from its type declarations
 * (`npm pack @pattern-stack/jobs@<version>`). Raising the range means refreshing it: the first test says so.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '../../..');
const published = JSON.parse(fs.readFileSync(path.join(REPO, 'test/fixtures/jobs-package/published-exports.json'), 'utf8')) as {
  version: string;
  exports: Record<string, string>;
};
const PACKAGE = '@pattern-stack/jobs';

/** Every source codegen ships or prints: its runtime, its templates, and the generators that write imports as text. */
function sources(): string[] {
  return ['runtime', 'templates', 'src/emitters', 'src/cli'].flatMap((dir) =>
    fs
      .readdirSync(path.join(REPO, dir), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|t|mjs|js)$/.test(f))
      .map((f) => path.join(dir, f)),
  );
}

/** The names a text imports from the package, by entry (`.`, `./ports`). A star re-export asks for the entry alone. */
function importsOf(text: string): Array<{ entry: string; name: string }> {
  const found: Array<{ entry: string; name: string }> = [];
  for (const [, names, sub] of text.matchAll(/(?:import|export)\s+(?:type\s+)?(\{[^}]*\}|\*)\s+from\s+\\?['"]@pattern-stack\/jobs((?:\/[\w-]+)?)\\?['"]/g)) {
    const entry = `.${sub}`;
    if (names === '*') found.push({ entry, name: '*' });
    else {
      for (const part of names!.slice(1, -1).split(',')) {
        const name = part.replace(/\/\/.*$/gm, '').trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim();
        if (name) found.push({ entry, name });
      }
    }
  }
  return found;
}

const missingFrom = (text: string): string[] =>
  importsOf(text)
    .filter(({ entry, name }) => {
      const names = published.exports[entry]?.split(' ');
      return !names || (name !== '*' && !names.includes(name));
    })
    .map(({ entry, name }) => `${name} from '${PACKAGE}${entry.slice(1)}'`);

describe(`what codegen imports from ${PACKAGE}`, () => {
  it('is held to the version at the bottom of the peer range', () => {
    const { peerDependencies } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { peerDependencies: Record<string, string> };
    expect(peerDependencies[PACKAGE]).toBe(`^${published.version}`);
  });

  it('is in it, every name', () => {
    const files = sources();
    const missing = files.flatMap((f) => missingFrom(fs.readFileSync(path.join(REPO, f), 'utf8')).map((m) => `${f}: ${m}`));
    expect(missing).toEqual([]);
    // It read something: the runtime's jobs folder and the generated text.
    const seen = files.flatMap((f) => importsOf(fs.readFileSync(path.join(REPO, f), 'utf8')).map((i) => `${f}: ${i.name}`));
    expect(seen).toContain('runtime/subsystems/jobs/jobs-engine.ts: createRegistry');
    expect(seen).toContain('src/cli/shared/job-emission-generator.ts: jobFactory');
  });

  it('names one that is not', () => {
    expect(missingFrom("import { isNonRetryable } from '@pattern-stack/jobs/ports';")).toEqual(["isNonRetryable from '@pattern-stack/jobs/ports'"]);
    expect(missingFrom("export * from '@pattern-stack/jobs/new-entry';")).toEqual(["* from '@pattern-stack/jobs/new-entry'"]);
  });
});
