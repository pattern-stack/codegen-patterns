/**
 * Where each field of a write's typed event comes from (`emits:`, LAYER-3): derived once from the event's declared
 * payload and the row's columns, as facts. `service.ejs.t` prints them.
 *
 * An event is a fact about the row that was written, so the row supplies it. The one thing beside the row is who wrote
 * it. A field neither can supply is refused here, by name: printed as a `null` it would leave the author nothing to fix
 * and the compiler nothing to catch.
 *
 * Hygen-safe: `prompt.js` calls it, so it imports only modules that ship in the package's `files`.
 */

import { camelCase } from '../../config/file-naming.js';
import type { TimeValue } from '../../schema/field-time.js';
import type { PublishedEvent } from '../api/types.js';

/** What supplies one payload field. */
export type PayloadSource =
	/** The row's own id. */
	| { from: 'id' }
	/** A column of the row, by its TypeScript property. */
	| { from: 'column'; property: string }
	/** The requester's user id. `nullable`: the event allows `null`, for a write nobody signed in made. */
	| { from: 'actor'; nullable: boolean }
	/** Nothing: the event declares the field `nullable`, and the row has no such column. */
	| { from: 'nothing' };

export interface PayloadField {
	/** The field's TypeScript property in the payload. */
	property: string;
	source: PayloadSource;
}

/** An event's declared payload, by snake_case field. */
export type DeclaredPayload = Readonly<Record<string, { type: string; nullable?: boolean }>>;

export interface WritePayloadInput {
	entity: string;
	/** The write that publishes the event. */
	write: PublishedEvent['write'];
	/** The event's type: `contact_created`. */
	event: string;
	payload: DeclaredPayload;
	columns: RowColumns;
}

/** Every column of the row a write returns (a family child's flat row has its base's too), and its `time`. */
export type RowColumns = ReadonlyMap<string, TimeValue | null>;

/**
 * What an event's field over a time column says (DATE-1): the row supplies its value, so a day is not declared a
 * moment, nor a moment a day. `takes`: the types that can hold it.
 */
const OVER_A_TIME: Readonly<Record<TimeValue, { holds: string; takes: readonly string[]; write: string }>> = {
	day: { holds: 'a day', takes: ['date', 'string'], write: '`type: date` (or `string`)' },
	moment: { holds: 'a moment', takes: ['datetime'], write: '`type: datetime`' },
	wallClock: { holds: 'a time on a wall', takes: ['datetime'], write: '`type: datetime`' },
};

/**
 * The fields that say who, not what, and the writes whose requester is that person: a row without the column takes the
 * requester's id there. Whoever updates or deletes a row did not create it, so `created_by` is theirs on a create only.
 */
const ACTOR_FIELDS: Readonly<Record<string, readonly PublishedEvent['write'][]>> = {
	created_by: ['created'],
	updated_by: ['created', 'updated', 'deleted'],
};

/** A field the row's own column supplies, refused where its declared type can't hold the column's time. */
function fromColumn(field: string, input: WritePayloadInput): PayloadSource {
	const { entity, event, columns } = input;
	const time = columns.get(field);
	const type = input.payload[field]?.type ?? '';
	if (time && !OVER_A_TIME[time].takes.includes(type)) {
		const { holds, write } = OVER_A_TIME[time];
		throw new Error(
			`[codegen] '${entity}' emits '${event}', whose field '${field}' is \`type: ${type}\` over ${entity}'s '${field}' ` +
				`column, which holds ${holds}. Write ${write} for '${field}' in the event.`,
		);
	}
	return { from: 'column', property: camelCase(field) };
}

function sourceOf(field: string, nullable: boolean, input: WritePayloadInput): PayloadSource {
	const { entity, write, event, columns } = input;
	if (camelCase(field) === `${camelCase(entity)}Id`) return { from: 'id' };
	if (columns.has(field)) return fromColumn(field, input);
	if (Object.hasOwn(ACTOR_FIELDS, field) && ACTOR_FIELDS[field]!.includes(write)) return { from: 'actor', nullable };
	if (nullable) return { from: 'nothing' };
	throw new Error(
		`[codegen] '${entity}' emits '${event}', whose field '${field}' the row can't supply: ${entity} has no '${field}' ` +
			`column. Add the column, declare the field \`nullable: true\` in the event, or take '${event}' out of ` +
			`${entity}'s \`emits:\` and publish it yourself.`,
	);
}

/** The payload's fields in name order, each with what supplies it. */
export function deriveWritePayload(input: WritePayloadInput): PayloadField[] {
	return Object.keys(input.payload)
		.sort()
		.map((field) => ({
			property: camelCase(field),
			source: sourceOf(field, input.payload[field]?.nullable === true, input),
		}));
}

/** The payloads an entity's own `events:` block declares, by event type. Its fields have no nullable form. */
export function entityEventPayloads(
	events: readonly { name: string; body?: Readonly<Record<string, unknown>> | null }[] | null | undefined,
): Map<string, DeclaredPayload> {
	return new Map(
		(events ?? []).map((e) => [
			e.name,
			Object.fromEntries(Object.entries(e.body ?? {}).map(([field, type]) => [field, { type: String(type), nullable: false }])),
		]),
	);
}

/** The payload of every event a service publishes, by event type: what `service.ejs.t` prints its table from. */
export function deriveWriteEventPayloads(input: {
	entity: string;
	publishes: readonly PublishedEvent[];
	/** Every declared event's payload, by type. */
	declared: ReadonlyMap<string, DeclaredPayload>;
	columns: RowColumns;
}): Record<string, PayloadField[]> {
	const { entity, publishes, declared, columns } = input;
	return Object.fromEntries(
		publishes.map(({ write, event }) => {
			const payload = declared.get(event);
			if (!payload) throw new Error(`[codegen] '${entity}' emits '${event}', which no events/*.yaml or \`events:\` block declares.`);
			return [event, deriveWritePayload({ entity, write, event, payload, columns })];
		}),
	);
}
