/**
 * AST patching primitives for consumer code (ts-morph based).
 *
 * Used by `codegen project upgrade-openapi` (and future additive-install
 * commands, issue #188) to bring existing consumer files up to the shape
 * `project init` emits on a fresh project, **without** clobbering
 * user-authored content.
 *
 * Every helper is:
 *   - **idempotent**: applying twice leaves the file byte-identical to one
 *     application.
 *   - **surgical**: only touches the specific construct it owns. Existing
 *     imports, decorators, comments, and unrelated providers survive.
 *   - **honest about bail-outs**: when the file's shape is unexpected (e.g.
 *     a factory-based module, a `@Module()` decorator on something other
 *     than a class), the helper returns `{ changed: false, bail: '<reason>' }`
 *     and leaves the file untouched. Callers surface the bail message + the
 *     CONSUMER-SETUP pointer to the user.
 *
 * The helpers mutate a `SourceFile` in memory; the caller is responsible for
 * calling `sourceFile.save()` (or equivalent) once all patches are staged.
 */

import type { SourceFile, ClassDeclaration, ImportSpecifier } from 'ts-morph';
import { SyntaxKind, Node } from 'ts-morph';

// ---------------------------------------------------------------------------
// Result shape
// ---------------------------------------------------------------------------

export interface PatchResult {
	changed: boolean;
	/** Human-readable reason the patch could not be applied safely. */
	bail?: string;
	/** Short note explaining what was done (or why nothing was done). */
	note?: string;
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

/**
 * Ensure `import { <named...> } from '<moduleSpecifier>'` exists.
 *
 * Merge semantics:
 *   - If an import from the same module specifier already exists, add any
 *     missing named bindings to that import's named-imports clause.
 *   - Default or namespace imports from the module are preserved; we only
 *     append to the named-imports list.
 *   - Type-only imports are left as type-only and not widened. (We prepend a
 *     new value-level import if needed — though in our use case we only call
 *     this for value imports, so the scenario is rare.)
 */
export function ensureImport(
	sourceFile: SourceFile,
	moduleSpecifier: string,
	named: string[]
): PatchResult {
	if (named.length === 0) return { changed: false, note: 'no names requested' };

	const existing = sourceFile.getImportDeclaration(
		(imp) => imp.getModuleSpecifierValue() === moduleSpecifier
	);

	if (!existing) {
		sourceFile.addImportDeclaration({
			moduleSpecifier,
			namedImports: [...named].sort(),
		});
		return { changed: true, note: `added import from '${moduleSpecifier}'` };
	}

	// Don't widen a type-only import to a value import — that changes runtime
	// semantics. Bail if caller is asking for value bindings from a type-only
	// import.
	if (existing.isTypeOnly()) {
		// Add a *separate* value import directly after the type import to
		// avoid mangling the existing type-only one.
		sourceFile.insertImportDeclaration(existing.getChildIndex() + 1, {
			moduleSpecifier,
			namedImports: [...named].sort(),
		});
		return {
			changed: true,
			note: `added value import from '${moduleSpecifier}' (existing was type-only)`,
		};
	}

	const current = new Set(existing.getNamedImports().map((n) => n.getName()));
	const missing = named.filter((n) => !current.has(n));
	if (missing.length === 0) return { changed: false, note: 'import already satisfied' };

	existing.addNamedImports(missing.map((name) => ({ name })));
	return {
		changed: true,
		note: `added [${missing.join(', ')}] to existing import from '${moduleSpecifier}'`,
	};
}

/** A module an app may import from more than one place (the package, or its vendored copy), as one file of the app sees it. */
export interface ModulePlaces {
	/** The specifier the file should use. */
	specifier: string;
	/**
	 * Whether a specifier reaches the module: the path below it (`''`, or `/registry` for a file in it), and whether it goes
	 * to the right place already. Null for any other module.
	 */
	locate(specifier: string): { below: string; current: boolean } | null;
}

/** The name an import gives in its file. */
const localName = (specifier: ImportSpecifier): string => specifier.getAliasNode()?.getText() ?? specifier.getName();

/**
 * Point every import of the module at the right place, as it is written: its quotes, the order of its names and an `as`
 * stay. A name that then comes in twice comes in once.
 *
 * Bails, and changes nothing, when one of `names` comes from a module it doesn't know: that may be the same copy under
 * the app's own path alias, or a wrapper.
 */
export function repointImports(sourceFile: SourceFile, places: ModulePlaces, names: string[]): PatchResult {
	const imports = sourceFile.getImportDeclarations();
	for (const imp of imports) {
		if (places.locate(imp.getModuleSpecifierValue())) continue;
		const unknown = imp.getNamedImports().find((n) => names.includes(n.getName()));
		if (unknown) {
			return { changed: false, bail: `it imports ${unknown.getName()} from '${imp.getModuleSpecifierValue()}', a path codegen doesn't know` };
		}
	}

	const calls = sourceFile
		.getDescendantsOfKind(SyntaxKind.CallExpression)
		.filter((c) => ['import', 'require'].includes(c.getExpression().getText()));
	const moved = new Set<string>();
	for (const literal of [
		...[...imports, ...sourceFile.getExportDeclarations()].flatMap((d) => d.getModuleSpecifier() ?? []),
		...calls.flatMap((c) => c.getArguments().filter(Node.isStringLiteral)),
	]) {
		const written = literal.getLiteralValue();
		const at = places.locate(written);
		if (!at || at.current) continue;
		literal.setLiteralValue(places.specifier + at.below);
		moved.add(written);
	}

	let doubled = false;
	const seen = new Map<string, ImportSpecifier>();
	for (const specifier of imports.filter((i) => places.locate(i.getModuleSpecifierValue())).flatMap((i) => i.getNamedImports())) {
		const first = seen.get(localName(specifier));
		// Of a type and a value of one name, the value stays: it is both.
		const twice = first && isTypeOnly(first) && !isTypeOnly(specifier) ? first : first && specifier;
		if (twice !== specifier) seen.set(localName(specifier), specifier);
		if (twice) removeNamedImport(twice);
		doubled ||= twice !== undefined;
	}
	const notes = [
		...(moved.size > 0 ? [`imports from '${places.specifier}', not '${[...moved].join("', '")}'`] : []),
		...(doubled ? ['removed a second import of one name'] : []),
	];
	return { changed: notes.length > 0, note: notes.join('; ') };
}

const isTypeOnly = (specifier: ImportSpecifier): boolean =>
	specifier.isTypeOnly() || specifier.getImportDeclaration().isTypeOnly();

function removeNamedImport(specifier: ImportSpecifier): void {
	const declaration = specifier.getImportDeclaration();
	const last = declaration.getNamedImports().length === 1 && !declaration.getDefaultImport();
	if (last) declaration.remove();
	else specifier.remove();
}

/**
 * Ensure the file has each of `names`, under that name, as a value of the module. For code this run puts into the file.
 * Bails, and changes nothing, when the file has another thing of that name.
 */
export function ensureModuleNames(sourceFile: SourceFile, places: ModulePlaces, names: string[]): PatchResult {
	const imports = sourceFile.getImportDeclarations();
	const ours = imports.filter((i) => places.locate(i.getModuleSpecifierValue()));
	const has = (name: string) =>
		ours.some((i) => i.getNamedImports().some((n) => n.getName() === name && localName(n) === name && !isTypeOnly(n)));
	const missing = names.filter((name) => !has(name));
	if (missing.length === 0) return { changed: false, note: 'import already satisfied' };

	const taken = missing.find(
		(name) =>
			imports.some((i) => i.getNamedImports().some((n) => localName(n) === name) || i.getDefaultImport()?.getText() === name) ||
			sourceFile.getVariableDeclaration(name) ||
			sourceFile.getClass(name),
	);
	if (taken) return { changed: false, bail: `it has another ${taken} already` };

	const home = ours.find((i) => !i.isTypeOnly() && !i.getNamespaceImport() && ['', '/index'].includes(places.locate(i.getModuleSpecifierValue())!.below));
	if (home) home.addNamedImports(missing);
	else sourceFile.addImportDeclaration({ moduleSpecifier: places.specifier, namedImports: [...missing].sort() });
	return { changed: true, note: `added import from '${places.specifier}'` };
}

// ---------------------------------------------------------------------------
// Class declarations (OpenApiModule)
// ---------------------------------------------------------------------------

/**
 * Ensure a class declaration with the given name exists in the source file.
 * If missing, inserts `source` (a verbatim TypeScript snippet containing the
 * class) immediately **before** the anchor class (usually `AppModule`).
 *
 * If a class with the same name already exists, this is a no-op — even if
 * its decorator/body shape has drifted. We deliberately do **not** rewrite
 * existing classes: once the user has customised `OpenApiModule`, their
 * customisation wins. Callers are expected to surface a warning when that
 * happens so the user knows to audit.
 */
export function ensureClassDeclaration(
	sourceFile: SourceFile,
	className: string,
	snippet: string,
	opts: { insertBeforeClass?: string } = {}
): PatchResult {
	const existing = sourceFile.getClass(className);
	if (existing) {
		return {
			changed: false,
			note: `class '${className}' already present — leaving as-is`,
		};
	}

	const anchor = opts.insertBeforeClass
		? sourceFile.getClass(opts.insertBeforeClass)
		: undefined;

	if (anchor) {
		// Insert before everything attached to the anchor class — JSDoc and
		// decorators included. We anchor on the class's JSDoc block if
		// present (`getJsDocs()[0]`), fall back to its first decorator, and
		// finally to the class keyword. Without this, a JSDoc on the anchor
		// class ends up stranded above the inserted OpenApiModule.
		const jsDoc = anchor.getJsDocs()[0];
		const firstDecorator = anchor.getDecorators()[0];
		const anchorNode = jsDoc ?? firstDecorator ?? anchor;
		const insertPos = anchorNode.getStart();
		sourceFile.insertText(insertPos, ensureTrailingNewline(snippet) + '\n');
	} else {
		// Fall back to appending at end of file.
		sourceFile.addStatements('\n' + snippet.trimEnd() + '\n');
	}

	return { changed: true, note: `inserted class '${className}'` };
}

function ensureTrailingNewline(s: string): string {
	return s.endsWith('\n') ? s : s + '\n';
}

// ---------------------------------------------------------------------------
// @Module imports array
// ---------------------------------------------------------------------------

/**
 * Ensure `moduleName` appears in the `@Module({ imports: [...] })` decorator
 * of the given class declaration.
 *
 * Bail-out conditions (return `{ changed: false, bail: '...' }`):
 *   - Class has no `@Module()` decorator.
 *   - `@Module()` is not a call expression (e.g. a factory was used).
 *   - The decorator argument isn't an object literal.
 *   - `imports` exists but is not an array literal (e.g. a spread of a
 *     function result, a const alias, etc.).
 */
export function ensureModuleImportEntry(
	classDecl: ClassDeclaration,
	moduleName: string
): PatchResult {
	const decorator = classDecl.getDecorator('Module');
	if (!decorator) {
		return {
			changed: false,
			bail: `class '${classDecl.getName()}' has no @Module() decorator`,
		};
	}
	if (!decorator.isDecoratorFactory()) {
		return {
			changed: false,
			bail: `@Module on '${classDecl.getName()}' is not a call expression`,
		};
	}
	const [arg] = decorator.getArguments();
	if (!arg || !Node.isObjectLiteralExpression(arg)) {
		return {
			changed: false,
			bail: `@Module on '${classDecl.getName()}' takes a non-object argument (factory?)`,
		};
	}

	let importsProp = arg.getProperty('imports');
	if (!importsProp) {
		arg.addPropertyAssignment({
			name: 'imports',
			initializer: `[${moduleName}]`,
		});
		return { changed: true, note: `created imports: [${moduleName}]` };
	}

	if (!Node.isPropertyAssignment(importsProp)) {
		return {
			changed: false,
			bail: `@Module.imports on '${classDecl.getName()}' is not a simple property assignment`,
		};
	}

	const init = importsProp.getInitializer();
	if (!init || !Node.isArrayLiteralExpression(init)) {
		return {
			changed: false,
			bail: `@Module.imports on '${classDecl.getName()}' is not an array literal (spread/alias?)`,
		};
	}

	// Idempotency: bail out (as no-op) if moduleName already appears as a
	// top-level element. We only inspect direct children; if the user spreads
	// a variable that happens to contain `moduleName`, we can't see it, but
	// that's a rare enough shape not to over-engineer around.
	const already = init.getElements().some((el) => {
		// Plain identifier: `OpenApiModule`
		if (Node.isIdentifier(el) && el.getText() === moduleName) return true;
		// Spread of something named the same (unlikely, but harmless to check)
		if (Node.isSpreadElement(el)) {
			const expr = el.getExpression();
			if (Node.isIdentifier(expr) && expr.getText() === moduleName) return true;
		}
		return false;
	});
	if (already) {
		return { changed: false, note: `${moduleName} already in imports` };
	}

	// Insert BEFORE the first spread element, if any (convention: named
	// modules come before `...GENERATED_MODULES`).
	const elements = init.getElements();
	const spreadIdx = elements.findIndex((el) => Node.isSpreadElement(el));
	const insertAt = spreadIdx === -1 ? elements.length : spreadIdx;
	init.insertElement(insertAt, moduleName);

	return { changed: true, note: `added ${moduleName} to imports` };
}

// ---------------------------------------------------------------------------
// main.ts — Swagger bootstrap block
// ---------------------------------------------------------------------------

export interface MainSwaggerPatchOptions {
	/** The full Swagger block to inject (imports + in-bootstrap code). */
	swaggerImports: string[];
	/** Snippet inserted inside the bootstrap function, after `app` creation. */
	swaggerBlock: string;
}

/**
 * Best-effort patch of `src/main.ts`:
 *   - Skip if `SwaggerModule.setup(...)` is already called anywhere.
 *   - Otherwise: find the `NestFactory.create(...)` call, walk up to its
 *     containing statement, and insert `swaggerBlock` immediately after it.
 *     Add `swaggerImports` at the top of the file.
 *
 * Bails when:
 *   - `NestFactory.create(...)` is not found (consumer has an exotic
 *     bootstrap).
 */
export function ensureMainSwaggerBlock(
	sourceFile: SourceFile,
	opts: MainSwaggerPatchOptions
): PatchResult {
	// Already wired?
	const text = sourceFile.getFullText();
	if (/SwaggerModule\.setup\s*\(/.test(text)) {
		return { changed: false, note: 'SwaggerModule.setup already present' };
	}

	// Find `NestFactory.create(...)` call.
	const calls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
	const createCall = calls.find((c) => {
		const expr = c.getExpression();
		return Node.isPropertyAccessExpression(expr) && expr.getText() === 'NestFactory.create';
	});
	if (!createCall) {
		return {
			changed: false,
			bail: "couldn't find NestFactory.create(...) — custom bootstrap shape",
		};
	}

	// Walk up to the enclosing statement (usually
	// `const app = await NestFactory.create(...);`).
	let stmt: Node | undefined = createCall;
	while (stmt && !Node.isStatement(stmt)) stmt = stmt.getParent();
	if (!stmt) {
		return {
			changed: false,
			bail: "NestFactory.create(...) is not inside a statement",
		};
	}

	// Insert Swagger block right after the statement.
	const insertPos = stmt.getEnd();
	sourceFile.insertText(insertPos, '\n\n' + opts.swaggerBlock.trimEnd() + '\n');

	// Add required imports (merging into existing clauses where possible).
	for (const importLine of opts.swaggerImports) {
		const match = importLine.match(
			/^import\s+\{\s*([^}]+)\s*\}\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/
		);
		if (match) {
			const names = match[1]!.split(',').map((s) => s.trim()).filter(Boolean);
			ensureImport(sourceFile, match[2]!, names);
		} else {
			// Fallback: prepend verbatim at top of file.
			sourceFile.insertStatements(0, importLine);
		}
	}

	return { changed: true, note: 'inserted Swagger bootstrap block' };
}

// ---------------------------------------------------------------------------
// main.ts — RequesterContext boundary + closed-by-default boot-fail (ADR-043)
// ---------------------------------------------------------------------------

export interface MainRequesterContextPatchOptions {
	/** Import specifier the auth barrel resolves to (mode-aware). */
	authImport: string;
	/** The block inserted inside the bootstrap function, after `app` creation. */
	block: string;
}

/**
 * Best-effort patch of `src/main.ts` to wire the ADR-043 closed-by-default data
 * plane: `installRequesterContext(app)` + the boot-fail guard, inserted right
 * after `NestFactory.create(...)` so the boundary runs before `app.listen()`.
 *
 * Idempotent: skips if `installRequesterContext(` already appears anywhere.
 *
 * Bails when `NestFactory.create(...)` is not found (exotic bootstrap).
 */
export function ensureMainRequesterContextBlock(
	sourceFile: SourceFile,
	opts: MainRequesterContextPatchOptions
): PatchResult {
	const text = sourceFile.getFullText();
	if (/installRequesterContext\s*\(/.test(text)) {
		return { changed: false, note: 'installRequesterContext already present' };
	}

	const calls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
	const createCall = calls.find((c) => {
		const expr = c.getExpression();
		return Node.isPropertyAccessExpression(expr) && expr.getText() === 'NestFactory.create';
	});
	if (!createCall) {
		return {
			changed: false,
			bail: "couldn't find NestFactory.create(...) — custom bootstrap shape",
		};
	}

	let stmt: Node | undefined = createCall;
	while (stmt && !Node.isStatement(stmt)) stmt = stmt.getParent();
	if (!stmt) {
		return { changed: false, bail: 'NestFactory.create(...) is not inside a statement' };
	}

	// #651: the boot-fail probe (`resolveUserContext`) needs the app created
	// with `abortOnError: false` — with Nest's default, an unbound
	// AUTH_USER_CONTEXT exits the process inside `app.get` before the probe can
	// answer. Patched onto the create call's options (before the insert below,
	// which invalidates these nodes).
	const optionsNote = ensureAbortOnErrorFalse(createCall);
	if (optionsNote.bail) return { changed: false, bail: optionsNote.bail };

	const insertPos = stmt.getEnd();
	sourceFile.insertText(insertPos, '\n\n' + opts.block.trimEnd() + '\n');

	ensureImport(sourceFile, opts.authImport, [
		'installRequesterContext',
		'resolveUserContext',
	]);

	return { changed: true, note: 'inserted RequesterContext boundary + boot-fail block; NestFactory.create({ abortOnError: false })' };
}

/**
 * Make `NestFactory.create(Module[, options])` carry `abortOnError: false`
 * (#651). Adds the options object, or the property to an inline one; bails on
 * a non-literal options argument or an explicit `abortOnError: true`.
 */
function ensureAbortOnErrorFalse(createCall: Node): { bail?: string } {
	if (!Node.isCallExpression(createCall)) return { bail: 'NestFactory.create(...) is not a call' };
	const args = createCall.getArguments();
	// NestFactory.create(module) | (module, options) | (module, httpAdapter, options)
	const optionsArg = args.length === 1 ? null : args[args.length - 1]!;
	if (!optionsArg) {
		createCall.addArgument('{ abortOnError: false }');
		return {};
	}
	if (!Node.isObjectLiteralExpression(optionsArg)) {
		return { bail: 'NestFactory.create(...) options are not an inline object — add `abortOnError: false` by hand' };
	}
	const existing = optionsArg.getProperty('abortOnError');
	if (!existing) {
		optionsArg.addPropertyAssignment({ name: 'abortOnError', initializer: 'false' });
		return {};
	}
	if (Node.isPropertyAssignment(existing) && existing.getInitializer()?.getText() === 'false') return {};
	return { bail: 'NestFactory.create(...) sets abortOnError to something other than `false` — the boot-fail probe needs `false` (#651)' };
}

/**
 * Ensure a DYNAMIC module entry — a call expression like
 * `AuthModule.forRoot({...})` — appears in a class's `@Module({ imports: [...] })`.
 *
 * Unlike {@link ensureModuleImportEntry} (which matches a bare identifier), this
 * matches idempotently by the leading identifier (`matchIdentifier`, e.g.
 * `AuthModule`): if any imports element's text starts with it, this is a no-op.
 * Otherwise `elementText` (the full call expression) is inserted before the
 * first spread element (convention: named modules precede `...GENERATED_MODULES`).
 *
 * Same bail-outs as {@link ensureModuleImportEntry}.
 */
export function ensureModuleDynamicImportEntry(
	classDecl: ClassDeclaration,
	matchIdentifier: string,
	elementText: string
): PatchResult {
	const decorator = classDecl.getDecorator('Module');
	if (!decorator) {
		return { changed: false, bail: `class '${classDecl.getName()}' has no @Module() decorator` };
	}
	if (!decorator.isDecoratorFactory()) {
		return { changed: false, bail: `@Module on '${classDecl.getName()}' is not a call expression` };
	}
	const [arg] = decorator.getArguments();
	if (!arg || !Node.isObjectLiteralExpression(arg)) {
		return {
			changed: false,
			bail: `@Module on '${classDecl.getName()}' takes a non-object argument (factory?)`,
		};
	}

	const importsProp = arg.getProperty('imports');
	if (!importsProp) {
		arg.addPropertyAssignment({ name: 'imports', initializer: `[${elementText}]` });
		return { changed: true, note: `created imports: [${matchIdentifier}...]` };
	}
	if (!Node.isPropertyAssignment(importsProp)) {
		return {
			changed: false,
			bail: `@Module.imports on '${classDecl.getName()}' is not a simple property assignment`,
		};
	}
	const init = importsProp.getInitializer();
	if (!init || !Node.isArrayLiteralExpression(init)) {
		return {
			changed: false,
			bail: `@Module.imports on '${classDecl.getName()}' is not an array literal (spread/alias?)`,
		};
	}

	const already = init.getElements().some((el) => {
		const t = el.getText();
		return t === matchIdentifier || t.startsWith(matchIdentifier + '.');
	});
	if (already) {
		return { changed: false, note: `${matchIdentifier} already in imports` };
	}

	const elements = init.getElements();
	const spreadIdx = elements.findIndex((el) => Node.isSpreadElement(el));
	const insertAt = spreadIdx === -1 ? elements.length : spreadIdx;
	init.insertElement(insertAt, elementText);

	return { changed: true, note: `added ${matchIdentifier}.forRoot(...) to imports` };
}
