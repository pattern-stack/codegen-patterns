/**
 * What a read shows besides its own entity (ACCESS-2c-1): the table says who may read contacts, and an invoice's reader
 * may see them all the same. Each case is one way it can happen, and the roles that see more than they may read are named.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

import { formatAccessTable, renderAccessMarkdown } from '../../../emitters/access';
import { accessOf, entity, junction, partOf, type Doc } from './_access';

const refersTo = (target: string) => ({ relationships: { [target]: { type: 'belongs_to', target, foreign_key: `${target}_id` } } });
const clerk = (grants: unknown[], nobody: string[] = []) => ({ access: { roles: { clerk: { about: 'Sends invoices.', grants } }, nobody } });
const READ_INVOICES = [{ entity: 'invoice', actions: ['read', 'create', 'update', 'delete'] }];
const shows = (access: ReturnType<typeof accessOf>) => access.alsoShown.map((s) => [s.permission, s.shows, s.beyond]);

describe('what a read also shows', () => {
	it('an entity it refers to, and which role sees it that way alone', () => {
		const access = accessOf([entity('account'), entity('invoice', refersTo('account'))], clerk(READ_INVOICES));
		expect(shows(access)).toEqual([
			['invoice.read', [{ entity: 'account', ways: ['the account, as a reference'] }], [{ role: 'clerk', entities: ['account'] }]],
		]);
	});

	it('a role that may read it anyway is not named', () => {
		const access = accessOf([entity('account'), entity('invoice', refersTo('account'))], clerk([...READ_INVOICES, { entity: 'account', actions: ['read'] }]));
		expect(access.alsoShown[0]!.beyond).toEqual([]);
	});

	it('what a part refers to, under the owner’s permission; the part itself is the owner’s and is not listed', () => {
		const line = partOf('invoice_line', 'invoice', 'lines');
		(line.relationships as Record<string, unknown>).product = { type: 'belongs_to', target: 'product', foreign_key: 'product_id' };
		const access = accessOf([entity('invoice'), line, entity('product')], clerk(READ_INVOICES));
		expect(shows(access)).toEqual([
			['invoice.read', [{ entity: 'product', ways: ['the product of its invoice_line, as a reference'] }], [{ role: 'clerk', entities: ['product'] }]],
		]);
	});

	// ACCESS-2c-2: reading a link asks for either end's read, so what it lists gives out the other end's rows. That is said
	// here for every other end: one with no way in, a kind its base doesn't grant, and one whose list isn't on this side.
	it('the other end of a link, whole: through the list on this side, or through the link’s own service', () => {
		const asset = entity('asset', { discriminator: 'kind', access: { grant_children_automatically: false }, fields: { kind: { type: 'enum', choices: ['image', 'upload'], required: true } } });
		const image = entity('image', { inherits: 'asset' });
		const access = accessOf([entity('invoice'), entity('vault', { api: false }), asset, image], clerk(READ_INVOICES), [
			junction('invoice', 'vault'),
			junction('invoice', 'image'),
			{ ...junction('vault', 'image'), expose_on_parent: { left: false, right: true } },
		]);
		const invoice = access.alsoShown.find((s) => s.permission === 'invoice.read')!;
		expect(invoice.shows).toEqual([
			{ entity: 'image', ways: ['imagesList'] },
			{ entity: 'vault', ways: ['vaultsList'] },
		]);
		expect(invoice.beyond).toEqual([{ role: 'clerk', entities: ['image', 'vault'] }]);
		expect(access.alsoShown.find((s) => s.permission === 'vault.read')!.shows).toContainEqual({ entity: 'image', ways: ["vault_image's own listAssoc"] });
	});

	it('what `api.includes` lets a caller ask for, each hop of it', () => {
		const access = accessOf([
			entity('region'),
			entity('account', { ...refersTo('region'), relationships: { ...refersTo('region').relationships, invoices: { type: 'has_many', target: 'invoice', foreign_key: 'account_id' } } }),
			entity('invoice', { ...refersTo('account'), api: { includes: { find_by_id: { max_depth: 2, paths: ['account.region'] } } } }),
		]);
		expect(access.alsoShown.find((s) => s.permission === 'invoice.read')!.shows).toEqual([
			{ entity: 'account', ways: ['the account, as a reference', '?include=account'] },
			{ entity: 'region', ways: ['?include=account.region'] },
		]);
	});

	it('what it is linked to', () => {
		const access = accessOf([entity('post'), entity('tag')], {}, [junction('post', 'tag')]);
		expect(access.alsoShown.map((s) => [s.permission, s.shows[0]!.entity, s.shows[0]!.ways.length])).toEqual([
			['post.read', 'tag', 1],
			['tag.read', 'post', 1],
		]);
	});

	it("a base's own columns of its kinds, when it keeps their grants apart; nothing when it doesn't", () => {
		const family = (grants: boolean) => [
			entity('asset', { discriminator: 'kind', access: { grant_children_automatically: grants }, fields: { kind: { type: 'enum', choices: ['image'], required: true } } }),
			entity('image', { inherits: 'asset' }),
		];
		expect(accessOf(family(false)).alsoShown.map((s) => [s.permission, s.shows])).toEqual([
			['asset.read', [{ entity: 'image', ways: ["asset's own columns of each"] }]],
			['image.read', [{ entity: 'asset', ways: ["its base's columns"] }]],
		]);
		// And a kind's read has its base's columns in it, however the grants go.
		const back = ['image.read', [{ entity: 'asset', ways: ["its base's columns"] }]];
		expect(accessOf(family(true)).alsoShown.map((s) => [s.permission, s.shows])).toEqual([back]);
	});

	// The other way round shows nothing: a lead with its fields asks for `field_value.read` too, so `lead.read` alone gets no value.
	it('any record’s custom fields, by the value table’s own permission', () => {
		const ofExample = (name: string) => parse(readFileSync(join(import.meta.dir, '../../../../examples/eav', `${name}.yaml`), 'utf8')) as Doc;
		const access = accessOf([entity('lead', { eav: true }), ofExample('field_value'), ofExample('field_definition')], clerk([{ entity: 'field_value', actions: ['read'] }]));
		expect(shows(access).find(([permission]) => permission === 'lead.read')).toBeUndefined();
		expect(shows(access).find(([permission]) => permission === 'field_value.read')).toEqual([
			'field_value.read',
			[
				{ entity: 'field_definition', ways: ['the field_definition, as a reference'] },
				{ entity: 'lead', ways: ["any lead's custom fields, by its id"] },
			],
			[{ role: 'clerk', entities: ['field_definition', 'lead'] }],
		]);
	});

	it('a log with a `read` of its own shows its owner, and is shown by it only where an include names it', () => {
		const set = (paths: string[]) => [
			entity('task', paths.length > 0 ? { api: { includes: { find_by_id: { max_depth: 1, paths } } } } : {}),
			partOf('change', 'task', 'changes', { insert_only: true, permissions: ['read'] }),
		];
		expect(accessOf(set([])).alsoShown.map((s) => [s.permission, s.shows])).toEqual([['change.read', [{ entity: 'task', ways: ['the task, as a reference'] }]]]);
		expect(accessOf(set(['changes'])).alsoShown[1]).toMatchObject({ permission: 'task.read', shows: [{ entity: 'change', ways: ['?include=changes'] }] });
	});

	it('is printed, with the live feeds and what has no permission, by the command and in ACCESS.md', () => {
		const access = accessOf([entity('account'), entity('invoice', refersTo('account'))], { ...clerk(READ_INVOICES), feeds: [{ id: 'accounts', readPermissions: ['account.read'] }, { id: 'links', readPermissions: ['account.read', ['file.read', 'image.read']] }], outside: [{ operations: ['workspace create'], decides: 'the role there' }] });
		expect(formatAccessTable(access).join('\n')).toContain(
			"\n\nWhat a read also shows (the check is on the entity asked for)\n  invoice.read\n    account: the account, as a reference\n    clerk can't read account, and sees it here\n\n" +
				"Live feeds and what opens each (for every row of the workspace: a grant for some of them opens none)\n  accounts: account.read\n  links: account.read or file.read and image.read\n\nHas no permission, and what decides instead\n  workspace create: the role there",
		);
		const markdown = renderAccessMarkdown(access);
		expect(markdown).toContain('| invoice.read | account | the account, as a reference | clerk |');
		expect(markdown).toContain('| accounts | account.read |\n| links | account.read or file.read and image.read |');
		expect(markdown).toContain('| workspace create | the role there |');
	});

	it('a person nobody has a way in to, who is shown as a reference (PEOPLE-1)', () => {
		const user = entity('user', { api: false, seen_through: 'member' });
		const member = entity('member', { tenant_scoped: true, ...refersTo('user') });
		const access = accessOf([user, member, entity('invoice', refersTo('user'))], clerk(READ_INVOICES));
		expect(access.alsoShown.find((s) => s.permission === 'invoice.read')!.shows).toEqual([{ entity: 'user', ways: ['the user, as a reference'] }]);
		expect(renderAccessMarkdown(access)).toContain('| invoice.read | user | the user, as a reference | clerk |');
	});

	it('a project where no read shows another entity has no such section', () => {
		expect(formatAccessTable(accessOf([entity('task')])).join('\n')).not.toContain('also shows');
	});
});
