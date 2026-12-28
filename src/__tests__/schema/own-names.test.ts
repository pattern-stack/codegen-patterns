/**
 * An entity may be called anything: wherever the name meets one of codegen's own, the entity is refused in words, or what
 * is generated holds both. The names come from what is really written: every name a generated file imports, every
 * export and file of the browser tree.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import yaml from 'yaml';

import { camelCase } from '../../config/file-naming.js';
import { loadProjectApiContext } from '../../derived/api/project';
import type { EntityDefinitionInput } from '../../derived/api/entity';
import { planComposition } from '../../emitters/composition/emit-composition';
import { emitFrontendSet } from '../../emitters/frontend/index';
import { FieldTypeSchema, validateEntityDefinition } from '../../schema/entity-definition.schema';
import { generatedTypeName, IMPORTED_NAMES } from '../../schema/reserved-entity-names';
import { RENDER_MATRIX } from '../derived/_render-matrix';
import { RENDER_MODULES_DIR, renderAllBackendFiles } from '../derived/_render';
import { baselineSet, type DefinitionSet } from '../derived/_inputs';
import { ctx, entry } from '../emitters/frontend/_helpers';

// ── What a file binds ───────────────────────────────────────────────────────

/** Every name `text` imports, from the modules `from` takes. */
function imported(path: string, text: string, from: (module: string) => boolean = () => true): string[] {
	const names: string[] = [];
	for (const statement of parse(path, text).statements) {
		if (!ts.isImportDeclaration(statement) || !from((statement.moduleSpecifier as ts.StringLiteral).text)) continue;
		const clause = statement.importClause;
		if (clause?.name) names.push(clause.name.text);
		const bindings = clause?.namedBindings;
		if (bindings && ts.isNamespaceImport(bindings)) names.push(bindings.name.text);
		if (bindings && ts.isNamedImports(bindings)) names.push(...bindings.elements.map((e) => e.name.text));
	}
	return names;
}

const parse = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true);

/** The declarations of `text` that don't parse, and the names one scope of it binds twice. */
function faults(path: string, text: string): string[] {
	const source = parse(path, text);
	const out = ((source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics ?? []).map(
		(d) => `${path}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`,
	);
	// A value and a type may share a name; two of either may not, and an import takes both.
	const scope = (nodes: readonly ts.Node[], parameters: readonly ts.ParameterDeclaration[] = []) => {
		const values = new Set<string>();
		const types = new Set<string>();
		const bind = (name: string, spaces: readonly Set<string>[]) => {
			if (spaces.some((s) => s.has(name))) out.push(`${path}: '${name}' twice`);
			for (const s of spaces) s.add(name);
		};
		for (const p of parameters) if (ts.isIdentifier(p.name)) bind(p.name.text, [values]);
		for (const node of nodes) {
			if (ts.isImportDeclaration(node)) for (const name of imported(path, node.getText(source))) bind(name, [values, types]);
			else if (ts.isClassDeclaration(node) && node.name) bind(node.name.text, [values, types]);
			// An overload is its function's name again.
			else if (ts.isFunctionDeclaration(node) && node.name && node.body) bind(node.name.text, [values]);
			else if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) bind(d.name.text, [values]);
			if ((ts.isInterfaceDeclaration(node) && !values.has(node.name.text)) || ts.isTypeAliasDeclaration(node)) bind(node.name.text, [types]);
		}
	};
	scope(source.statements);
	const visit = (node: ts.Node) => {
		if (ts.isFunctionLike(node) && 'body' in node && node.body && ts.isBlock(node.body as ts.Node)) scope((node.body as ts.Block).statements, node.parameters);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return out;
}

// ── The server ──────────────────────────────────────────────────────────────

/** What the templates are told of the target; everything else about it they derive. */
const TARGETS = {
	nest: {},
	patternStack: { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } },
} as const;

/** The files of one entity, without the line that each pattern-stack render prints. */
function rendered(set: DefinitionSet, entity: string, target: keyof typeof TARGETS): Map<string, string> {
	const { log } = console;
	console.log = () => {};
	try {
		return renderAllBackendFiles(set, [entity], TARGETS[target]);
	} finally {
		console.log = log;
	}
}

/** `entity` of a set called `name` (`plural`) instead, everywhere the set says it. */
function renamed(set: DefinitionSet, entity: string, name: string, plural: string): DefinitionSet {
	const old = set.entities.find((d) => d.entity.name === entity)!.entity;
	const to = new Map([
		[entity, name],
		[old.plural, plural],
	]);
	const walk = (v: unknown): unknown => {
		if (typeof v === 'string') return to.get(v) ?? v;
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [to.get(k) ?? k, walk(x)]));
		return v;
	};
	return walk(set) as DefinitionSet;
}

