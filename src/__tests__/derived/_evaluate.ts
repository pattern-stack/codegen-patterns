/**
 * Runs rendered backend files in this process: each is transpiled, its imports are answered from the rendered set, from
 * this repo's `runtime/` (the vendored `@shared/*` names) or from `node_modules`, and its exports are returned. So a test
 * can send a request to a generated controller or call a generated command without a project, an install or a database.
 *
 * `fakes` answers an import of a rendered file whose path ends so (`.use-case.ts`), instead of running it: what the file
 * under test only calls. `anyClass` is one that has whatever class is asked of it.
 */
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { REPO_ROOT } from './_inputs';

const requireHere = createRequire(join(REPO_ROOT, 'package.json'));
const transpiler = new Bun.Transpiler({
	loader: 'ts',
	target: 'bun',
	tsconfig: JSON.stringify({ compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true } }),
});

/** The vendored names that are not their runtime path (`VENDORED_RUNTIME_FILES`, `src/cli/shared/init-scaffold.ts`). */
const RENAMED: Readonly<Record<string, string>> = { 'http/page': 'http/pagination', openapi: 'shared/openapi/index' };

export type Exports = Record<string, unknown>;

/** A module that exports any class it is asked for: each its own, so a container can tell them apart. */
export const anyClass = (): Exports =>
	new Proxy<Exports>({}, { get: (made, name) => (typeof name === 'string' && name !== 'then' ? (made[name] ??= { [name]: class {} }[name]) : undefined) });

export async function evaluate(files: ReadonlyMap<string, string>, entry: string, fakes: Readonly<Record<string, Exports>> = {}): Promise<Exports> {
	const loaded = new Map<string, Exports>();

	const answer = async (from: string, specifier: string): Promise<Exports> => {
		if (specifier.startsWith('.')) return load(`${posix.normalize(posix.join(posix.dirname(from), specifier))}.ts`);
		if (specifier.startsWith('@shared/')) {
			const path = specifier.slice('@shared/'.length);
			return (await import(join(REPO_ROOT, 'runtime', RENAMED[path] ?? path))) as Exports;
		}
		return (await import(specifier.startsWith('bun:') ? specifier : requireHere.resolve(specifier))) as Exports;
	};

	const load = async (path: string): Promise<Exports> => {
		const fake = Object.entries(fakes).find(([end]) => path.endsWith(end));
		if (fake) return fake[1];
		const known = loaded.get(path);
		if (known) return known;
		const source = files.get(path);
		if (source === undefined) throw new Error(`evaluate: ${entry} imports ${path}, which is not rendered. Rendered: ${[...files.keys()].join(', ')}`);
		const exports: Exports = {};
		loaded.set(path, exports);
		const imports: Record<string, Exports> = {};
		let code = transpiler.transformSync(source);
		for (const [statement, names, specifier] of [...code.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["'];?$/gm)]) {
			imports[specifier!] = await answer(path, specifier!);
			code = code.replace(statement, `const {${names!.replace(/\s+as\s+/g, ': ')}} = __imports[${JSON.stringify(specifier)}];`);
		}
		const names = transpiler.scan(source).exports;
		code = code.replace(/^export\s+(?=const|class|function|let|async)/gm, '').replace(/^export\s*\{[^}]*\};?$/gm, '');
		const run = new Function('__imports', 'require', `${code}\nreturn { ${names.join(', ')} };`);
		return Object.assign(exports, run(imports, requireHere) as Exports);
	};
	return load(entry);
}
