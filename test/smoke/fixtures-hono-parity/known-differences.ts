/**
 * Where the Hono app answers differently from the Nest target on purpose (H-1c, `docs/specs/H-1.md`): each entry names
 * the step and the part of the answer (a prefix: `… › body` names every leaf of that body), and why. The gate asserts
 * each one present and the list sole, like the repo's named expectations: a difference that goes away fails the gate
 * until its entry is deleted, and any difference not listed here fails it.
 *
 * One it can't send with `fetch`, and so can't hold: a chunked body of no bytes with no content type is a 400 on Nest, whose guard
 * sees only the headers, and an empty body on Hono (HTTP-1).
 */
import type { KnownDifference } from '../_parity-diff';

const EMPTY_ANSWER_TYPE =
	"@hono/node-server names `text/plain; charset=UTF-8` on every answer that names no content type; Nest's empty " +
	'answer names none. The body is empty either way.';

export const KNOWN_DIFFERENCES: readonly KnownDifference[] = [
	{ at: 'delete a contact › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'delete an account › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'delete the second account › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: retire a field › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: delete the memo the record names › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: "custom fields: delete Bob's memo › content-type", reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: an option nobody chose is deleted › content-type', reason: EMPTY_ANSWER_TYPE },
	{
		at: 'list: a path in another case › status',
		reason: "Express's router (under Nest) matches a path in any case; Hono's matches it as written (404).",
	},
	{ at: 'list: a path in another case › body', reason: 'The same: a list on Nest, the unknown-route 404 body on Hono.' },
	{
		at: 'search: a bracket query key › body',
		reason:
			"Both refuse it (400), in other words: Express's query parser nests `status[in]=active` into " +
			"`{ status: { in: 'active' } }`, whose value the filter refuses; Hono's reads `status[in]` as a key of its own, which " +
			'the search does not take. The generated queries have no nested key.',
	},
];
