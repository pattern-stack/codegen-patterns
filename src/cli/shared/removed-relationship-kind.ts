/**
 * The `relationship:` kind is gone (PART-3): a link is an entity. A project that still has a `relationships/*.yaml` is told
 * so, by file, by every command that generates from its entities or checks them: one that passed over the directory would
 * leave its tables out of the output without a word.
 *
 * It is one of the definition-set checks (`definitionSetRejections`), so `entity validate`, `--dry-run` and the real run
 * give one verdict and an author sees it beside whatever else is wrong. What shows a project that isn't whole (`project
 * graph`, and the strip above Studio's canvas; `project inspect`) lists the same files as errors, and shows the rest.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMap, parseDocument } from 'yaml';

import type { AnalysisIssue } from '../../analyzer/types.js';
import { RELATIONSHIP_KIND_REMOVED } from '../../schema/entity-definition.schema.js';
import { findYamlFiles } from '../../utils/find-yaml-files.js';
import type { RunRejection } from './run-rejections.js';

/** Where the kind's files lived: `<cwd>/relationships`. It was never configurable. */
const REMOVED_DIR = 'relationships';

/** The `type` of {@link relationshipFileIssues}: a file of which nothing is in the graph. */
export const REMOVED_RELATIONSHIP_FILE = 'removed_relationship_file';

/** The root key in the text, quoted or not: a later document of a file is not in what the parser hands back. */
const ROOT_KEY_AS_TEXT = /^['"]?relationship['"]?\s*:/m;

/**
 * Whether a file's root key is `relationship:`, however it is written, as the kind's own reader looked at it. The parser
 * gives back what it understood of a file with a mistake in it (a missing brace, a tab), so that one is told the same way.
 */
function isRelationship(text: string): boolean {
	const document = parseDocument(text);
	if (isMap(document.contents) && document.has('relationship')) return true;
	return document.errors.length > 0 && ROOT_KEY_AS_TEXT.test(text.replace(/^\uFEFF/, ''));
}

interface Leftovers {
	/** The files of the kind, one that doesn't parse too, as absolute paths. */
	files: string[];
	/** A file or a folder that can't be read: nothing knows whether a leftover is in it, so it stops a command too. */
	unreadable: { file: string; message: string }[];
}

/** What `<cwd>/relationships/` still holds. Any other YAML there is not ours, and what is no file (a dangling link, a folder) is passed over. */
function leftovers(cwd: string): Leftovers {
	const found: Leftovers = { files: [], unreadable: [] };
	const readable = <T>(at: string, read: () => T): T | undefined => {
		try {
			return read();
		} catch (err) {
			const { code, path: file = at } = err as NodeJS.ErrnoException;
			if (code === undefined) throw err;
			const message =
				`${path.relative(cwd, file)} can't be read (${code}), so nothing says whether it is a leftover of the old \`relationship:\` kind: ` +
				'make it readable, or delete it.';
			found.unreadable.push({ file, message });
			return undefined;
		}
	};
	const dir = path.join(cwd, REMOVED_DIR);
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return found;
	found.files = (readable(dir, () => findYamlFiles(dir)) ?? []).filter((file) =>
		readable(file, () => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true && isRelationship(fs.readFileSync(file, 'utf8'))),
	);
	return found;
}

/** The refusal: the reason once, and every file it is about. */
export function relationshipFileRejections(cwd: string): RunRejection[] {
	const { files, unreadable } = leftovers(cwd);
	const kind = files.length === 0 ? [] : [{ file: null, message: RELATIONSHIP_KIND_REMOVED, details: files.map((f) => path.relative(cwd, f)) }];
	return [...kind, ...unreadable];
}

/** The same as errors, one per file, for what lists a project's problems by file. */
export function relationshipFileIssues(cwd: string): AnalysisIssue[] {
	const { files, unreadable } = leftovers(cwd);
	return [...files.map((file) => ({ file, message: RELATIONSHIP_KIND_REMOVED })), ...unreadable].map(({ file, message }) => ({
		severity: 'error',
		type: REMOVED_RELATIONSHIP_FILE,
		message,
		path: file,
	}));
}
