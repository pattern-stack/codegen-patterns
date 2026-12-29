/**
 * PART-4: the generated bodies, answers and service inputs of owners that take parts, run over the scaffold's own
 * entities: a part with a user, a tenant, custom fields and columns that stay on the server; a kind with parts of its own;
 * a base with parts whose kinds are created.
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'yaml';
import type { z } from 'zod';

import { createPartsOf } from '../../derived/api/parts-in-create';
import { buildRelationGraph } from '../../emitters/relations/build-graph';
import { derivePublicRows } from '../../emitters/relations/emit-public';
import { publicRow, type PublicRowTable } from '../../../runtime/http/output';
import { evaluate } from './_evaluate';
import { REPO_ROOT, type DefinitionSet } from './_inputs';
import { publicRowsContext } from './_public-rows';
import { renderAllBackendFiles } from './_render';

const DIR = join(REPO_ROOT, 'test/scaffold/entities');
const entities = readdirSync(DIR)
	.sort()
	.map((file) => yaml.parse(readFileSync(join(DIR, file), 'utf8')))
	.filter((doc) => doc?.entity);
const NAMES = ['receipt', 'receipt_line', 'album_item', 'item_tag', 'photo_item', 'photo_note', 'annotation', 'clip_item'];
const ID = '00000000-0000-4000-8000-000000000001';

const render = (change: Record<string, object> = {}) =>
	renderAllBackendFiles({ entities: entities.map((d) => ({ ...d, ...change[d.entity.name] })), junctions: [] } as DefinitionSet, NAMES);

let files: ReturnType<typeof render>;
const path = (end: string): string => {
	const found = [...files.keys()].find((p) => p.endsWith(`/${end}`));
	if (found === undefined) throw new Error(`nothing rendered ends ${end}`);
	return found;
};
const exported = async (end: string, name: string): Promise<z.ZodObject> => (await evaluate(files, path(end)))[name] as z.ZodObject;
const refused = (schema: z.ZodType, body: object): string | undefined => schema.safeParse(body).error?.issues.find((i) => i.code === 'unrecognized_keys')?.message.split('.')[0];
const example = (schema: z.ZodType): Record<string, any> => (schema as z.ZodObject).meta()!.example as Record<string, any>;
const holds = (schema: z.ZodType): unknown[] => schema.safeParse(example(schema)).error?.issues ?? [];

beforeAll(() => {
	files = render();
});

describe("a part's body inside its owner's create", () => {
	it('refuses the person, the workspace, the owner and the columns a sync writes', async () => {
		const line = await exported('dto/create-receipt-line.dto.ts', 'CreateReceiptLineWithOwnerSchema');
		const body = { label: 'x', amount: 1 };
		expect(line.safeParse(body).success).toBe(true);
		for (const key of ['userId', 'tenantId', 'receiptId', 'provider', 'providerMetadata']) {
			expect([key, refused(line, { ...body, [key]: ID })]).toEqual([key, `Unknown '${key}'`]);
		}
		expect(holds(line)).toEqual([]);
	});

	it('takes 100 parts of a kind in one create, and no more', async () => {
		const receipt = await exported('dto/create-receipt.dto.ts', 'CreateReceiptSchema');
		const of = (count: number) => receipt.safeParse({ title: 't', lines: Array.from({ length: count }, () => ({ label: 'x', amount: 1 })) }).error?.issues.map((i) => [i.code, i.path.join('.')]);
		expect(of(100)).toBeUndefined();
		expect(of(101)).toEqual([['too_big', 'lines']]);
	});

	it("is in no update of the owner's: a list in one is refused by name", async () => {
		const update = await exported('dto/update-receipt.dto.ts', 'UpdateReceiptSchema');
		expect(refused(update, { lines: [] })).toBe("Unknown 'lines'");
		const base = await exported('dto/update-album-item.dto.ts', 'UpdateAlbumItemSchema');
		expect(refused(base, { tags: [] })).toBe("Unknown 'tags'");
	});

	it('takes custom fields, and the answer keeps them and drops the columns that stay on the server', async () => {
		const answer = await exported('dto/receipt-output.dto.ts', 'ReceiptCreatedSchema');
		const lines = (answer.shape.lines as unknown as z.ZodArray<z.ZodObject>).element;
		expect(Object.keys(lines.shape)).toContain('fields');
		for (const key of ['tenantId', 'provider', 'providerMetadata']) expect(Object.keys(lines.shape)).not.toContain(key);
		expect(Object.keys((await exported('dto/create-receipt-line.dto.ts', 'CreateReceiptLineWithOwnerSchema')).shape)).toContain('fields');
		expect(holds(answer)).toEqual([]);
	});
});

// An owner with two lists: what a template prints once for each is joined by an operator.
describe('nothing printed for an owner with parts is escaped as HTML', () => {
	const second = { entity: { name: 'receipt_note', plural: 'receipt_notes' }, tenant_scoped: true, behaviors: ['user_tracking'], fields: { text: { type: 'string', required: true } }, relationships: { receipt: { type: 'part_of', target: 'receipt', foreign_key: 'receipt_id', inverse: 'notes' } } };
	const set = () => ({ entities: [...entities, second], junctions: [] }) as DefinitionSet;

	it.each([
		['nest', {}],
		['pattern-stack and Hono', { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } }],
	] as const)('on %s: every file of the owners and parts', (_, overrides) => {
		const rendered = renderAllBackendFiles(set(), [...NAMES, 'receipt_note'], overrides);
		const create = [...rendered].find(([p]) => p.endsWith('/create-receipt.use-case.ts'))![1];
		expect(create).toContain('linesSent.length === 0 && notesSent.length === 0');
		expect(() => new Bun.Transpiler({ loader: 'ts', tsconfig: { compilerOptions: { experimentalDecorators: true } } }).transformSync(create)).not.toThrow();
		const escaped = [...rendered].flatMap(([p, text]) => text.split('\n').filter((l) => /&(amp|lt|gt|#39|#34);/.test(l)).map((l) => [p, l]));
		expect(escaped).toEqual([]);
	});
});

describe('a kind with parts of its own, and a base with parts', () => {
	it("the kind's body takes its parts and not its base's", async () => {
		const photo = await exported('dto/create-photo-item.dto.ts', 'CreatePhotoItemSchema');
		expect(Object.keys(photo.shape)).toContain('notes');
		expect(Object.keys(photo.shape)).not.toContain('tags');
		expect(refused(photo, { ...example(photo), tags: [] })).toBe("Unknown 'tags'");
		expect(holds(photo)).toEqual([]);
		expect(example(photo).notes).toHaveLength(1);
		const answer = await exported('dto/photo-item-output.dto.ts', 'PhotoItemCreatedSchema');
		expect(Object.keys(answer.shape)).toEqual(expect.arrayContaining(['notes', 'caption', 'frame']));
		expect(Object.keys(answer.shape)).not.toContain('tags');
		expect(holds(answer)).toEqual([]);
	});

	it("the base's body takes them, and a kind with none answers with no list", async () => {
		const item = await exported('dto/create-album-item.dto.ts', 'CreateAlbumItemSchema');
		expect(Object.keys(item.shape)).toContain('tags');
		expect(holds(item)).toEqual([]);
		const clip = await exported('dto/create-clip-item.dto.ts', 'CreateClipItemSchema');
		expect(Object.keys(clip.shape)).not.toContain('tags');
		expect(example(clip)).not.toHaveProperty('tags');
		expect(holds(clip)).toEqual([]);
		expect([...files.keys()].filter((p) => p.endsWith('/clip-item-output.dto.ts') && files.get(p)!.includes('CreatedSchema'))).toEqual([]);
	});
});

describe('on a pattern-stack Hono target', () => {
	const target = { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' };

	// Neither owner keeps a column of its own back, so only its parts put the answer through `public<Owner>`.
	it('the create command of an owner that keeps nothing back awaits inside a function that may', () => {
		const owners = ['work_order', 'photo_item'];
		const hono = renderAllBackendFiles({ entities, junctions: [] } as DefinitionSet, owners, { target });
		for (const stem of ['work-order', 'photo-item']) {
			const text = [...hono].find(([p]) => p.endsWith(`/${stem}.commands.ts`))![1];
			const [line] = text.split('\n').filter((l) => l.includes('useCases.create'));
			expect([stem, line]).toEqual([stem, expect.stringContaining('attempt(async () => public')]);
			expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(text)).not.toThrow();
		}
	});

	it('the bodies, examples and answers are the same files', () => {
		const hono = renderAllBackendFiles({ entities, junctions: [] } as DefinitionSet, NAMES, { target });
		const dtos = [...files.keys()].filter((p) => p.includes('/dto/create-') || p.endsWith('-output.dto.ts'));
		expect(dtos.length).toBeGreaterThan(10);
		for (const file of dtos) expect([file, hono.get(file)]).toEqual([file, files.get(file)!]);
	});
});

describe("the service's create of an owner with parts", () => {
	const inputs = (text: string) => text.split('\n').filter((l) => /CreateReceiptDto/.test(l) && !l.startsWith('import'));

	it('takes no list of parts, with the old input type or with custom fields', () => {
		for (const change of [{}, { receipt: { custom_fields: true } }]) {
			files = render(change);
			const lines = inputs(files.get(path('receipt.service.ts'))!);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) expect(line).toContain("globalThis.Omit<CreateReceiptDto, 'lines'>");
		}
		files = render();
	});
});

describe('the answer of a create with parts, through `public<Owner>`', () => {
	it("has every list a create takes in the owner's entry, leading to the part", () => {
		// `field_option` matches on a column a pattern adds, which this context doesn't compose.
		const ctx = publicRowsContext({ entities: entities.filter((d) => d.entity.name !== 'field_option'), junctions: [] } as DefinitionSet);
		const table: PublicRowTable = Object.fromEntries(
			derivePublicRows(ctx, buildRelationGraph(ctx)).map((e) => [e.name, { columns: Object.fromEntries(e.columns.map((c) => [c, true as const])), relations: Object.fromEntries(e.relations) }]),
		);
		const set = { definitions: entities, tenancyColumn: ctx.tenancyColumn };
		const taken = entities.filter((d) => !['field_option', 'field_definition'].includes(d.entity.name)).flatMap((d) => createPartsOf(d.entity.name, set).map((part) => [d.entity.name as string, part] as const));
		// A plain owner, a base, and a kind with parts of its own.
		expect(taken.map(([owner]) => owner)).toEqual(expect.arrayContaining(['receipt', 'album_item', 'photo_item']));
		for (const [owner, part] of taken) {
			const key = part.inverse.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
			expect([owner, key, table[owner]!.relations[key]]).toEqual([owner, key, part.part]);
		}
		// A line keeps its custom fields and loses what stays on the server. The receipt declares `tenant_id` itself, so it keeps it.
		const answer = publicRow(table, 'receipt', { id: ID, tenantId: ID, lines: [{ id: ID, tenantId: ID, provider: 'x', fields: { shop: 'y' } }] });
		expect(answer as unknown).toEqual({ id: ID, tenantId: ID, lines: [{ id: ID, fields: { shop: 'y' } }] });
	});
});