const PLAIN: DefinitionSet = {
	entities: [
		{
			entity: { name: 'subject', plural: 'subjects' },
			// One field of each type, for what each column imports into the table's file.
			fields: {
				title: { type: 'string', required: true, index: true },
				...Object.fromEntries(FieldTypeSchema.options.filter((type) => type !== 'entity_ref').map((type) => [`a_${type}`, type === 'enum' ? { type, choices: ['one'] } : { type }])),
			},
			behaviors: ['timestamps', 'soft_delete'],
			queries: [{ by: ['title'] }, { name: 'search', filters: ['title'] }],
		} as unknown as EntityDefinitionInput,
	],
	junctions: [],
};

interface Where {
	set: DefinitionSet;
	entity: string;
	target: keyof typeof TARGETS;
}

/** Every name a generated file of an entity imports, with one place of each target that does. */
function importedNames(): Map<string, Where[]> {
	const found = new Map<string, Where[]>();
	const sets: DefinitionSet[] = [PLAIN, baselineSet(), ...RENDER_MATRIX];
	for (const set of sets) {
		for (const target of Object.keys(TARGETS) as (keyof typeof TARGETS)[]) {
			for (const { entity } of set.entities) {
				for (const [path, text] of rendered(set, entity.name, target)) {
					// What comes out of an entity's folder is named after that entity, and moves with it.
					const codegens = (module: string) => !module.startsWith('.') || !join(dirname(path), module).startsWith(`${RENDER_MODULES_DIR}/`);
					for (const name of imported(path, text, codegens)) {
						const places = found.get(name) ?? [];
						if (places.some((place) => place.target === target)) continue;
						found.set(name, [...places, { set, entity: entity.name, target }]);
					}
				}
			}
		}
	}
	return found;
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();

/** The entities that would lead to `imported`: a class of that name, or its repository's, service's or controller's. */
function entitiesNamed(imported: string): { name: string; plural: string }[] {
	const stems = /^[A-Z]/.test(imported) ? [imported, imported.replace(/(Repository|Service|Controller)$/, '')] : [];
	const byClass = [...new Set(stems)]
		.filter((stem) => stem && generatedTypeName(snake(stem)) === stem)
		.map((stem) => ({ name: snake(stem), plural: `${snake(stem)}s` }));
	// And the table's export, which is the plural's.
	const byTable = /^[a-z]/.test(imported) && camelCase(snake(imported)) === imported ? [{ name: 'subject', plural: snake(imported) }] : [];
	return [...byClass, ...byTable];
}

/** What an entity of this name is refused with, or nothing. */
function refusal(definition: unknown): string | null {
	try {
		validateEntityDefinition(structuredClone(definition));
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/** The faults of what an entity of this name generates; nothing where it is refused by name. */
function server(where: Where, name: string, plural: string): string[] {
	const set = renamed(where.set, where.entity, name, plural);
	const refused = refusal(set.entities.find((d) => d.entity.name === name));
	if (refused !== null) return refused.includes(`'${name}'`) || refused.includes(`'${plural}'`) ? [] : [refused];
	const files = rendered(set, name, where.target);
	const out: string[] = [];
	for (const [path, text] of files) {
		// An entity writes in its own module folder alone, so never over a file of codegen's own.
		if (!path.startsWith(`${RENDER_MODULES_DIR}/`) || !path.slice(RENDER_MODULES_DIR.length + 1).includes('/')) out.push(`writes ${path}`);
		out.push(...faults(path, text));
	}
	return out;
}

const NAMES = importedNames();

describe('an entity named as something a generated file imports', () => {
	it('is refused by name, or its files bind no name twice', () => {
		const wrong = new Set<string>();
		let tried = 0;
		for (const [name, places] of NAMES) {
			for (const candidate of entitiesNamed(name)) {
				// Where the name is imported, and in the plainest entity there is.
				for (const place of places.flatMap((p) => [p, { ...p, set: PLAIN, entity: 'subject' }])) {
					tried++;
					let faults: string[];
					try {
						faults = server(place, candidate.name, candidate.plural);
					} catch (error) {
						faults = [(error as Error).message];
					}
					for (const fault of faults) wrong.add(`${candidate.name} (${candidate.plural}): ${fault}`);
				}
			}
		}
		expect(tried).toBeGreaterThan(200);
		expect([...wrong]).toEqual([]);
	}, 60_000);

	it('is refused only where something imports the name', () => {
		const refused = [...IMPORTED_NAMES.types.keys(), ...IMPORTED_NAMES.values.keys()];
		expect(refused.filter((name) => !NAMES.has(name))).toEqual([]);
	});

	it('is told what to rename', () => {
		const definition = (name: string, plural: string) => ({ entity: { name, plural }, fields: { title: { type: 'string' } } });
		expect(refusal(definition('row_filter', 'row_filters'))).toContain(
			"Entity name 'row_filter' is taken: its class would be 'RowFilter', which the generated repository file imports. Rename the entity.",
		);
		expect(refusal(definition('passage', 'text'))).toContain(
			"Plural 'text' is taken: the table would be exported as 'text', which the generated table file imports. Give the entity another `plural:`.",
		);
		expect(refusal(definition('t', 'ts'))).toContain("Entity name 't' is taken: its columns' type would be 'TColumns'");
		for (const name of ['post', 'query', 'base', 'case', 'db', 'client']) expect(refusal(definition(name, `${name}_rows`))).toBeNull();
	});
});

// ── A pattern-stack module.ts, which holds every entity of its context as a local ────

const WORDS = `break case catch class const continue debugger default delete do else enum export extends finally for function if
	import in instanceof new return super switch this throw try typeof var void while with yield let static implements interface
	package private protected public await arguments eval undefined db deps service events database post`.split(/\s+/);

describe('an entity named as a word of JavaScript, or as what module.ts holds itself', () => {
	it('has a local there under a name that is free, and its own name in what the module gives', () => {
		const dir = mkdtempSync(join(tmpdir(), 'own-names-'));
		try {
			for (const name of WORDS) {
				writeFileSync(join(dir, `${name}.yaml`), yaml.stringify({ entity: { name, plural: `${name}_rows` }, fields: { title: { type: 'string' } } }));
			}
			const files = planComposition({
				relations: loadProjectApiContext(dir, null, { entitiesDir: dir, junctionsDir: join(dir, 'junctions') }).relations,
				modulesDir: 'src/modules',
				generatedDir: 'src/generated',
				drizzleTypeImport: '@shared/types/drizzle',
				commandsImport: '@shared/commands',
				runtimeImport: (module: string) => `@shared/${module}`,
				waysIn: ['rest'],
				openApiImport: '@shared/openapi',
				banner: '',
				access: { source: 'config', coreImport: '@shared/access/index' },
				events: null,
				integration: null,
				integrations: null,
				dryRun: true,
			});
			expect(files.flatMap((file) => faults(file.path, file.content))).toEqual([]);
			const module = files.find((file) => file.path.endsWith('modules/module.ts'))!.content;
			expect(module).toContain('    case: case_,');
			expect(module).toContain('    db: db_,');
			expect(module).toContain('    post,');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ── The browser ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The browser tree of these entities, or what they are refused with. */
function browser(...names: string[]): Map<string, string> | string {
	const dir = mkdtempSync(join(tmpdir(), 'own-names-'));
	try {
		const written = emitFrontendSet(ctx(names.map((name) => entry(name, `${name}s`))), join(dir, 'out'));
		return new Map(written.map((path) => [path.slice(dir.length + 5), readFileSync(path, 'utf8')]));
	} catch (error) {
		return (error as Error).message;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('an entity named as a file or a name of the browser tree', () => {
	it('is refused by name, or is written beside it', () => {
		const plain = browser('subject');
		if (typeof plain === 'string') throw new Error(plain);
		const own = new Set<string>();
		for (const [path, text] of plain) {
			own.add(path.split('/').at(-1)!.replace(/\.ts$/, '').replaceAll('-', '_'));
			for (const name of imported(path, text)) own.add(snake(name));
		}
		const candidates = [...own].filter((name) => /^[a-z][a-z0-9_]*$/.test(name) && !name.includes('subject'));
		expect(candidates).toEqual(expect.arrayContaining(['request', 'live', 'session', 'index']));
		const wrong: string[] = [];
		for (const name of candidates) {
			if (refusal({ entity: { name, plural: `${name}s` }, fields: { title: { type: 'string' } } }) !== null) continue;
			const tree = browser(name);
			if (typeof tree === 'string') {
				if (!tree.includes(`'${name}'`)) wrong.push(`${name}: ${tree}`);
				continue;
			}
			// Beside: every file of codegen's own is still there, and none declares a name twice.
			for (const path of plain.keys()) if (!path.includes('subject') && !tree.has(path)) wrong.push(`${name}: no ${path}`);
			for (const [path, text] of tree) wrong.push(...faults(path, text).map((fault) => `${name}: ${fault}`));
		}
		expect(wrong).toEqual([]);
	});
});
