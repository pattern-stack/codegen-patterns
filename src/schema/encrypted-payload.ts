/**
 * An event carries no encrypted column (USER-1): its payload is kept in the outbox and goes to everything that listens. A
 * write's own events leave them out (`runtime/base-classes/lifecycle-events.ts`); a payload an author lists by hand is
 * refused, whether the event is in `events/*.yaml` or in an entity's `events:` block.
 */

import { ENCRYPTED_RULE, isEncrypted, type StoredKind } from '../../runtime/base-classes/encrypted.js';

/** What a payload field of each type (`EVENT_FIELD_TYPES`) holds; an array is asked by its items' type. */
const STORED_KINDS = {
	uuid: 'uuid',
	string: 'string',
	number: 'decimal',
	boolean: 'boolean',
	date: 'date',
	datetime: 'instant',
	json: 'json',
	array: 'json',
} as const satisfies Readonly<Record<string, StoredKind>>;

export type PayloadFieldType = keyof typeof STORED_KINDS;

/** Why `field` can't be in the payload of `event`, or `null`. `at`: the key the author lists it under. */
export function encryptedPayloadIssue(event: string, at: 'payload' | 'body', field: string, type: string): string | null {
	// A type that is none is refused by name elsewhere.
	if (!Object.hasOwn(STORED_KINDS, type) || !isEncrypted(field, STORED_KINDS[type as PayloadFieldType])) return null;
	return (
		`'${event}' would carry '${field}' to everything that listens, and into the outbox. ${ENCRYPTED_RULE}, so take it out of '${at}', or give the field another name. ` +
		'A listener that needs it reads the row through its service.'
	);
}
