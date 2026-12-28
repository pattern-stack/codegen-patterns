/**
 * Does a value fit a field? The one rule behind a field's `example:` (validated against it when the YAML is
 * parsed) and behind the generated OpenAPI examples (`src/derived/examples/`), which use a declared `default:`
 * only when it fits — `default: now` on a datetime is a database expression, not a value a client sends.
 *
 * It mirrors what the generated Create DTO accepts for the field (`zodValueFor`, `zodLengthChecks` and `zodRangeChecks`
 * in `templates/entity/new/backend/entity-locals.js`); the OpenAPI smoke gate parses every emitted example through
 * the real DTO, so a drift between the two fails there.
 */

import * as request from '../../runtime/http/request.js';
import { DECIMAL_TEXT, rangeProblem } from './field-range.js';
import { TIME_VALUES, type TimeValue } from './field-time.js';

/** Any 8-4-4-4-12 hex id — what the DTOs' `z.guid()` accepts. */
export const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The keys of a field this rule reads. */
export interface ExampleFieldShape {
	readonly type: string;
	/** Which time value it is (`timeValueOf`); `null` for any other type. */
	readonly time: TimeValue | null;
	readonly nullable: boolean;
	readonly choices?: readonly string[] | undefined;
	readonly minLength?: number | null;
	readonly maxLength?: number | null;
	readonly min?: number | null;
	readonly max?: number | null;
}

const ARRAY_ELEMENT: Record<string, string> = { string_array: 'string' };

/** An example of a time value is text its request schema takes. */
function timeFits(value: unknown, field: ExampleFieldShape): boolean {
	if (!field.time) throw new Error(`[codegen] a ${field.type} field came without its time value.`);
	return typeof value === 'string' && request[TIME_VALUES[field.time].request].safeParse(value).success;
}

function scalarFits(type: string, value: unknown, field: ExampleFieldShape): boolean {
	const choices = field.choices && field.choices.length > 0 ? field.choices : null;
	if (choices) return typeof value === 'string' && choices.includes(value);
	switch (type) {
		case 'string': {
			if (typeof value !== 'string') return false;
			if (field.minLength != null && value.length < field.minLength) return false;
			if (field.maxLength != null && value.length > field.maxLength) return false;
			return true;
		}
		case 'integer':
			return typeof value === 'number' && Number.isInteger(value) && rangeProblem('value', field, value) === null;
		case 'decimal':
			return (
				((typeof value === 'string' && DECIMAL_TEXT.test(value)) || (typeof value === 'number' && Number.isFinite(value))) &&
				rangeProblem('value', field, value) === null
			);
		case 'boolean':
			return typeof value === 'boolean';
		case 'uuid':
			return typeof value === 'string' && GUID_PATTERN.test(value);
		case 'date':
		case 'datetime':
			return timeFits(value, field);
		case 'json':
			return value !== undefined;
		default:
			// A type with no single-value DTO field (`entity_ref` expands to two columns) has no example.
			return false;
	}
}

/** `value` is one the field's Create DTO accepts. `null` fits a nullable field. */
export function valueFitsField(field: ExampleFieldShape, value: unknown): boolean {
	if (value === null) return field.nullable;
	const element = ARRAY_ELEMENT[field.type];
	if (element !== undefined) return Array.isArray(value) && value.every((v) => scalarFits(element, v, field));
	return scalarFits(field.type, value, field);
}

/** The author-facing message for an `example:` that does not fit its field. A time value's says the form, in the words a request is refused with. */
export function exampleMismatchMessage(type: string, time: TimeValue | null, value: unknown): string {
	if (time !== null) {
		const read = request[TIME_VALUES[time].request].safeParse(typeof value === 'string' ? value : null);
		return `'example' must be a value this field accepts (type: ${type}): ${read.error?.issues[0]?.message ?? 'write it as text'}`;
	}
	return `'example' must be a value this field accepts (type: ${type}; an enum's example is one of its choices, a string's fits min_length/max_length)`;
}
