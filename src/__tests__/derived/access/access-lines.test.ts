/**
 * ACCESS-2c-2, gate 1: every public method of a generated service starts with exactly what `requirementsFor` says it asks
 * for, before any other statement, and a method that returns a promise is `async`, so a refusal is a rejection.
 *
 * Read from the rendered text by TypeScript's own parser: every service of the render matrix and of the access fixture (a
 * part, a part with an action of its own, a base that doesn't pass its grants on), both wirings, and the junction's and
 * relationship's templates. The sentences expected are written here, not taken from the helper that prints them.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ejs from 'ejs';
import ts from 'typescript';
import yaml from 'yaml';

import junctionPrompt from '../../../../templates/junction/new/prompt.js';
import { asActor, TouchedError, untouched } from '../../../../runtime/access/testing';
import { ForbiddenError } from '../../../../runtime/errors';
import { requirementsFor, type Requirement } from '../../../derived/access';
import { _resetRegistryForTests, loadAppPatterns } from '../../../patterns/registry';
import type { EntityApiSurface } from '../../../derived/api/types';
import { baselineSet, REPO_ROOT, type DefinitionSet } from '../_inputs';
import { RENDER_MATRIX } from '../_render-matrix';
import { backendLocalsFor, renderAllBackendFiles, renderEntities } from '../_render';

interface Method {
	name: string;
	async: boolean;
	promise: boolean;
	/** Its first statements, one line each. */
	statements: string[];
}

/** What a service has that anybody may use beside its methods. A field or a getter would answer without a line to hold, so there is none. */
const PUBLIC_FIELDS = new Set<string>();

/** The class's public methods, and its `requireRead`, by the parser. Any other public member is refused. */
function classOf(text: string): { methods: Method[]; requireRead: string[] } {
	const file = ts.createSourceFile('service.ts', text, ts.ScriptTarget.Latest, true);
	const cls = file.statements.find(ts.isClassDeclaration);
	if (!cls) throw new Error('no class in the rendered service');
	const has = (m: ts.MethodDeclaration, kind: ts.SyntaxKind) => ts.getModifiers(m)?.some((x) => x.kind === kind) === true;
	const statements = (m: ts.MethodDeclaration) => m.body!.statements.map((s) => s.getText(file).replace(/\s+/g, ' '));
	const all = cls.members.filter(ts.isMethodDeclaration);
	const hidden = (m: ts.ClassElement | ts.ParameterDeclaration) =>
		ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword) === true;
	const others = [
		...cls.members.filter((m) => !ts.isMethodDeclaration(m) && !ts.isConstructorDeclaration(m) && !hidden(m)),
		// A constructor's `public readonly x` or bare `readonly x` is a member too.
		...cls.members.filter(ts.isConstructorDeclaration).flatMap((c) => c.parameters.filter((p) => (ts.getModifiers(p)?.length ?? 0) > 0 && !hidden(p))),
	].map((m) => m.name?.getText(file) ?? m.getText(file).slice(0, 40));
	const open = others.filter((name) => !PUBLIC_FIELDS.has(name));
	if (open.length > 0) throw new Error(`a generated service has a public member that is no method, so nothing holds what it asks for: ${open.join(', ')}`);
	return {
		methods: all
			.filter((m) => !has(m, ts.SyntaxKind.PrivateKeyword) && !has(m, ts.SyntaxKind.ProtectedKeyword))
			.map((m) => ({
				name: m.name.getText(file),
				async: has(m, ts.SyntaxKind.AsyncKeyword),
				promise: m.type?.getText(file).startsWith('Promise<') === true,
				statements: statements(m),
			})),
		requireRead: all.filter((m) => m.name.getText(file) === 'requireRead').flatMap(statements),
	};
}

const asks = ([first, ...rest]: readonly string[]) =>
	rest.length === 0 ? `this.access.require('${first}');` : `this.access.requireAny([${[first, ...rest].map((p) => `'${p}'`).join(', ')}]);`;
/** What another entity's service asks (custom fields) is that one's line, not this one's. */
const ownOf = (requires: readonly Requirement[]) => requires.filter((r) => r.onRowKind === undefined && r.askedBy === undefined).map((r) => asks([r.permission]));

