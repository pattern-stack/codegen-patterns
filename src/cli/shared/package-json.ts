/** What the project's own `package.json` lists: the one reader for a step that says which package is still to install. */
import fs from 'node:fs';
import path from 'node:path';

/** Whether the project lists a package, as any kind of dependency. Without a `package.json` it lists none. */
export function packageLister(cwd: string): (name: string) => boolean {
	const file = path.join(cwd, 'package.json');
	if (!fs.existsSync(file)) return () => false;
	let listed: Record<string, Record<string, string> | undefined>;
	try {
		listed = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof listed;
	} catch (err: unknown) {
		// The parser's own words name no file, and this runs inside a step that writes another one.
		throw new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
	return (name) => ['dependencies', 'devDependencies', 'peerDependencies'].some((kind) => listed[kind]?.[name] !== undefined);
}
