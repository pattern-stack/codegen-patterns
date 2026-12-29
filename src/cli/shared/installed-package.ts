/**
 * What is installed, against what codegen works with. A package manager only warns about a peer outside its range, so
 * `bun add hono` brings the newest major with no error, and an app keeps the old release its lockfile has.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * The version in the nearest `node_modules` from `dir` upwards, as a workspace may hoist it. Null when there is none, or when an
 * install that was stopped left a `package.json` that says none.
 */
export function installedVersion(name: string, dir: string): string | null {
	const file = path.join(dir, 'node_modules', name, 'package.json');
	if (!fs.existsSync(file)) return dir === path.dirname(dir) ? null : installedVersion(name, path.dirname(dir));
	try {
		return (JSON.parse(fs.readFileSync(file, 'utf-8')) as { version?: string } | null)?.version ?? null;
	} catch {
		return null;
	}
}

/** Whether a version is one a target's row takes: `11`, any release of that major; `^4.13.0`, one of major 4 from there on. */
function takes(range: string, version: string): boolean {
	const [asked, has] = [range.replace('^', ''), version].map((text) => text.split('.').map((part) => Number.parseInt(part, 10))) as [number[], number[]];
	if (asked[0] !== has[0]) return false;
	const differs = asked.findIndex((part, i) => part !== has[i]);
	return differs === -1 || has[differs]! > asked[differs]!;
}

/**
 * A sentence for each of `packages` (as a target's row writes them, `hono@^4.13.0`) that is installed in a version the
 * row doesn't take. One that isn't installed is no matter of this. `from` is where the app's code is: its packages may be
 * there and not at the project's root.
 */
export function otherVersionsInstalled(packages: readonly string[], from: string): string[] {
	return packages.flatMap((wanted) => {
		const at = wanted.lastIndexOf('@');
		const [name, range] = [wanted.slice(0, at), wanted.slice(at + 1)];
		const version = installedVersion(name, path.resolve(from));
		return version === null || takes(range, version) ? [] : [`${name} ${version} is installed, and codegen works with ${range}. Run \`bun add '${wanted}'\`.`];
	});
}
