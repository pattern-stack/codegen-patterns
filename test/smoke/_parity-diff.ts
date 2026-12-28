/**
 * The Hono parity gate's comparison (H-1c, `docs/specs/H-1.md`): two transcripts of the same request script, one from
 * the Nest target and one from the pattern-stack + Hono app, normalised and diffed leaf by leaf, then held to the
 * strict list of known differences (each present, and nothing else). Pure: no I/O, unit-tested in
 * `src/__tests__/smoke/parity-diff.test.ts`.
 */

/** One answer as the gate compares it: what a client reads. */
export interface Answer {
	status: number;
	/** The `content-type` header (absent: null). */
	contentType: string | null;
	/** The `cache-control` header (absent: null): who may keep the answer. */
	cacheControl: string | null;
	/** The body, parsed when it is JSON, else its text; an empty body is null. */
	body: unknown;
	/** Where a redirect sends the browser: the `location` header (absent: null). No redirect is followed. */
	location: string | null;
	/** Each `set-cookie` line, in the order sent. */
	setCookie: string[];
}

/** A step's answer in one app's run, by the step's name (unique in the script). */
export type Transcript = ReadonlyArray<{ step: string; answer: Answer }>;

/** One leaf that differs: where (`<step> › status`, `<step> › body.message`, `<step> › set-cookie.0`), and each side's value. */
export interface Difference {
	at: string;
	nest: unknown;
	hono: unknown;
}

/**
 * A difference the gate expects, named with its reason. `at` is matched as a prefix on a path boundary, so
 * `GET /ACCOUNTS › body` names every leaf under that body.
 */
export interface KnownDifference {
	at: string;
	reason: string;
}

// Only the forms the apps send: lower-case uuids, and `Date.prototype.toISOString`'s timestamp. Any other spelling of
// either (an upper-case id, an offset, no milliseconds) stays as it is, so the gate sees it.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// What a connect makes at random, masked where it goes (`location`, `set-cookie`) and nowhere else: a run of 43 base64url
// characters is 32 random bytes (the state, the key in the cookie, a PKCE challenge), and the 16 hex digits that end a
// connect's cookie name are a hash of its state (`oauth-connect.ts`).
const RANDOM_BYTES = /(?<![\w-])[\w-]{43}(?![\w-])/g;
const COOKIE_ID = /(?<=oauth-connect-)[0-9a-f]{16}(?![0-9a-f])/g;

/** Each distinct value, in order of first appearance, becomes `<kind:N>`. */
function numbered(kind: string): (value: string) => string {
	const seen = new Map<string, string>();
	return (value) => {
		if (!seen.has(value)) seen.set(value, `<${kind}:${seen.size + 1}>`);
		return seen.get(value)!;
	};
}

/** A page's cursor holds its last row's time and id in base64url: opened, so that the two are masked, and compared, as any other. */
function opened(cursor: unknown): unknown {
	if (typeof cursor !== 'string') return cursor;
	try {
		return JSON.parse(Buffer.from(cursor, 'base64url').toString());
	} catch {
		return cursor;
	}
}

/**
 * The run's ids, timestamps and random parts masked: each distinct lower-case uuid, wherever it appears in a string (an
 * id, a message naming it), becomes `<id:N>` in order of first appearance across the whole transcript, so the same row has
 * the same mask in both runs when both runs created the same rows in the same order; a `toISOString` timestamp becomes
 * `<timestamp>`. In `location` and `set-cookie`, each random value becomes `<random:N>` and each cookie's id
 * `<cookie:N>` the same way, so the state a connect sent its browser away with, and the cookie it gave it, line up with
 * those of a later step.
 */
export function normalise(transcript: Transcript): Transcript {
	const [id, random, cookie] = [numbered('id'), numbered('random'), numbered('cookie')];
	const uuids = (value: string): string => value.replace(UUID, id);
	const secrets = (value: string): string => uuids(value.replace(COOKIE_ID, cookie).replace(RANDOM_BYTES, random));
	const mask = (value: unknown): unknown => {
		if (typeof value === 'string') return ISO_TIMESTAMP.test(value) ? '<timestamp>' : uuids(value);
		if (Array.isArray(value)) return value.map(mask);
		if (value !== null && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(k === 'nextCursor' ? opened(v) : v)]));
		}
		return value;
	};
	return transcript.map(({ step, answer }) => ({
		step,
		answer: {
			status: answer.status,
			contentType: answer.contentType,
			cacheControl: answer.cacheControl,
			body: mask(canonicalDocument(answer.body)),
			location: answer.location === null ? null : secrets(answer.location),
			setCookie: answer.setCookie.map(secrets),
		},
	}));
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