const accessFixture = (): DefinitionSet => {
	const dir = path.join(REPO_ROOT, 'test/fixtures/access/entities');
	return {
		entities: fs.readdirSync(dir).map((f) => yaml.parse(fs.readFileSync(path.join(dir, f), 'utf8'))),
		junctions: [],
	} as unknown as DefinitionSet;
};
/** Two families whose kinds a grant on the base doesn't reach (`kinds-asked.test.ts`), one with a base that is a part and a version whose copy asks more. */
const KIND = { kind: { type: 'enum', choices: ['memo', 'upload'], required: true }, name: { type: 'string', required: true } };
const parted = (owner: string, inverse: string) => ({ [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse } });
const FAMILIES = {
	'a kind in another context, and one that is a part': [
		{ entity: { name: 'document', plural: 'documents', context: 'work' }, discriminator: 'kind', fields: { ...KIND, kind: { ...KIND.kind, choices: ['memo', 'photo', 'upload'] } } },
		{ entity: { name: 'memo', plural: 'memos', context: 'hr' }, inherits: 'document', fields: { body: { type: 'string' } } },
		{ entity: { name: 'photo', plural: 'photos', context: 'work' }, inherits: 'document', fields: { width: { type: 'integer' } }, relationships: parted('album', 'photos') },
		{ entity: { name: 'album', plural: 'albums', context: 'work' }, fields: { name: { type: 'string' } } },
	],
	'kinds told apart on a base that is a part': [
		{ entity: { name: 'folder', plural: 'folders' }, fields: { name: { type: 'string' } } },
		{ entity: { name: 'document', plural: 'documents' }, discriminator: 'kind', access: { grant_children_automatically: false }, fields: KIND, relationships: parted('folder', 'documents') },
		{ entity: { name: 'memo', plural: 'memos' }, inherits: 'document', fields: { body: { type: 'string' } } },
	],
};
const SETS: { id: string; set: DefinitionSet }[] = [
	...RENDER_MATRIX.map((set) => ({ id: set.id, set })),
	{ id: 'the baseline', set: baselineSet() },
	{ id: 'the access fixture', set: accessFixture() },
	...Object.entries(FAMILIES).map(([id, entities]) => ({ id, set: { entities, junctions: [] } as unknown as DefinitionSet })),
];
const WIRINGS = {
	nest: {},
	'pattern-stack': { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } },
} as const;

/** What a method with a kind's check says after its own permission: the call, with the kinds' permissions in it. */
const kindCheck: Record<string, (asks: string) => RegExp> = {
	update: (a) => new RegExp(`^await this\\.requireForKindOf\\(id, ${a}, tx\\);$`),
	delete: (a) => new RegExp(`^await this\\.requireForKindOf\\(id, ${a}, tx\\);$`),
	list_kind: (a) => new RegExp(`^this\\.requireForKinds\\(\\[kind\\], ${a}\\);$`),
	count_kind: (a) => new RegExp(`^this\\.requireForKinds\\(\\[kind\\], ${a}\\);$`),
	all_kinds: (a) => new RegExp(`^this\\.requireForKinds\\(query\\?\\.kinds \\?\\? \\[.+\\], ${a}\\);$`),
};

/** The object a kinds' check is given, as a pattern: each kind with every permission a row of it needs. */
const kindsIn = (onKinds: readonly Requirement[]) =>
	[...Map.groupBy(onKinds, (r) => r.onRowKind!.value)].map(([value, all]) => `${value}: \\[${all.map((r) => `'${r.permission}'`).join(', ')}\\]`).join(', ');

