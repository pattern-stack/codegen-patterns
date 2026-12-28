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

/** Each step of the script that answers a redirect (AUTH-2): the connects, and the callbacks that finish. */
const REDIRECTS = [
	'connect: Ann is sent to the provider',
	'connect: a redirect to a page of the app',
	'connect: for a callback with no cookie',
	"connect: for a callback with another connect's cookie",
	"connect: for a callback with another connect's key",
	'connect: for a callback that Bob makes',
	'connect: for a callback the provider throws on',
	'callback: Ann finishes the connect',
	'callback: nobody signed in finishes the connect Ann started',
	'connect: Ann starts in her workspace',
	'callback: Ann comes back signed in with no workspace, and the account is saved as hers',
];

export const KNOWN_DIFFERENCES: readonly KnownDifference[] = [
	...REDIRECTS.flatMap((step) => [
		{ at: `${step} › body`, reason: 'Express writes `Found. Redirecting to …` as the body of a 302; Hono sends none. A browser shows neither.' },
		{ at: `${step} › content-type`, reason: "The same: Express names `text/plain; charset=utf-8` for its text, Hono's empty answer `text/plain; charset=UTF-8`." },
	]),
	...['connect: an unknown provider is a 404', 'callback: an unknown provider is a 404'].map((step) => ({
		at: `${step} › body.message`,
		reason:
			"Nest's controller has one route for every name and says `Unknown provider '…'`; Hono has routes for the connected providers alone, " +
			"so another name is the app's own, or its unknown-route 404.",
	})),
	{ at: 'delete a contact › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'delete an account › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'delete the second account › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'naming a row: Cy deletes a plan of their own › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'delete the wish with a code › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'naming a row: Ann deletes her memo › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: retire a field › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: delete the memo the record names › content-type', reason: EMPTY_ANSWER_TYPE },
	{ at: "custom fields: delete Bob's memo › content-type", reason: EMPTY_ANSWER_TYPE },
	{ at: 'custom fields: an option nobody chose is deleted › content-type', reason: EMPTY_ANSWER_TYPE },
	{
		at: 'list: a path in another case › status',
		reason: "Express's router (under Nest) matches a path in any case; Hono's matches it as written (404).",
	},
	{ at: 'list: a path in another case › body', reason: 'The same: a list on Nest, the unknown-route 404 body on Hono.' },
	...['status', 'body'].map((part) => ({
		at: `search: a filter named __proto__ › ${part}`,
		reason: "Express's query parser (under Nest) drops a name `__proto__` before the app sees it, so the search answers without it; Hono hands it on, and it is refused (400).",
	})),
	...['fields[stage]', 'a bracket inside a key'].map((step) => ({
		at: `custom fields: list: ${step} › body.issues.0.message`,
		reason:
			"Both refuse it (400): the list takes no filter, so each names the key as its parser reads it. Express's (under Nest) nests " +
			"`fields[stage]=won` under `fields`, and Hono's has a key `fields[stage]`.",
	})),
];
