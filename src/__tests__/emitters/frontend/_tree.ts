import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emitFrontendSetWithGraph, loadFrontendEmitContext, type ClientGraph } from '../../../emitters/frontend/index';

/** The whole frontend of a project's folder (`entities/`, `junctions/`), some of its entities' YAML changed first: every file, by its path. */
export function loadTree(
	project: string,
	config: Parameters<typeof loadFrontendEmitContext>[1],
	change: Record<string, (yaml: string) => string> = {},
): { files: Map<string, string>; graph: ClientGraph | null } {
	const dir = mkdtempSync(join(tmpdir(), 'frontend-tree-'));
	try {
		for (const part of ['entities', 'junctions']) if (existsSync(join(project, part))) cpSync(join(project, part), join(dir, part), { recursive: true });
		const all = join(dir, 'entities');
		for (const [name, edit] of Object.entries(change)) {
			const path = join(all, `${name}.yaml`);
			const before = readFileSync(path, 'utf8');
			const after = edit(before);
			if (after === before) throw new Error(`the change of ${name}.yaml changed nothing`);
			writeFileSync(path, after);
			const renamed = /^\s+name: (\w+)/m.exec(after)![1]!;
			if (renamed === name) continue;
			for (const file of readdirSync(all)) {
				const at = join(all, file);
				writeFileSync(at, readFileSync(at, 'utf8').replaceAll(`target: ${name}\n`, `target: ${renamed}\n`));
			}
		}
		const loaded = loadFrontendEmitContext(dir, config, { entitiesDir: all });
		if (loaded.skip !== undefined) throw new Error(loaded.skip);
		const out = join(dir, 'out');
		const { written, graph } = emitFrontendSetWithGraph(loaded.ctx, out);
		return { files: new Map(written.map((path) => [path.slice(out.length + 1), readFileSync(path, 'utf8')])), graph };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
