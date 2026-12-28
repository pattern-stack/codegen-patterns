/**
 * Makes the edits an `EncryptedIssue` prints, on the YAML documents, as a person who copies them would: each line is read
 * from the words of the message, so a line that doesn't parse, or an edit in words nobody can follow, fails the test.
 */
import yaml from 'yaml';

import type { Doc } from './sync/_sync';

export function applyEdits(set: Doc[], { name, edits }: { name: string; edits: readonly string[] }): Doc[] {
	const docs = structuredClone(set);
	const at = (entity: string): Doc => {
		const doc = docs.find((d) => (d.entity as Doc).name === entity);
		if (!doc) throw new Error(`an edit names '${entity}', which has no YAML`);
		return doc;
	};
	const setKey = (into: Doc, line: string) => Object.assign(into, yaml.parse(line) as Doc);

	for (const edit of edits) {
		const top = /^set '(.+?)' at the top level$/.exec(edit);
		const under = /^set '(.+?)' under 'entity:' of (.+)$/.exec(edit);
		const drop = /^delete '(\w+): .+' under 'entity:'$/.exec(edit);
		const path = /^take '(.+?)', and every path through it, out of 'api\.includes\.(\w+)' of '(\w+)'$/.exec(edit);
		const shown = /^take (.+) out of 'shapes\.reference'$/.exec(edit);
		if (top) {
			setKey(at(name), top[1]!);
		} else if (under) {
			for (const [, entity] of under[2]!.matchAll(/'(\w+)'/g)) setKey(at(entity!).entity as Doc, under[1]!);
		} else if (drop) {
			delete (at(name).entity as Doc)[drop[1]!];
		} else if (path) {
			const [, gone, route, reader] = path;
			const { includes } = at(reader!).api as { includes: Record<string, { paths: string[] }> };
			const camel = (p: string) => p.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
			includes[route!]!.paths = includes[route!]!.paths.filter((p) => camel(p) !== gone && !camel(p).startsWith(`${gone}.`));
			if (includes[route!]!.paths.length === 0) delete at(reader!).api;
		} else if (shown) {
			const shapes = at(name).shapes as { reference: string[] };
			shapes.reference = shapes.reference.filter((column) => !shown[1]!.includes(`'${column}'`));
		} else {
			throw new Error(`nobody could follow: ${edit}`);
		}
	}
	return docs;
}