/**
 * An OpenAPI document with what carries no meaning made canonical: each operation's parameters in `in` then `name`
 * order (OpenAPI names a parameter by the two; Nest's scan lists them in reverse decorator order), and an empty
 * parameter list dropped. Any other body is returned as it is.
 */
export function canonicalDocument(body: unknown): unknown {
	const isDocument = (b: unknown): b is { openapi: string; paths: Record<string, Record<string, unknown>> } => {
		const d = b as { openapi?: unknown; paths?: unknown } | null;
		return d !== null && typeof d === 'object' && typeof d.openapi === 'string' && d.paths !== null && typeof d.paths === 'object';
	};
	if (!isDocument(body)) return body;
	const key = (p: { in?: string; name?: string }) => `${p.in ?? ''}\u0000${p.name ?? ''}`;
	const operation = (op: Record<string, unknown>) => {
		const { parameters, ...rest } = op;
		// Not a list (`{}`, null): left as it is, so the diff reports it.
		if (parameters !== undefined && !Array.isArray(parameters)) return op;
		if (parameters === undefined || parameters.length === 0) return rest;
		return { ...rest, parameters: [...parameters].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)) };
	};
	const paths = Object.fromEntries(
		// Only an operation (a key that is an HTTP method) is rewritten; a path's own `parameters` or `summary` stays.
		Object.entries(body.paths).map(([p, item]) => [
			p,
			Object.fromEntries(
				Object.entries(item).map(([k, v]) => [k, HTTP_METHODS.has(k) && v !== null && typeof v === 'object' ? operation(v as Record<string, unknown>) : v]),
			),
		]),
	);
	return { ...body, paths };
}

/** Every leaf where `nest` and `hono` differ, under `prefix` (object keys in any order; arrays by position). */
export function diffValues(prefix: string, nest: unknown, hono: unknown): Difference[] {
	const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
	if (Array.isArray(nest) && Array.isArray(hono)) {
		const out: Difference[] = [];
		for (let i = 0; i < Math.max(nest.length, hono.length); i++) out.push(...diffValues(`${prefix}.${i}`, nest[i], hono[i]));
		return out;
	}
	if (isObject(nest) && isObject(hono)) {
		const keys = [...new Set([...Object.keys(nest), ...Object.keys(hono)])].sort();
		return keys.flatMap((k) => diffValues(`${prefix}.${k}`, nest[k], hono[k]));
	}
	return JSON.stringify(nest) === JSON.stringify(hono) ? [] : [{ at: prefix, nest, hono }];
}

/** The two transcripts' differences, step by step. Both runs must have answered the same steps, in the same order. */
export function diffTranscripts(nest: Transcript, hono: Transcript): Difference[] {
	const steps = (t: Transcript) => t.map((s) => s.step).join('\n');
	if (steps(nest) !== steps(hono)) {
		return [{ at: '(the steps)', nest: nest.map((s) => s.step), hono: hono.map((s) => s.step) }];
	}
	const [n, h] = [normalise(nest), normalise(hono)];
	return n.flatMap(({ step, answer }, i) => {
		const other = h[i]!.answer;
		return [
			...diffValues(`${step} › status`, answer.status, other.status),
			...diffValues(`${step} › content-type`, answer.contentType, other.contentType),
			...diffValues(`${step} › cache-control`, answer.cacheControl, other.cacheControl),
			...diffValues(`${step} › body`, answer.body, other.body),
			...diffValues(`${step} › location`, answer.location, other.location),
			...diffValues(`${step} › set-cookie`, answer.setCookie, other.setCookie),
		];
	});
}

/** Does `known` name `at` (the same path, or a path under it)? */
const names = (known: string, at: string): boolean => at === known || at.startsWith(`${known}.`);

/**
 * The differences held to the known list: those no entry names (unexpected), and the entries no difference matched
 * (expected but absent: the difference is gone, so the entry must be deleted). The gate passes when both are empty.
 */
export function holdToKnown(
	differences: readonly Difference[],
	known: readonly KnownDifference[],
): { unexpected: Difference[]; absent: KnownDifference[] } {
	return {
		unexpected: differences.filter((d) => !known.some((k) => names(k.at, d.at))),
		absent: known.filter((k) => !differences.some((d) => names(k.at, d.at))),
	};
}

/** The report a failing gate prints: each unexpected difference with both sides, each absent entry with its reason. */
export function describe(result: { unexpected: Difference[]; absent: KnownDifference[] }): string {
	return [
		...result.unexpected.map((d) => `  differs: ${d.at}\n    nest: ${JSON.stringify(d.nest)}\n    hono: ${JSON.stringify(d.hono)}`),
		...result.absent.map((k) => `  known difference not seen (delete its entry): ${k.at} (${k.reason})`),
	].join('\n');
}
