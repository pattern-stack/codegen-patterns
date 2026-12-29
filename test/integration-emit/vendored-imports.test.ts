/**
 * Every name the vendored integration tree imports is exported by the runtime file that specifier vendors. The compile
 * smoke (`test/smoke-integration/`) builds `runtime: package`, where one barrel re-exports every subsystem, so only
 * this catches a name asked of the wrong subsystem's entry.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

import { emitFixture, emitFixturePatternStack } from './_emit';

const RUNTIME = resolve(import.meta.dir, '../../runtime');
/** `project init` writes this one in the app; no runtime file stands behind it. */
const APP_OWNED = new Set(['@shared/database/database.module']);

const runtimeFile = (specifier: string): string => {
  const base = join(RUNTIME, specifier.slice('@shared/'.length));
  const file = [`${base}.ts`, join(base, 'index.ts')].find((f) => existsSync(f));
  if (!file) throw new Error(`no runtime file behind '${specifier}'`);
  return file;
};

/** `<specifier> <name>` for every named import of a `@shared/` entry that the entry does not export. */
function missingExports(root: string): string[] {
  const imports = [...new Bun.Glob('**/*.ts').scanSync({ cwd: root, absolute: true })].flatMap((file) =>
    ts
      .createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest)
      .statements.filter(ts.isImportDeclaration)
      .flatMap((d) => {
        const specifier = (d.moduleSpecifier as ts.StringLiteral).text;
        const named = d.importClause?.namedBindings;
        if (!specifier.startsWith('@shared/') || APP_OWNED.has(specifier) || !named || !ts.isNamedImports(named)) return [];
        return named.elements.map((e) => ({ specifier, name: (e.propertyName ?? e.name).text }));
      }),
  );
  expect(imports.length).toBeGreaterThan(0);
  const entries = [...new Set(imports.map((i) => runtimeFile(i.specifier)))];
  const program = ts.createProgram(entries, { noEmit: true, skipLibCheck: true, moduleResolution: ts.ModuleResolutionKind.Bundler });
  const checker = program.getTypeChecker();
  const exported = new Map(
    entries.map((file) => [file, new Set(checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!).map((s) => s.name))]),
  );
  return [...new Set(imports.filter((i) => !exported.get(runtimeFile(i.specifier))!.has(i.name)).map((i) => `${i.specifier} ${i.name}`))].sort();
}

describe('the vendored tree imports each name from the subsystem that exports it', () => {
  for (const [wiring, emit] of [['nest', emitFixture], ['pattern-stack', emitFixturePatternStack]] as const) {
    it(wiring, () => {
      const { integrationsRoot } = emit('vendored');
      try {
        expect(missingExports(integrationsRoot)).toEqual([]);
      } finally {
        rmSync(dirname(dirname(integrationsRoot)), { recursive: true, force: true });
      }
    }, 60_000);
  }
});
