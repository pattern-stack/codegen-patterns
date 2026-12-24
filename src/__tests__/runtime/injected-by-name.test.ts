/**
 * Every class Nest builds in `runtime/` names what it takes: each constructor parameter has `@Inject(…)`.
 *
 * The package build (tsup) writes no type metadata. So in an app with `runtime: package`, Nest passes `undefined` for a
 * parameter that is there by its type alone, and says nothing: with sign-in installed, every request was a 500. From source it
 * works, which is why only this test, and the boot of the packed package (`just test-post-publish`), can see it.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Glob } from 'bun';
import ts from 'typescript';

const ROOT = resolve(import.meta.dir, '../../..');
/** Built by hand (`new ZodValidationPipe(schema)`), never by Nest. */
const BUILT_BY_HAND = new Set(['ZodValidationPipe']);
const NEST = new Set(['Injectable', 'Controller', 'Module', 'Catch', 'WebSocketGateway']);

const decoratorsOf = (node: ts.Node): string[] =>
	(ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).map((d) =>
		(ts.isCallExpression(d.expression) ? d.expression.expression : d.expression).getText(),
	);

/**
 * The parameters Nest would have to know by type: no `@Inject`. A default excuses none: from the package it would stand in for
 * what the app provides, and nothing would say so.
 */
function takenByType(file: string, text: string): string[] {
	const found: string[] = [];
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
	const visit = (node: ts.Node): void => {
		if (ts.isClassDeclaration(node) && node.name && decoratorsOf(node).some((d) => NEST.has(d)) && !BUILT_BY_HAND.has(node.name.text)) {
			const built = node.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && m.body !== undefined);
			for (const p of built?.parameters ?? []) {
				if (!decoratorsOf(p).includes('Inject')) found.push(`${file}: ${node.name.text} takes ${p.name.getText()}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

describe('what Nest builds in runtime/ is injected by name', () => {
	it('every constructor parameter has @Inject', () => {
		const files = [...new Glob('runtime/**/*.ts').scanSync(ROOT)].filter((f) => !/\.(test|spec)\.ts$|__tests__/.test(f));
		expect(files.length).toBeGreaterThan(100);
		expect(files.flatMap((f) => takenByType(f, readFileSync(join(ROOT, f), 'utf8')))).toEqual([]);
	});

	it('names a parameter that is there by its type alone, one with a default too', () => {
		const text = '@Injectable() class Guard { constructor(private readonly reflector: Reflector, @Inject(DB) db: Db, options: Options = {}) {} }';
		expect(takenByType('guard.ts', text)).toEqual(['guard.ts: Guard takes reflector', 'guard.ts: Guard takes options']);
	});
});