describe('what each generated method starts with', () => {
	for (const [wiring, overrides] of Object.entries(WIRINGS)) {
		for (const { id, set } of SETS) {
			it(`${id}, ${wiring}`, () => {
				const requirements = requirementsFor(set.entities);
				let checked = 0;
				for (const { entity } of set.entities) {
					const text = [...renderEntities(set, [entity.name], overrides)].find(([file]) => file.endsWith('.service.ts'))![1];
					const surface = backendLocalsFor(set, entity.name, overrides).apiSurface as EntityApiSurface;
					const { methods, requireRead } = classOf(text);
					expect(requireRead).toEqual(requirements.of(entity.name, 'read').map((p) => asks([p])));
					expect(methods.map((m) => m.name).sort()).toEqual(surface.service.methods.filter((m) => m.emitted).map((m) => m.name).sort());
					for (const m of methods) {
						const at = `${entity.name}.${m.name}`;
						const derived = surface.service.methods.find((d) => d.name === m.name)!;
						const requires = requirements.ofMethod(entity.name, derived)!;
						const own = ownOf(requires);
						const onKinds = requires.filter((r) => r.onRowKind !== undefined);
						expect({ at, asks: m.statements.slice(0, own.length) }).toEqual({ at, asks: own });
						// Nothing it asks for is asked again, or later: one after a read would let the read happen.
						expect({ at, later: m.statements.slice(own.length).filter((s) => s.startsWith('this.access.')) }).toEqual({ at, later: [] });
						if (onKinds.length > 0) {
							const object = `\\{ ${kindsIn(onKinds)} \\}`;
							const next = m.statements.slice(own.length);
							// A row read by its id says which kind it is, so it is read first and given back last.
							if (derived.kind === 'kind_by_id') expect({ at, then: next[1] }).toEqual({ at, then: expect.stringMatching(new RegExp(`this\\.requireForKinds\\(\\[row\\.\\w+\\], ${object}\\);$`)) });
							else expect({ at, then: next[0] }).toEqual({ at, then: expect.stringMatching(kindCheck[derived.kind]!(object)) });
						}
						expect({ at, async: m.async }).toEqual({ at, async: m.promise });
						checked++;
					}
				}
				expect(checked).toBeGreaterThan(0);
			});
		}
	}

	it('the kinds are checked somewhere: the access fixture has a base that asks for them', () => {
		const text = [...renderEntities(accessFixture(), ['asset'])].find(([file]) => file.endsWith('.service.ts'))![1];
		expect(classOf(text).methods.find((m) => m.name === 'delete')!.statements).toEqual([
			"this.access.require('asset.delete');",
			"await this.requireForKindOf(id, { image: ['image.delete'] }, tx);",
			'return this.deleteRow(id, tx);',
		]);
	});
});

// The compiler's half is `kinds-check.ts` in the access smoke: each of these is an error there, by every read.
describe('what a read of an entity does not take as an include, because it asks for a read of its own', () => {
	const log = (name: string, owner: string, extra: object = {}) => ({
		entity: { name, plural: `${name}s` },
		insert_only: true,
		permissions: ['read'],
		relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse: `${name}s` } },
		fields: { note: { type: 'string' } },
		...extra,
	});
	const task = (paths: string[] = []) => ({
		entity: { name: 'task', plural: 'tasks' },
		fields: { name: { type: 'string' } },
		...(paths.length > 0 ? { api: { includes: { find_by_id: { max_depth: 2, paths } } } } : {}),
	});
	const texts = (entities: object[], name: string) => {
		const files = [...renderAllBackendFiles({ entities, junctions: [] } as unknown as DefinitionSet, [name])];
		return files.filter(([file]) => /\.(service|shapes|use-case)\.ts$/.test(file) || file.includes('/use-cases/')).map(([, text]) => text);
	};
	/** Each include type a read of `name` declares, with what it leaves out. */
	const declared = (entities: object[], name: string) =>
		texts(entities, name).flatMap((text) => [...text.matchAll(/(?:extends|with\?:) \w+Include\b((?: & \{[^}]*\})*)(?= =|;)/g)].map((m) => m[1]!.trim()));

	it('a log and a version that keep one, by every read; the live version with it', () => {
		const version = { entity: { name: 'edition', plural: 'editions' }, permissions: ['read'], fields: { blurb: { type: 'string' } }, relationships: { task: { type: 'version_of', target: 'task', foreign_key: 'task_id', inverse: 'editions' } } };
		const found = declared([task(), log('task_change', 'task'), version], 'task');
		expect(found.length).toBeGreaterThanOrEqual(4);
		expect(new Set(found)).toEqual(new Set(['& { editions?: never; liveVersion?: never; taskChanges?: never }']));
	});

	it('none for a part that has its owner’s read, nor for one the owner’s `api.includes` lists', () => {
		const plain = log('task_change', 'task', { permissions: [] });
		expect(new Set(declared([task(), plain], 'task'))).toEqual(new Set(['']));
		expect(new Set(declared([task(['task_changes']), log('task_change', 'task')], 'task'))).toEqual(new Set(['']));
		// One is listed, the other is not.
		expect(new Set(declared([task(['task_changes']), log('task_change', 'task'), log('task_view', 'task')], 'task'))).toEqual(new Set(['& { taskViews?: never }']));
	});

	it('a kind too, beside its base', () => {
		const family = [
			{ entity: { name: 'document', plural: 'documents' }, discriminator: 'kind', fields: KIND },
			{ entity: { name: 'memo', plural: 'memos' }, inherits: 'document', fields: { body: { type: 'string' } } },
			log('memo_change', 'memo'),
		];
		const found = declared(family, 'memo');
		expect(found.every((type) => type.endsWith('& { memoChanges?: never }'))).toBe(true);
		// `get`, `page`, `findWithBase` and `findManyWithBase`, and the two use cases, refuse the base's key as well.
		expect(found.filter((type) => type.startsWith('& { document?: never }')).length).toBeGreaterThanOrEqual(6);
	});
});

