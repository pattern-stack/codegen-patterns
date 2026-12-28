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

/**
 * Whether a version is one that is asked for: `11`, any release of that major; `^4.13.0`, one of major 4 from there on; `0.6.17`, that
 * one alone. Under a caret a 0.x keeps its minor too, and `^0.2.0-alpha.18` takes a later alpha and 0.2.0 itself.
 */
function takes(range: string, version: string): boolean {
	const caret = range.startsWith('^');
	if (!caret && range.includes('.')) return range === version;
	const [asked, has] = [range.replace('^', ''), version].map((text) => text.split('.').map((part) => Number.parseInt(part, 10))) as [number[], number[]];
	if (asked[0] !== has[0] || (caret && asked[0] === 0 && asked[1] !== has[1])) return false;
	const differs = asked.findIndex((part, i) => part !== has[i]);
	return differs === -1 || (has[differs] ?? Number.POSITIVE_INFINITY) > asked[differs]!;
}

/** A package as a table writes it, `hono@^4.13.0`, in its two parts. */
function parts(wanted: string): [name: string, range: string] {
	const at = wanted.lastIndexOf('@');
	return [wanted.slice(0, at), wanted.slice(at + 1)];
}

/** Those of `packages` that are installed in no version, seen from `from`. */
export const notInstalled = (packages: readonly string[], from: string): string[] =>
	packages.filter((wanted) => installedVersion(parts(wanted)[0], path.resolve(from)) === null);

/**
 * A sentence for each of `packages` (as a target's row writes them, `hono@^4.13.0`) that is installed in a version the
 * row doesn't take. One that isn't installed is no matter of this. `from` is where the app's code is: its packages may be
 * there and not at the project's root.
 */
export function otherVersionsInstalled(packages: readonly string[], from: string): string[] {
	return packages.flatMap((wanted) => {
		const [name, range] = parts(wanted);
		const version = installedVersion(name, path.resolve(from));
		return version === null || takes(range, version) ? [] : [`${name} ${version} is installed, and codegen works with ${range}. Run \`bun add '${wanted}'\`.`];
	});
}
