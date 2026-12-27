/**
 * What an author does with a refusal: reads which lines it says to write and on which entities, and writes them. A test follows
 * a message with this, in the message's own words, so a message that leads into another refusal goes red.
 */
import { parse, stringify } from 'yaml';

type Doc = Record<string, any>;

/** The lines one way out says to write, by entity. */
export type WayOut = Record<string, readonly string[]>;

const NAMES = "((?:'\\w+'(?:, | and )?)+)";
const names = (text: string): string[] => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1]!);

/** Each way out a message offers. An "or" begins the next one. */
export function waysOut(message: string): WayOut[] {
	const ways: WayOut[] = [];
	// A relationship to declare goes on the entity whose field the message is about.
	const [, about, target, key] = /^'(\w+)' field '\w+': .*? declare a belongs_to with 'target: (\w+), foreign_key: (\w+)'/.exec(message) ?? [];
	const add = (on: readonly string[], ...lines: string[]) => ways.push(Object.fromEntries(on.map((name) => [name, lines])));
	const tenant = new RegExp(`dd 'tenant_scoped: true' to ${NAMES}`).exec(message) ?? new RegExp(`rite 'tenant_scoped: true' on ${NAMES}`).exec(message) ?? new RegExp(`make ${NAMES} tenant_scoped`).exec(message);
	if (tenant !== null) add(names(tenant[1]!), 'tenant_scoped: true');
	if (tenant !== null && about !== undefined) {
		ways[0] = { ...ways[0], [about]: [...(ways[0]![about] ?? []), `relationships: { ${target}: { type: belongs_to, target: ${target}, foreign_key: ${key} } }`] };
	}
	// "close it": the table the message is about, which it names right after.
	const close = /lose it: add (.*?)\. Whatever calls '(\w+)' itself/.exec(message);
	if (close !== null) add([close[2]!], ...[...close[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!));
	const writes = new RegExp(`dd '(generate: { writes: false })' to ${NAMES}`).exec(message);
	if (writes !== null) add(names(writes[2]!), writes[1]!);
	if (ways.length === 0) throw new Error(`names no way out: ${message}`);
	return ways;
}

/** `doc` with a way's lines for its entity, `generate:` and `relationships:` merged into what it says already. */
export function written(doc: Doc, way: WayOut): Doc {
	return (way[doc.entity.name] ?? []).reduce((at: Doc, line) => {
		const more = parse(line) as Doc;
		const merged = ['generate', 'relationships'].filter((block) => more[block]).map((block) => [block, { ...at[block], ...more[block] }]);
		return { ...at, ...more, ...Object.fromEntries(merged) };
	}, doc);
}

/** The same over the YAML files of a project. Every entity a message names has to be there. */
export function follow(files: Record<string, string>, way: WayOut): Record<string, string> {
	const docs = Object.entries(files).map(([file, text]) => [file, parse(text) as Doc] as const);
	const missing = Object.keys(way).filter((name) => !docs.some(([, doc]) => doc.entity.name === name));
	if (missing.length > 0) throw new Error(`names what isn't in the project: ${missing.join(', ')}`);
	return Object.fromEntries(docs.map(([file, doc]) => [file, stringify(written(doc, way))]));
}