describe("a write body an app's service base makes public (K1)", () => {
	const dir = fs.mkdtempSync(path.join(import.meta.dir, '.widened-'));
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('the service over such a base holds itself to it, and no other does', async () => {
		fs.writeFileSync(path.join(dir, 'crm.pattern.mjs'), `export const CrmPattern = ${JSON.stringify({ name: 'Crm', kind: 'domain', extends: ['Base'], repositoryClass: 'CrmRepository', repositoryImport: '@/crm-repository', serviceClass: 'CrmService', serviceImport: '@/crm-service' })};\n`);
		const { errors } = await loadAppPatterns([path.join(dir, '*.pattern.mjs')], dir);
		expect(errors).toEqual([]);
		try {
			const set = { entities: ['Crm', 'Base'].map((pattern) => ({ entity: { name: pattern.toLowerCase(), plural: `${pattern.toLowerCase()}s`, pattern }, fields: { name: { type: 'string' } } })), junctions: [] } as unknown as DefinitionSet;
			const lines = (name: string) => [...renderEntities(set, [name])].find(([file]) => file.endsWith('.service.ts'))![1];
			expect(lines('crm').trimEnd()).toEndWith('true satisfies KeepsProtected<CrmService>;');
			expect(lines('crm')).toContain("import type { KeepsProtected } from '@shared/base-classes/base-service';");
			expect(lines('base')).not.toContain('KeepsProtected');
		} finally {
			_resetRegistryForTests();
		}
	});

	it('and the compiler names the member, and what to do', () => {
		const body = (word: string) => `${word}override async createRow(input: any, tx?: unknown): Promise<any> { return super.createRow(input, tx); }`;
		const file = path.join(dir, 'widened.ts');
		fs.writeFileSync(
			file,
			`import { BaseService, type IBaseRepository, type KeepsProtected } from '../../../../../runtime/base-classes/base-service';
interface Row { id: string }
abstract class Kept extends BaseService<IBaseRepository<Row>, Row> { ${body('protected ')} }
abstract class Widened extends BaseService<IBaseRepository<Row>, Row> { ${body('')} }
true satisfies KeepsProtected<Kept>;
true satisfies KeepsProtected<Widened>;
`,
		);
		const program = ts.createProgram([file], { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler });
		const said = ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((d) => `${program.getSourceFile(file)!.getLineAndCharacterOfPosition(d.start!).line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
		expect(said).toEqual([expect.stringMatching(/^6: .*"keep 'createRow' protected on the service's base class: public, anybody writes through it and nothing asks"/)]);
	}, 60_000);
});

describe("a link's service asks for either end's permission", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
	});
	const part = (name: string) =>
		`entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  text:\n    type: string\nrelationships:\n  invoice:\n    type: part_of\n    target: invoice\n    foreign_key: invoice_id\n    inverse: ${name}s\n`;
	const plain = (name: string) => `entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  text:\n    type: string\n`;
	const ENTITIES = { account: plain('account'), contact: plain('contact'), invoice: plain('invoice'), line: part('line'), note: part('note') };

	async function service(definition: string, wiring = ''): Promise<string> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-lines-'));
		dirs.push(dir);
		fs.mkdirSync(path.join(dir, 'entities'));
		for (const [name, body] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(dir, 'entities', `${name}.yaml`), body);
		fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), wiring);
		const file = path.join(dir, 'junction.yaml');
		fs.writeFileSync(file, definition);
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			const locals = (await junctionPrompt.prompt({ args: { yaml: file } } as never)) as Record<string, unknown>;
			const source = fs.readFileSync(path.join(REPO_ROOT, 'templates/junction/new/service.ejs.t'), 'utf8');
			return ejs.render(source.replace(/^---\n[\s\S]*?\n---\n/, ''), locals, { rmWhitespace: false });
		} finally {
			process.chdir(cwd);
		}
	}
	const junction = (between: string) => `pattern: Junction\nbetween: [${between}]\n`;

	for (const [wiring, config] of [['nest', ''], ['pattern-stack', 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\n']] as const) {
		it(`a junction's, ${wiring}: its lists either end's read, its writes either end's update`, async () => {
			const { methods, requireRead } = classOf(await service(junction('account, contact'), config));
			expect(requireRead).toEqual([asks(['account.read', 'contact.read'])]);
			const write = asks(['account.update', 'contact.update']);
			expect(Object.fromEntries(methods.map((m) => [m.name, m.statements[0]]))).toEqual({
				findByAccountId: 'this.requireRead();',
				findByContactId: 'this.requireRead();',
				listAssoc: 'this.requireRead();',
				attach: write,
				detach: write,
				setPrimary: write,
			});
			expect(methods.every((m) => m.async)).toBe(true);
		});
	}

	it('called directly, each method refuses somebody who may do neither, and lets whoever may do one past (ran)', async () => {
		const VENDORED = 'runtime: vendored\n';
		// Inside the repo, so its imports resolve; the repository and the entities are only types to it.
		const dir = fs.mkdtempSync(path.join(import.meta.dir, '.link-services-'));
		dirs.push(dir);
		const build = async (file: string, text: string, stubs: Record<string, string>) => {
			fs.mkdirSync(path.join(dir, file));
			const local = text.replace(/from '((?:\.\.?\/)[^']+\/)?([^'/]+)\.(repository|entity)'/g, "from './$2.$3'");
			fs.writeFileSync(path.join(dir, file, 'service.ts'), local);
			for (const [name, body] of Object.entries(stubs)) fs.writeFileSync(path.join(dir, file, `${name}.ts`), body);
			const module = (await import(path.join(dir, file, 'service.ts'))) as Record<string, new (...parts: unknown[]) => Record<string, (...args: unknown[]) => Promise<unknown>>>;
			return Object.values(module).find((v) => typeof v === 'function')!;
		};
		const Link = await build('junction', await service(junction('account, contact'), VENDORED), {
			'account-contact.repository': 'export class AccountContactRepository {}',
			'account.repository': 'export class AccountRepository {}',
			'contact.repository': 'export class ContactRepository {}',
		});
		const READS = ['findById', 'findByIds', 'list', 'count', 'exists', 'findByAccountId'];
		const outcomes = async (built: Record<string, (...args: unknown[]) => Promise<unknown>>, method: string, holds: string[]) =>
			asActor({ holds, roles: ['member'] }, () => built[method]!('left', 'right', {}).then(() => 'answered', (err: Error) => err));
		for (const [Service, methods, action] of [
			[Link, [...READS, 'findByContactId', 'listAssoc'], 'read'],
			[Link, ['attach', 'detach', 'setPrimary'], 'update'],
		] as const) {
			const built = new Service(untouched('links'), untouched('left'), untouched('right'));
			for (const method of methods) {
				const other = action === 'read' ? 'update' : 'read';
				const refused = await outcomes(built, method, [`account.${other}`, `contact.${other}`]);
				expect({ method, refused: refused instanceof ForbiddenError && refused.details }).toEqual({ method, refused: { permissions: [`account.${action}`, `contact.${action}`] } });
				for (const end of ['account', 'contact']) expect(await outcomes(built, method, [`${end}.${action}`])).toBeInstanceOf(TouchedError);
			}
		}
	});

	it('two parts of one owner are one permission, and a part is its owner’s', async () => {
		expect(classOf(await service(junction('line, note'))).requireRead).toEqual([asks(['invoice.read'])]);
		const mixed = classOf(await service(junction('account, note')));
		expect(mixed.methods.find((m) => m.name === 'attach')!.statements[0]).toBe(asks(['account.update', 'invoice.update']));
	});
});
