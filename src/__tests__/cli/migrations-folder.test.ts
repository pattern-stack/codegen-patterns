/**
 * A migrations folder of an older drizzle-kit is recognised by what the installed one says of it. The real kit, on a folder in
 * the format of 1.0.0-rc.4: a kit that words it otherwise fails here, and not silently in an app.
 */
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { migrationsCheck, OLD_MIGRATIONS_FOLDER, oldMigrationsFolder } from '../../cli/shared/migrations-folder';

const KIT = path.resolve(import.meta.dir, '../../../node_modules/.bin/drizzle-kit');
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'migrations-folder-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** `migrationsCheck`'s own arguments, given to the repo's kit. */
const kit = (args: string[]) => {
	const { status, stdout, stderr } = spawnSync(KIT, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
	return { code: status, said: stdout + stderr };
};
const check = () => kit(migrationsCheck('drizzle.config.ts').split(' ').slice(3));

test('an rc.4 folder is an old one until `up`, and then it is not', () => {
	fs.writeFileSync(path.join(dir, 'drizzle.config.ts'), "export default { dialect: 'postgresql', schema: './schema.ts', out: './drizzle' };\n");
	fs.writeFileSync(path.join(dir, 'schema.ts'), 'export {};\n');
	expect(oldMigrationsFolder(check().said)).toBeNull();

	const migration = path.join(dir, 'drizzle/20260101000000_first');
	fs.mkdirSync(migration, { recursive: true });
	fs.writeFileSync(path.join(migration, 'migration.sql'), 'CREATE TYPE "state" AS ENUM(\'open\');');
	const snapshot = {
		version: '8',
		dialect: 'postgres',
		id: 'a5ba7004-19e7-4d2b-a4de-676fb6595e48',
		prevIds: ['00000000-0000-0000-0000-000000000000'],
		ddl: [{ values: ['open'], name: 'state', entityType: 'enums', schema: 'public' }],
		renames: [],
	};
	fs.writeFileSync(path.join(migration, 'snapshot.json'), JSON.stringify(snapshot));
	expect(check().code).not.toBe(0);
	expect(oldMigrationsFolder(check().said)).toBe(OLD_MIGRATIONS_FOLDER);

	expect(kit(['up', '--config', 'drizzle.config.ts']).code).toBe(0);
	expect(check()).toMatchObject({ code: 0 });
	expect(oldMigrationsFolder(check().said)).toBeNull();
}, 60_000);

test('a folder of 0.x is an old one too: there the kit names the command without quotes', () => {
	const old = path.join(dir, 'zero');
	fs.mkdirSync(path.join(old, 'meta'), { recursive: true });
	fs.writeFileSync(path.join(old, 'meta/_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries: [] }));
	fs.writeFileSync(path.join(dir, 'zero.config.ts'), "export default { dialect: 'postgresql', schema: './schema.ts', out: './zero' };\n");
	const { code, said } = kit(migrationsCheck('zero.config.ts').split(' ').slice(3));
	expect(code).not.toBe(0);
	expect(oldMigrationsFolder(said)).toBe(OLD_MIGRATIONS_FOLDER);
}, 60_000);
