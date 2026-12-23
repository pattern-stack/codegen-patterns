/**
 * `GET /api/graph` and `POST /api/validate` (STUDIO-0, #698).
 *
 * Both shell the real CLI — `project graph --json` and `entity validate
 * --json` — and reshape its payload. The server holds no second copy of the
 * analyzer: what Studio draws is exactly what the CLI reports.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { SerializedDomainGraph } from '../../analyzer/serialize-graph.js';
import type { GraphResponse, UnreadFile, ValidateResponse } from '../shared/api.js';
import { cliAnswer } from './cli-answer.js';
import { definitionDirs } from './files.js';

/** The `project graph --json` envelope, as the CLI prints it. */
interface GraphCliPayload {
	command: string;
	entities: number;
	relationshipDefinitions: number;
	edges: number;
	graph: SerializedDomainGraph;
	errors: GraphCliError[];
}

/** What is wrong with the project: a file that didn't load, or what the analysis found in the ones that did. */
interface GraphCliError {
	type: string;
	path?: string;
	message: string;
}

/**
 * The errors that mean a card is missing, by their types. A `parse_error` is a file's first ("Validation failed for
 * <path>") and each `schema_error` after it a reason; a pattern file has one error, its reason. Two files that declare one
 * entity both load, and the graph has one card for them: the error is on one file and names the other.
 */
const UNREAD_TYPES: readonly string[] = ['parse_error', 'schema_error', 'app_pattern_load_failed', 'duplicate_entity'];

/** One entry per file the graph lacks something of, with its reasons: the detailed ones when there are any. */
function unreadFiles(errors: readonly GraphCliError[], projectDir: string): UnreadFile[] {
	const root = fs.realpathSync(projectDir);
	const byFile = new Map<string, GraphCliError[]>();
	for (const e of errors) {
		if (e.path === undefined || !UNREAD_TYPES.includes(e.type)) continue;
		byFile.set(e.path, [...(byFile.get(e.path) ?? []), e]);
	}
	return [...byFile].map(([file, own]) => {
		const details = own.filter((e) => e.type !== 'parse_error');
		return {
			file: path.relative(root, file).split(path.sep).join('/'),
			reason: (details.length > 0 ? details : own).map((e) => e.message.trim()).join('; '),
		};
	});
}

interface ValidateCliPayload {
	command: string;
	directory: string;
	valid: boolean;
	errors: Array<{ entity?: string; path?: string; message: string }>;
	warnings: Array<{ entity?: string; path?: string; message: string }>;
}

/** Junction YAML count — the CLI's graph envelope reports edges, not junctions. */
function countJunctions(projectDir: string): number {
	const dir = definitionDirs(projectDir).junctions;
	if (!fs.existsSync(dir)) return 0;
	try {
		return fs
			.readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile() && /\.ya?ml$/.test(e.name)).length;
	} catch {
		return 0;
	}
}

export async function getGraph(projectDir: string): Promise<GraphResponse> {
	const payload = await cliAnswer<GraphCliPayload>(['project', 'graph'], projectDir, 'graph');
	return {
		graph: payload.graph,
		entities: payload.entities,
		junctions: countJunctions(projectDir),
		relationships: payload.relationshipDefinitions,
		unread: unreadFiles(payload.errors, projectDir),
	};
}

export async function validateProject(projectDir: string): Promise<ValidateResponse> {
	const { valid, errors, warnings } = await cliAnswer<ValidateCliPayload>(['entity', 'validate'], projectDir, 'valid');
	return { valid, errors, warnings };
}

/** True when the project has any relationship YAML to regenerate. */
export function hasRelationshipYamls(projectDir: string): boolean {
	const dir = definitionDirs(projectDir).relationships;
	if (!fs.existsSync(dir)) return false;
	try {
		return fs
			.readdirSync(dir, { recursive: true, withFileTypes: true })
			.some((e) => e.isFile() && /\.ya?ml$/.test(e.name));
	} catch {
		return false;
	}
}
