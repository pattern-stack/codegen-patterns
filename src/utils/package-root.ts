/**
 * Where this package lies, and its version. Found by its name on the way up from this file, never by counting folders: the
 * source, the built `dist/` and its chunks lie at different depths, and a count that is right for one is silently wrong for another.
 */
import fs from 'node:fs';
import path from 'node:path';

const PACKAGE = '@pattern-stack/codegen';

/** The folder at or above `from` with this package's own `package.json`, or null. */
export function packageRoot(from: string = import.meta.dirname): string | null {
	for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
		if (manifestIn(dir)?.name === PACKAGE) return dir;
		if (dir === path.dirname(dir)) return null;
	}
}

/** The version of the package this code runs from, or `unknown`: never a number that looks like one. */
export function packageVersion(from?: string): string {
	const root = packageRoot(from);
	return (root !== null && manifestIn(root)?.version) || 'unknown';
}

function manifestIn(dir: string): { name?: string; version?: string } | null {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
	} catch {
		return null;
	}
}
