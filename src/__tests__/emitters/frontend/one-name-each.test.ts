/** Two entities whose generated names or files are the same: refused in words, before anything is written. */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emitFrontendSet } from '../../../emitters/frontend/index';
import { BuiltTree } from '../../../emitters/frontend/one-name-each';
import { ctx, entry } from './_helpers';

/** What a project of these entities is refused with, or its files if it isn't. */
function emitted(...names: string[]): { refused: string } | { files: (path: string) => string } {
	const dir = mkdtempSync(join(tmpdir(), 'one-name-'));
	const out = join(dir, 'out');
	try {
		const written = emitFrontendSet(ctx(names.map((name) => entry(name, `${name}s`))), out);
		const texts = new Map(written.map((path) => [path.slice(out.length + 1), readFileSync(path, 'utf8')]));
		return { files: (path) => texts.get(path)! };
	} catch (error) {
		expect(existsSync(out)).toBe(false);
		return { refused: (error as Error).message };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const refusal = (what: string) => ({ refused: `[codegen] frontend: ${what}. Give one of the entities another name (\`entity.name\`).` });

describe('two entities that lead to one name', () => {
	it('are refused with the names and both entities, and nothing is written', () => {
		expect(emitted('task', 'task_list')).toEqual(refusal("'task' and 'task_list' both give `useTaskList`"));
		expect(emitted('create_task', 'task')).toEqual(refusal("'create_task' and 'task' both give `useCreateTask`"));
	});

	it('are found in every folder with a file for each entity, whichever way a name is exported', () => {
		const tree = new BuiltTree();
		tree.add('out/rows/task.ts', 'export interface Task {}\nexport type TaskSummary = Task;\n');
		tree.add('out/rows/task-summary.ts', 'export interface TaskSummary {}\n');
		tree.add('out/graph/task.ts', 'export function useTaskGraph() {}\nexport type TaskInclude = {};\n');
		tree.add('out/entities/task-graph.ts', 'export const {\n\tuseList: useTaskGraphList,\n\tuseGet: useTaskGraph,\n} = taskGraphHooks;\n');
		tree.add('out/rows/task-include.ts', 'export class TaskInclude {}\n');
		// Codegen's own names give way to an entity's in the root barrel, and a file at the root is no entity's.
		tree.add('out/fields/field-meta.ts', 'export type Task = 1;\n');
		tree.add('out/request.ts', 'export type Task = 1;\n');
		expect(tree.problems()).toEqual([
			"'task' and 'task_summary' both give `TaskSummary`",
			"'task' and 'task_graph' both give `useTaskGraph`",
			"'task' and 'task_include' both give `TaskInclude`",
		]);
	});
});

describe('an entity called like a file of codegen’s own', () => {
	it('is fine where it can be: `client` and `request` have files beside the transport, not over it', () => {
		for (const name of ['client', 'request', 'server', 'session']) {
			const tree = emitted(name);
			if ('refused' in tree) throw new Error(tree.refused);
			expect(tree.files('request.ts')).toContain('export function request<T>(');
			expect(tree.files(`api/${name}.ts`)).toContain(`export const ${name}Api`);
			expect(tree.files(`api/${name}.ts`)).toContain("from '../request';");
		}
	});

	it('is refused by name where its file imports what it would declare', () => {
		expect(emitted('live')).toEqual(refusal("'live' would give `liveCollection`, a name of codegen's own that its files import"));
		expect(emitted('field_type')).toEqual(refusal("'field_type' would give `FieldType`, a name of codegen's own that its files import"));
		// What a file only hands on it doesn't declare.
		const family = new BuiltTree();
		family.add('out/graph/email.ts', "import type { EmailWithBase } from '../api/email';\nexport type { EmailWithBase };\n");
		expect(family.problems()).toEqual([]);
		// The one to rename is the entity that gives the name, also where another's file takes it.
		const tree = new BuiltTree();
		tree.add('out/rows/field-type.ts', 'export type FieldType = {};\n');
		tree.add('out/fields/task.ts', "import type { FieldMeta, FieldType } from './field-meta';\nimport type { FieldType } from '../rows/field-type';\n");
		expect(tree.problems()).toEqual(["'field_type' would give `FieldType`, a name of codegen's own that its files import"]);
	});

	it('is refused by name where it would be written over it', () => {
		expect(emitted('index')).toEqual(refusal("'index' would be written over codegen's own `api/index.ts`, `collections/index.ts`, `entities/index.ts`, `fields/index.ts`"));
		expect(emitted('field_meta')).toEqual(refusal("'field_meta' would be written over codegen's own `fields/field-meta.ts`"));
	});
});
