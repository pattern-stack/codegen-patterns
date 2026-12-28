/**
 * Where each field of a write's typed event comes from (LAYER-3, `src/derived/events/write-payload.ts`): the row, the
 * requester, or nothing. A field none can supply is refused, by name, instead of printed as a `null`.
 */
import { describe, expect, it } from 'bun:test';

import { deriveWriteEventPayloads, deriveWritePayload, entityEventPayloads, type RowColumns } from '../../../derived/events/write-payload';

const columns: RowColumns = new Map([
	['id', null],
	['account_id', null],
	['email', null],
	['created_at', 'moment'],
]);
/** A field that names no type here is a `string`, or a `datetime` for `created_at`. */
const derive = (
	payload: Record<string, { type?: string; nullable?: boolean }>,
	more: string[] = [],
	write: 'created' | 'updated' | 'deleted' = 'created',
) =>
	deriveWritePayload({
		entity: 'contact',
		write,
		event: `contact_${write}`,
		payload: Object.fromEntries(
			Object.entries(payload).map(([field, declared]) => [field, { type: field === 'created_at' ? 'datetime' : 'string', ...declared }]),
		),
		columns: new Map([...columns, ...more.map((column) => [column, null] as const)]),
	});

describe('what supplies a payload field', () => {
	it("the row: its own id, and any column; in name order, the event's names as properties", () => {
		expect(derive({ email: {}, contact_id: {}, account_id: { nullable: true }, created_at: {} })).toEqual([
			{ property: 'accountId', source: { from: 'column', property: 'accountId' } },
			{ property: 'contactId', source: { from: 'id' } },
			{ property: 'createdAt', source: { from: 'column', property: 'createdAt' } },
			{ property: 'email', source: { from: 'column', property: 'email' } },
		]);
	});

	it('created_by / updated_by: the column when there is one, else the requester', () => {
		expect(derive({ created_by: {}, updated_by: { nullable: true } })).toEqual([
			{ property: 'createdBy', source: { from: 'actor', nullable: false } },
			{ property: 'updatedBy', source: { from: 'actor', nullable: true } },
		]);
		expect(derive({ created_by: {} }, ['created_by'])).toEqual([
			{ property: 'createdBy', source: { from: 'column', property: 'createdBy' } },
		]);
	});

	it('created_by on an update or a delete: whoever makes that change did not create the row, so it is null, or refused', () => {
		for (const write of ['updated', 'deleted'] as const) {
			expect(derive({ created_by: { nullable: true }, updated_by: {} }, [], write)).toEqual([
				{ property: 'createdBy', source: { from: 'nothing' } },
				{ property: 'updatedBy', source: { from: 'actor', nullable: false } },
			]);
			expect(() => derive({ created_by: {} }, [], write)).toThrow(`'contact_${write}', whose field 'created_by' the row can't supply`);
			// The row knows, when it has the column.
			expect(derive({ created_by: {} }, ['created_by'], write)).toEqual([{ property: 'createdBy', source: { from: 'column', property: 'createdBy' } }]);
		}
	});

	it('a nullable field with no column is null; a required one is refused, naming the event, the field and the ways out', () => {
		expect(derive({ campaign: { nullable: true } })).toEqual([{ property: 'campaign', source: { from: 'nothing' } }]);
		expect(() => derive({ campaign: {} })).toThrow(
			"[codegen] 'contact' emits 'contact_created', whose field 'campaign' the row can't supply: contact has no 'campaign' " +
				"column. Add the column, declare the field `nullable: true` in the event, or take 'contact_created' out of " +
				"contact's `emits:` and publish it yourself.",
		);
	});
});

describe('a time column (DATE-1)', () => {
	const times: RowColumns = new Map([
		['due_on', 'day'],
		['seen_at', 'moment'],
		['opens_at', 'wallClock'],
	]);
	const over = (field: string, type: string) =>
		deriveWritePayload({ entity: 'contact', write: 'created', event: 'contact_created', payload: { [field]: { type } }, columns: times });

	it('a day is a `date` or a `string`; a moment and a time on a wall are a `datetime`', () => {
		for (const [field, type] of [['due_on', 'date'], ['due_on', 'string'], ['seen_at', 'datetime'], ['opens_at', 'datetime']] as const) {
			expect(over(field, type)).toHaveLength(1);
		}
	});

	it("an event's date over a datetime column is refused, by name", () => {
		expect(() => over('seen_at', 'date')).toThrow(
			"[codegen] 'contact' emits 'contact_created', whose field 'seen_at' is `type: date` over contact's 'seen_at' column, " +
				"which holds a moment. Write `type: datetime` for 'seen_at' in the event.",
		);
		for (const type of ['string', 'date']) {
			expect(() => over('opens_at', type)).toThrow('which holds a time on a wall. Write `type: datetime`');
		}
		expect(() => over('due_on', 'datetime')).toThrow("which holds a day. Write `type: date` (or `string`) for 'due_on'");
	});
});

describe('the payloads a service prints', () => {
	const publishes = [{ write: 'created' as const, event: 'contact_created', origin: { from: 'base' as const } }];

	it("reads each published event's declaration; an `events:` block's fields are all required", () => {
		const declared = entityEventPayloads([
			{ name: 'contact_created', body: { contact_id: 'uuid' } },
			{ name: 'contact_merged', body: { target_id: 'uuid' } },
		]);
		// `contact_merged` is no write's event, so its `target_id`, which no row has, is nobody's to supply here.
		expect(deriveWriteEventPayloads({ entity: 'contact', publishes, declared, columns })).toEqual({
			contact_created: [{ property: 'contactId', source: { from: 'id' } }],
		});
	});

	it('refuses an event nobody declares', () => {
		expect(() => deriveWriteEventPayloads({ entity: 'contact', publishes, declared: new Map(), columns })).toThrow(
			/'contact' emits 'contact_created', which no events\/\*\.yaml or `events:` block declares/,
		);
	});
});
