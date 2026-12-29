/**
 * Two entities can lead to one name in the browser: `useTaskList` is `task`'s list hook, and how one row of `task_list` is
 * read; the row type `TaskSummary` is `task`'s, and `task_summary`'s own. All names meet in the root barrel, so such a tree
 * doesn't compile. And a folder with a file for each entity has one or two of codegen's own, which an entity of that name
 * would be written over. And a file can take a name of codegen's own beside the same name of an entity: `field_type`'s row
 * type is `FieldType`. All three are refused before a file is written.
 *
 * Read from the files as they were built, so that a name a step adds is held to it without being listed anywhere.
 */
import { basename, dirname, join } from 'node:path';

import { generatedTypeName } from '../../schema/reserved-entity-names.js';
import { FIELD_META_FILE } from './emit-fields';
import { GRAPH_FILE } from './emit-graph';
import type { WriteFile } from './emit-utils';

/** The folders with a file for each entity. */
const PER_ENTITY: ReadonlySet<string> = new Set(['rows', 'api', 'collections', 'entities', 'fields', 'graph']);
/** Codegen's own files in them. */
const OWN: ReadonlySet<string> = new Set(['index.ts', FIELD_META_FILE, GRAPH_FILE]);
const IMPORTED = /^import (?:type )?\{([^}]*)\}/gm;
/** A type that a file imports and hands on, which declares nothing: `export type { EmailWithBase };`. */
const HANDED_ON = /^export type \{[^}]*\}/gm;
const EXPORTED = /^export (?:async )?(?:const|function|class|interface|type) (?:(\w+)|\{([^}]*)\})/gm;

/** The names a file exports, those it takes out of an object too: `export const { useList: useTaskList } = taskHooks;`. */
const exportedBy = (text: string): string[] =>
	[...text.matchAll(EXPORTED)].flatMap(([, name, taken]) => (name !== undefined ? [name] : [...taken!.matchAll(/(\w+)\s*(?:,|$)/g)].map(([, one]) => one!)));

/** The names a file imports, each as the file calls it. */
const importedBy = (text: string): string[] => [...text.matchAll(IMPORTED)].flatMap(([, names]) => [...names!.matchAll(/(\w+)\s*(?:,|$)/g)].map(([, one]) => one!));

const listed = (words: Iterable<string>): string => [...words].map((word) => `\`${word}\``).join(', ');

/** The files of a tree as the steps build them, none of them written yet. */
export class BuiltTree {
	private readonly files = new Map<string, string>();
	/** Paths that were built more than once. */
	private readonly twice = new Set<string>();

	readonly add: WriteFile = (path, content) => {
		if (this.files.has(path)) this.twice.add(path);
		this.files.set(path, content);
	};

	/** What stops the tree from compiling because of how its entities are called, in words for their author. */
	problems(): string[] {
		const givenBy = new Map<string, string>();
		const shared = new Map<string, Set<string>>();
		/** The names some file of an entity imports twice, or imports and gives; and that entity. */
		const taken = new Map<string, string>();
		// A row type may come from the app's own package, and no file of the tree gives it.
		const byClass = new Map<string, string>();
		for (const [path, text] of this.files) {
			if (OWN.has(basename(path)) || !PER_ENTITY.has(basename(dirname(path)))) continue;
			const entity = entityOf(path);
			byClass.set(generatedTypeName(entity), entity);
			const here = new Set<string>();
			for (const name of [...importedBy(text), ...exportedBy(text.replace(HANDED_ON, ''))]) {
				if (here.has(name)) taken.set(name, entity);
				here.add(name);
			}
			for (const name of exportedBy(text)) {
				const other = givenBy.get(name) ?? entity;
				givenBy.set(name, other);
				if (other === entity) continue;
				const pair = [other, entity].sort().map((one) => `'${one}'`).join(' and ');
				shared.set(pair, (shared.get(pair) ?? new Set()).add(name));
			}
		}
		const beside = new Map<string, string[]>();
		for (const [name, holder] of taken) {
			const entity = givenBy.get(name) ?? byClass.get(name) ?? holder;
			beside.set(entity, [...(beside.get(entity) ?? []), name]);
		}
		return [
			...[...new Set([...this.twice].map(entityOf))].map((entity) => {
				const own = [...this.twice].filter((path) => entityOf(path) === entity).map((path) => join(basename(dirname(path)), basename(path)));
				return `'${entity}' would be written over codegen's own ${listed(own)}`;
			}),
			...[...shared].map(([pair, names]) => `${pair} both give ${listed(names)}`),
			...[...beside].map(([entity, names]) => `'${entity}' would give ${listed(names)}, a name of codegen's own that its files import`),
		];
	}

	/** Hands every file on, or refuses the whole tree. */
	writeWith(write: WriteFile | null): void {
		const problems = this.problems();
		if (problems.length > 0) throw new Error(`[codegen] frontend: ${problems.join('; ')}. Give one of the entities another name (\`entity.name\`).`);
		if (write !== null) for (const [path, content] of this.files) write(path, content);
	}
}

/** The entity a file is of: most folders spell its stem with hyphens, and `graph/` as the YAML does. */
const entityOf = (path: string): string => basename(path, '.ts').replaceAll('-', '_');
