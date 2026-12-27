/**
 * The Drizzle an app has installed, against the one codegen works with. A package manager only warns about a peer outside
 * its range: under a caret bun installs a test build of Drizzle's, or stays on the old release its lockfile has. On rc.4 a cut
 * connection is lost to the pool, and on rc.6 a date from a hand-written `db.execute` can be hours off, both with no error (DRZ-3).
 */
import fs from 'node:fs';
import path from 'node:path';

import { DRIZZLE_VERSION } from '../../config/drizzle-version.js';

/**
 * The version in the nearest `node_modules` from `dir` upwards, as a workspace may hoist it. Null when there is none, or when an
 * install that was stopped left a `package.json` that says none.
 */
function installedVersion(name: string, dir: string): string | null {
	const file = path.join(dir, 'node_modules', name, 'package.json');
	if (!fs.existsSync(file)) return dir === path.dirname(dir) ? null : installedVersion(name, path.dirname(dir));
	try {
		return (JSON.parse(fs.readFileSync(file, 'utf-8')) as { version?: string } | null)?.version ?? null;
	} catch {
		return null;
	}
}

/**
 * What to say when another version than codegen's is installed, of either package, or null. The peer range holds that one version
 * only. `from` is where the app's code is: its packages may be there and not at the project's root.
 */
export function otherDrizzleInstalled(from: string): string | null {
	const others = ['drizzle-orm', 'drizzle-kit'].flatMap((name) => {
		const version = installedVersion(name, path.resolve(from));
		return version === null || version === DRIZZLE_VERSION ? [] : [`${name} ${version}`];
	});
	if (others.length === 0) return null;
	return (
		`${others.join(' and ')} installed, and codegen works with ${DRIZZLE_VERSION} of both. On another release a query can give other values, or never ` +
		`give its connection back, with no error, and another drizzle-kit writes migrations the right one refuses. ` +
		`Write "drizzle-orm": "${DRIZZLE_VERSION}" and "drizzle-kit": "${DRIZZLE_VERSION}" in package.json, with no ^, and install again.`
	);
}
