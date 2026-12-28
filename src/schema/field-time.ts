/**
 * The three time values a field can hold (DATE-1, `docs/specs/DATE-1.md`), and what each is in every place:
 *
 *   `type: date`                      → `day`: the text `2027-03-12`, never a `Date`
 *   `type: datetime`                  → `moment`: a `Date`; a request says which one, with its zone
 *   `type: datetime, timezone: false` → `wallClock`: a `Date` read through its UTC fields
 *
 * Which one a field is, is a derived fact (`time` on a field's and a column's facts). A reader reads it from there and
 * from {@link TIME_VALUES}, never from `type:` and `timezone:` again.
 *
 * The hygen prompts import it straight from the shipped `src/` tree, so its one dependency is what a request may send.
 */

import { requestDay } from '../../runtime/http/request.js';
import { fieldWithTimezone, type FieldTimestampDeclaration } from './field-timestamp.js';

export type TimeValue = 'day' | 'moment' | 'wallClock';

export interface TimeValueRow {
	/** Its TypeScript type, in code. */
	readonly ts: 'string' | 'Date';
	/** The export of `runtime/http/request.ts` that takes it from a request. */
	readonly request: 'requestDay' | 'requestMoment' | 'requestWallClock';
	/** What an output DTO says of it, as text. */
	readonly row: string;
}

export const TIME_VALUES: Readonly<Record<TimeValue, TimeValueRow>> = {
	day: { ts: 'string', request: 'requestDay', row: 'z.iso.date()' },
	moment: { ts: 'Date', request: 'requestMoment', row: 'z.coerce.date()' },
	wallClock: { ts: 'Date', request: 'requestWallClock', row: 'z.coerce.date()' },
};

/** Which one a declared field is, by `type:` and `timezone:`; `null` for any other type. */
export function timeValueOf(field: FieldTimestampDeclaration): TimeValue | null {
	if (field.type === 'date') return 'day';
	if (field.type !== 'datetime') return null;
	return fieldWithTimezone(field) ? 'moment' : 'wallClock';
}

/** A `default:` that asks the database for the current day or instant. */
export const NOW = /^(now|now\(\)|current_timestamp)$/i;

/** A literal `default:` each one can have. A moment and a time on a wall have none: a column's default is `now`. */
const LITERAL_DEFAULTS: Readonly<Record<TimeValue, { takes(value: unknown): boolean; refusal: string }>> = {
	day: { takes: (value) => requestDay.safeParse(value).success, refusal: "A date's 'default' is 'now' or a day, as 2027-03-12." },
	moment: { takes: () => false, refusal: "A datetime's 'default' can only be 'now'." },
	wallClock: { takes: () => false, refusal: "A datetime's 'default' can only be 'now'." },
};

/** Why a `default:` can't be one of the three, or `null`: a day's is `now` or a real day, the other two's is `now`. */
export function timeDefaultIssue(field: FieldTimestampDeclaration & { default?: unknown }): string | null {
	const time = timeValueOf(field);
	const value = field.default;
	if (time === null || value === undefined || value === null) return null;
	if (typeof value === 'string' && NOW.test(value)) return null;
	const row = LITERAL_DEFAULTS[time];
	return row.takes(value) ? null : row.refusal;
}
