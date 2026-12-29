/**
 * The browser's row types and date reading (SYNC-3 step 2), emitted from the frontend smoke's own YAML. What the types
 * mean to `tsc` and what the dates come to in a process is the smoke's (`usage/row-usage.ts`, `run/dates.ts`).
 */

import { describe, expect, it } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { camelCase } from '../../../config/file-naming.js';
import { junctionTable } from '../../../derived/tables/junction.js';
import { buildClientGraph, buildEntityHooksFile, emitFrontendSet, emitRows, loadFrontendEmitContext, type FrontendEmitContext } from '../../../emitters/frontend/index';

const FIXTURES = resolve(import.meta.dir, '../../../../test/smoke/fixtures-frontend');

function load(root = FIXTURES): FrontendEmitContext {
	const loaded = loadFrontendEmitContext(root, {}, { entitiesDir: join(root, 'entities') });
	if (loaded.skip !== undefined) throw new Error(loaded.skip);
	return loaded.ctx;
}

/** The tree of a copy of the fixtures with some of their YAML changed. */
function emitChanged(changes: Record<string, (yaml: string) => string>): Map<string, string> {
	const root = mkdtempSync(join(tmpdir(), 'codegen-rows-set-'));
	try {
		cpSync(FIXTURES, root, { recursive: true });
		for (const [path, change] of Object.entries(changes)) {
			const before = readFileSync(join(root, path), 'utf-8');
			const after = change(before);
			if (after === before) throw new Error(`${path} was not changed`);
			writeFileSync(join(root, path), after);
		}
		return emit(load(root));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** The same with lines added at the end of some of their YAML. */
const emitWith = (added: Record<string, string>): Map<string, string> =>
	emitChanged(Object.fromEntries(Object.entries(added).map(([path, lines]) => [path, (yaml: string) => `${yaml}\n${lines}\n`])));

function emit(ctx: FrontendEmitContext = load()): Map<string, string> {
	const out = mkdtempSync(join(tmpdir(), 'codegen-rows-'));
	try {
		return new Map(emitFrontendSet(ctx, out).map((path) => [relative(out, path), readFileSync(path, 'utf-8')]));
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}

const files = emit();
const file = (path: string): string => {
	const found = files.get(path);
	if (found === undefined) throw new Error(`${path} was not emitted`);
	return found;
};
/** One declaration of a row file. */
const type = (path: string, name: string): string => {
	const found = new RegExp(`export type ${name} = ([\\s\\S]*?);\\n(?=\\n|$)`).exec(file(path));
	if (!found) throw new Error(`${path} declares no ${name}`);
	return found[1]!;
};

describe('the row types', () => {
	it('imports nothing the app wrote but the auth function, and has no schema', () => {
		const imported = new Set([...files.values()].flatMap((text) => [...text.matchAll(/^import [^;]*? from '([^']+)';/gm)].map((m) => m[1]!)));
		expect([...imported].filter((from) => from.startsWith('@repo') || from.startsWith('@/'))).toEqual(['@/lib/collections/auth']);
		expect([...files.values()].join('\n')).not.toMatch(/Schema\b|schema:/);
	});

	it('is a `type`, never an `interface`, with a choice as its values, a day as its text and a moment as a `Date`', () => {
		expect([...files].filter(([path, text]) => path.startsWith('rows/') && text.includes('interface'))).toEqual([]);
		expect(type('rows/account.ts', 'Account')).toContain("status: 'active' | 'churned';");
		expect(type('rows/account.ts', 'Account')).toContain('renewsOn: string | null;');
		expect(type('rows/account.ts', 'Account')).toContain('checkedAt: Date | null;');
	});

	it('gives a list the references and no part, and one record both', () => {
		expect(type('rows/account.ts', 'AccountSummary')).toContain('parentAccount: AccountReference | null;');
		expect(type('rows/account.ts', 'AccountSummary')).not.toContain('notes');
		expect(type('rows/account.ts', 'AccountDetailed')).toContain('notes: AccountNoteAsPart[];');
	});

	it('promises over REST only the columns a list has', () => {
		expect(type('rows/contact.ts', 'ContactCached')).toBe("globalThis.Pick<Contact, 'id' | 'email' | 'createdAt'>");
		expect(file('entities/contact.ts')).toContain('createEntityHooks<ContactCached,');
		expect(file('entities/contact.ts')).toContain('ask `contactApi.get(id)`');
	});

	it("types a live entity's hooks by the feed's row, though its list route answers with less", () => {
		expect(file('entities/opportunity.ts')).toContain('createEntityHooks<Opportunity,');
		expect(file('entities/opportunity.ts')).toContain('api: opportunityApi as unknown as EntityApi<Opportunity,');
		// Its lookups are filled over REST as well, so they promise what both have.
		expect(file('store/lookups.ts')).toContain('opportunities: globalThis.Map<string, OpportunityCached>;');
	});

	it('says a hook hands out less than `get` answers only where that is so, live and over REST', () => {
		const ctx = load();
		const hooks = (name: string, sync: 'api' | 'electric'): string => buildEntityHooksFile({ ...ctx.entities.find((e) => e.name === name)!, sync }, ctx);
		const said = 'less than what `get` answers';
		// An account's `get` has its parent and its notes; a tag has neither a related row nor a narrow list.
		expect(hooks('account', 'electric')).toContain(said);
		expect(hooks('account', 'api')).toContain(said);
		expect(hooks('tag', 'electric')).not.toContain(said);
		expect(hooks('tag', 'api')).not.toContain(said);
		// A child's feed has none of its base's columns; over REST its rows are the flat row `get` answers with.
		expect(hooks('email', 'electric')).toContain(said);
		expect(hooks('email', 'api')).not.toContain(said);
		// A notice has no `get` to ask.
		expect(hooks('notice', 'electric')).not.toContain(said);
	});

	it('names a feed, a write and a route in a comment only where the entity has one', () => {
		const comment = (path: string, name: string, from = files): string => {
			const found = new RegExp(`/\\*\\* ((?:(?!\\*/)[\\s\\S])*) \\*/\\nexport type ${name} =`).exec(from.get(path)!);
			if (!found) throw new Error(`${path} has no comment on ${name}`);
			return found[1]!;
		};
		expect(comment('rows/account.ts', 'Account')).toBe('A row of this table: what its live feed carries, and what a write answers.');
		expect(comment('rows/contact.ts', 'Contact')).toBe('A row of this table: what a write answers.');
		expect(comment('rows/audit-entry.ts', 'AuditEntry')).toBe('A row of this table: what its live feed carries.');
		expect(comment('rows/audit-entry.ts', 'AuditEntryCached')).not.toContain('write');
		// A child's write answers with its flat row.
		expect(comment('rows/email.ts', 'Email')).toBe('A row of this table: what its live feed carries.');
		for (const name of ['Notice', 'NoticeSummary', 'NoticeDetailed', 'NoticeCached']) {
			expect(comment('rows/notice.ts', name)).not.toMatch(/write|list|`get`|REST/);
		}
		const closed = emitWith({ 'entities/communication.yaml': 'api: false' });
		expect(comment('rows/communication.ts', 'Communication', closed)).toBe('A row of this table.');
		for (const name of ['CommunicationSummary', 'CommunicationDetailed', 'CommunicationCached']) {
			expect(comment('rows/communication.ts', name, closed)).not.toMatch(/feed|write|list|`get`|REST/);
		}
	});

	it('keeps the flat row of a family child composed', () => {
		expect(type('rows/email.ts', 'EmailSummary')).toBe("globalThis.Omit<Communication, 'kind'> & Email");
	});

	it('types a link by its whole table', () => {
		expect(type('rows/opportunity-tag.ts', 'OpportunityTag')).toContain('opportunityId: string;');
	});

	it('never names an encrypted column', () => {
		const ctx = load();
		const account = ctx.definitions!.get('account')!;
		ctx.definitions!.set('account', { ...account, fields: { ...account.fields, key_encrypted: { type: 'string' } } } as typeof account);
		const written: string[] = [];
		emitRows({ ...ctx }, '/', null, (_path, text) => void written.push(text));
		expect(written.join('\n')).toContain('export type Account = {');
		expect(written.join('\n')).not.toMatch(/encrypted/i);
	});

	it("never names an encrypted column of a link", () => {
		const ctx = load();
		const junctions = ctx.junctions!.map((j) => ({ ...j, fields: { ...j.fields, token_encrypted: { type: 'string' } } })) as typeof ctx.junctions;
		const changed = { ...ctx, junctions };
		const written = new Map<string, string>();
		emitRows(changed, '/', buildClientGraph(changed), (path, text) => void written.set(path, text));
		const link = written.get('/rows/opportunity-tag.ts');
		expect(link).toContain('export type OpportunityTag = {');
		expect(link).not.toMatch(/encrypted/i);
	});
});

describe('the dates', () => {
	it('hands each REST call the paths of the shape it reads, nested ones too', () => {
		const api = file('api/account.ts');
		expect(api).toContain("['items', '*', 'parentAccount', 'checkedAt'],");
		// A day is its text: no path names one, so nothing turns it into a `Date`.
		expect(api).not.toMatch(/'(renewsOn|notedOn)'\]/);
		expect(api).toContain('`/accounts/${id}`, undefined, DETAIL_DATES');
	});

	it("reads from a feed the kinds its table has, and no other", () => {
		expect(file('collections/account.ts')).toContain('timestamptz: zonedDate,\n\t\t\ttimestamp: zonelessDate,\n\t\t}');
		expect(file('collections/account.ts')).not.toContain('date:');
		// A child's table has none of its base's columns, and this one no date of its own.
		expect(file('collections/email.ts')).not.toContain('parser');
	});

	it('names no parser for a table with a day and no moment, and no path to its day', () => {
		expect(type('rows/account-note.ts', 'AccountNote')).toContain('notedOn: string | null;');
		expect(file('collections/account-note.ts')).not.toContain('parser');
		// Its answers nest the account's reference, whose moment is read; its own day is in no path.
		expect(file('api/account-note.ts')).toContain("['items', '*', 'account', 'checkedAt'],");
		expect(file('api/account-note.ts')).not.toContain("'notedOn'],");
		expect(file('sync/live.ts')).not.toContain('dayDate');
	});

	it('prints neither a date path nor a parser for an entity with no date', () => {
		expect(type('rows/communication-note.ts', 'CommunicationNote')).not.toContain('Date');
		expect(file('api/communication-note.ts')).not.toContain('DatePaths');
		expect(file('collections/communication-note.ts')).not.toContain('parser');
	});

	it("reads over REST a family child's flat dates, its base's and its own", () => {
		expect(file('api/meeting.ts')).toContain("['items', '*', 'createdAt'],");
		expect(file('api/meeting.ts')).toContain("['items', '*', 'startsAt'],");
	});

	it('gives the base of a kind its row and its dates to a child though it has no API', () => {
		const out = emitWith({ 'entities/communication.yaml': 'api: false' });
		expect(out.has('api/communication.ts')).toBe(false);
		expect(out.has('collections/communication.ts')).toBe(false);
		expect(out.get('rows/communication.ts')).toContain('occurredAt: Date;');
		expect(out.get('rows/index.ts')).toContain("export type * from './communication';");
		expect(out.get('rows/meeting.ts')).toContain("import type { Communication } from './communication';");
		expect(out.get('api/meeting.ts')).toContain("['items', '*', 'occurredAt'],");
	});

	it("reads a link's dates from its feed", () => {
		// Its `fields:` are the last thing in the file.
		const out = emitWith({ 'junctions/opportunity_tag.yaml': '  due_on:\n    type: date\n  seen_at:\n    type: datetime\n    timezone: false' });
		expect(out.get('rows/opportunity-tag.ts')).toContain('dueOn: string');
		expect(out.get('collections/opportunity-tag.ts')).toContain('timestamptz: zonedDate,\n\t\t\ttimestamp: zonelessDate,\n\t\t}');
		expect(out.get('collections/opportunity-tag.ts')).not.toContain('date:');
	});
});

describe("a link's key in the browser", () => {
	/** The row properties `getKey` puts together. */
	const printed = (collection: string): string[] => {
		const key = /getKey: \(item\) => `([^`]*)`/.exec(collection)?.[1] ?? '';
		return [...key.matchAll(/\$\{item\.(\w+)\}/g)].map((m) => m[1]!);
	};
	const tableKey = (): string[] => junctionTable(load().junctions!.find((j) => j.between[1] === 'tag')!).primaryKey.map(camelCase);

	it('names every column of the table key, the role with `choices:` among them', () => {
		expect(tableKey()).toEqual(['opportunityId', 'tagId', 'role']);
		expect(printed(file('collections/opportunity-tag.ts'))).toEqual(tableKey());
	});

	it('is the two ends where the role is no part of it', () => {
		const out = emitChanged({ 'junctions/opportunity_tag.yaml': (yaml) => yaml.replace(/fields:\n[\s\S]*$/, '') });
		expect(printed(out.get('collections/opportunity-tag.ts')!)).toEqual(['opportunityId', 'tagId']);
	});
});

describe('the column mapper of a live collection', () => {
	const mapper = (path: string): string => /columnMapper: createColumnMapper\(\{\n([\s\S]*?)\n\t+\}\),/.exec(file(path))?.[1] ?? '';

	it("lists the columns whose name is not the row's, with our spelling of a digit after an underscore", () => {
		const names = mapper('collections/account.ts');
		expect(names).toContain("parent_account_id: 'parentAccountId',");
		expect(names).toContain("address_line_2: 'addressLine_2',");
		expect(names).not.toMatch(/^\s*(id|name|status):/m);
		expect(file('collections/account.ts')).toContain("import { createColumnMapper } from '@electric-sql/client';");
	});

	it('is printed for a link too', () => {
		expect(mapper('collections/opportunity-tag.ts')).toContain("opportunity_id: 'opportunityId',");
	});

	it('is not there, nor its import, where every name is the same', () => {
		// Without its timestamps every column of `tag` is one word.
		const tag = emitChanged({ 'entities/tag.yaml': (yaml) => yaml.replace('behaviors:\n  - timestamps', '') }).get('collections/tag.ts');
		expect(tag).toContain('liveCollection<Tag>');
		expect(tag).not.toMatch(/ColumnMapper|columnMapper/);
	});

	// A link's is the one an emit can be handed: an entity with one is closed to every way in, or generation stops.
	it('never names an encrypted column', () => {
		const link = emitChanged({
			'junctions/opportunity_tag.yaml': (yaml) => yaml.replace('fields:\n', 'fields:\n  api_token_encrypted:\n    type: string\n    nullable: true\n'),
		}).get('collections/opportunity-tag.ts');
		expect(link).toContain("opportunity_id: 'opportunityId',");
		expect(link).not.toMatch(/api_token|apiToken/);
	});
});

describe('custom fields in the row types (FIELDS-2)', () => {
	const custom = (): Map<string, string> => {
		const root = mkdtempSync(join(tmpdir(), 'codegen-rows-custom-'));
		try {
			cpSync(FIXTURES, root, { recursive: true });
			cpSync(join(FIXTURES, 'custom-fields'), join(root, 'entities'), { recursive: true });
			return emit(load(root));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};
	const out = custom();
	const has = (path: string, name: string): boolean => {
		const found = new RegExp(`export type ${name} = \\{([\\s\\S]*?)\\};\\n`).exec(out.get(path)!);
		if (!found) throw new Error(`${path} declares no object ${name}`);
		return found[1]!.includes('\tfields: RuntimeCustomFields;');
	};

	it('are in every row and shape but a reference', () => {
		for (const name of ['Purchase', 'PurchaseSummary', 'PurchaseDetailed']) expect(has('rows/purchase.ts', name)).toBe(true);
		expect(has('rows/purchase.ts', 'PurchaseReference')).toBe(false);
		expect(has('rows/purchase-line.ts', 'PurchaseLineAsPart')).toBe(true);
		expect(out.get('rows/purchase.ts')).toContain("import type { CustomFields as RuntimeCustomFields } from '../api/client';");
	});

	it('are picked for the kept row only where a list row has them', () => {
		expect(has('rows/quote.ts', 'QuoteSummary')).toBe(false);
		expect(out.get('rows/quote.ts')).toContain("export type QuoteCached = globalThis.Pick<Quote, 'id' | 'title' | 'createdAt'>;");
		expect(out.get('rows/supplier.ts')).toContain('export type SupplierCached = Supplier;');
	});

	it('are no column: a feed maps and parses none', () => {
		expect(out.get('collections/purchase.ts')).not.toMatch(/fields/);
	});

	it('are wrapped around no type a second time', () => {
		expect([...out.values()].join('\n')).not.toContain('WithCustomFields');
	});
});
