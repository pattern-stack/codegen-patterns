/**
 * Who sees a row by writing it (ACCESS-2c-2): a write answers with the whole row, so a role that may change invoices and not
 * read them reads one all the same. Every role like that is named, by the operations that answer with a row, and no other.
 */
import { describe, expect, it } from 'bun:test';

import { formatAccessTable, renderAccessMarkdown } from '../../../emitters/access';
import { accessOf, entity, junction, partOf, type Doc } from './_access';

/** Each role with its grants, as `[entity, ...actions]`. */
const roles = (grants: Record<string, [string, ...string[]][]>) => ({
	access: {
		roles: Object.fromEntries(
			Object.entries(grants).map(([name, lines]) => [name, { about: 'Works here.', grants: lines.map(([of, ...actions]) => ({ entity: of, actions })) }]),
		),
	},
});
const seen = (access: ReturnType<typeof accessOf>) => access.shownByWriting.map((w) => [w.entity, w.role, w.by, w.lacks]);

describe('who sees a row by writing it', () => {
	it('a role with update alone, and not one that may read as well; a delete answers with nothing', () => {
		const access = accessOf(
			[entity('invoice')],
			roles({ clerk: [['invoice', 'update']], sales: [['invoice', 'create']], owner: [['invoice', 'read', 'create', 'update', 'delete']], cleaner: [['invoice', 'delete']] }),
		);
		expect(seen(access)).toEqual([
			['invoice', 'clerk', ['update'], ['invoice.read']],
			['invoice', 'sales', ['create'], ['invoice.read']],
		]);
	});

	it("the app's own role, as any other", () => {
		expect(seen(accessOf([entity('invoice')], roles({ system: [['invoice', 'create', 'update']] })))).toEqual([['invoice', 'system', ['create', 'update'], ['invoice.read']]]);
	});

	it("a part by its owner's permissions, and a log that keeps a read of its own by that", () => {
		const set = [entity('task'), partOf('note', 'task', 'notes'), partOf('change', 'task', 'changes', { insert_only: true, permissions: ['read'] })];
		expect(seen(accessOf(set, roles({ clerk: [['task', 'update']] })))).toEqual([
			['change', 'clerk', ['create'], ['change.read']],
			['note', 'clerk', ['create', 'update'], ['task.read']],
			['task', 'clerk', ['update'], ['task.read']],
		]);
		expect(seen(accessOf(set, roles({ clerk: [['task', 'read', 'update']] })))).toEqual([['change', 'clerk', ['create'], ['change.read']]]);
	});

	// PART-4: the owner's create answers with the parts it saved, and asks what creating the owner asks.
	it('the parts saved in the create of their owner, by the role that may create it', () => {
		expect(seen(accessOf([entity('task'), partOf('note', 'task', 'notes')], roles({ clerk: [['task', 'create']] })))).toEqual([
			['note', 'clerk', ['createWithOwner'], ['task.read']],
			['task', 'clerk', ['create'], ['task.read']],
		]);
	});

	it("a version's operations, but for the draft that asks for `create` as well", () => {
		const edition = entity('edition', { permissions: ['create'], relationships: { task: { type: 'version_of', target: 'task', foreign_key: 'task_id', inverse: 'editions' } } });
		const by = accessOf([entity('task'), edition], roles({ clerk: [['task', 'update']] })).shownByWriting.find((w) => w.entity === 'edition')!.by;
		expect(by).toContain('publish');
		expect(by).not.toContain('draftFrom');
		expect(by).not.toContain('create');
	});

	it("a kind by its own read, and a base's update by the base's", () => {
		const asset = entity('asset', { discriminator: 'kind', access: { grant_children_automatically: false }, fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true } } });
		const access = accessOf([asset, entity('image', { inherits: 'asset' })], roles({ clerk: [['asset', 'read', 'update'], ['image', 'update']], editor: [['asset', 'update']] }));
		expect(seen(access)).toEqual([
			['asset', 'editor', ['update'], ['asset.read']],
			['image', 'clerk', ['update'], ['image.read']],
		]);
	});

	// Every asset is an image or a sound, so `asset.update` alone is refused on each row there is.
	it("a base whose kinds all have a table: only a role that may write one of the kinds", () => {
		const named = (choices: string[], grantsKinds: boolean, block: Doc = {}) => {
			const asset = entity('asset', { discriminator: 'kind', access: { grant_children_automatically: grantsKinds }, fields: { kind: { type: 'enum', choices, required: true } } }, block);
			const access = accessOf(
				[asset, entity('image', { inherits: 'asset' }), entity('sound', { inherits: 'asset' }, block)],
				roles({ editor: [['asset', 'update']], painter: [['asset', 'update'], ['image', 'update']] }),
			);
			return access.shownByWriting.filter((w) => w.entity === 'asset').map((w) => w.role);
		};
		expect(named(['image', 'sound'], false)).toEqual(['painter']);
		// An upload has no table, so nothing more is asked for one.
		expect(named(['image', 'sound', 'upload'], false)).toEqual(['editor', 'painter']);
		// Nor for a sound, which has one and is in the base's context.
		expect(named(['image', 'sound'], true, { context: 'media' })).toEqual(['editor', 'painter']);
	});

	it('an upsert takes both permissions, and a link that is attached is not a row of either end', () => {
		const keyed = entity('invoice', { fields: { number: { type: 'string', required: true } }, unique_indexes: [{ fields: ['number'], natural_key: true }] });
		const access = accessOf([keyed, entity('tag')], roles({ clerk: [['invoice', 'create', 'update']], editor: [['invoice', 'update']], tagger: [['tag', 'update']] }), [junction('invoice', 'tag')]);
		expect(seen(access)).toEqual([
			['invoice', 'clerk', ['create', 'update', 'upsertByNaturalKey'], ['invoice.read']],
			['invoice', 'editor', ['update'], ['invoice.read']],
			['tag', 'tagger', ['update'], ['tag.read']],
		]);
	});

	it('is printed by the command and in ACCESS.md', () => {
		const access = accessOf([entity('invoice')], roles({ clerk: [['invoice', 'create', 'update']] }));
		expect(formatAccessTable(access).join('\n')).toContain(
			'\n\nWho sees a row by writing it (the operation answers with the whole row)\n  invoice: clerk has no invoice.read, and gets the whole row back from create, update',
		);
		expect(renderAccessMarkdown(access)).toContain("| Entity | Role | Gets the row back from | Doesn't have |\n| --- | --- | --- | --- |\n| invoice | clerk | create, update | invoice.read |\n");
	});

	it('nothing is printed when no role is like that, nor with no roles', () => {
		for (const access of [accessOf([entity('invoice')], roles({ owner: [['invoice', 'read', 'update']] })), accessOf([entity('invoice')])]) {
			expect(access.shownByWriting).toEqual([]);
			expect(`${formatAccessTable(access).join('\n')}${renderAccessMarkdown(access)}`).not.toContain('by writing it');
		}
	});
});
