/**
 * What can be called and has no permission is named with the access table, so nobody takes the table for everything
 * (ACCESS-2c-1). That every subsystem and way in has a row is `tsc`'s to hold.
 */
import { describe, expect, it } from 'bun:test';

import { outsideActionsOf } from '../../cli/shared/outside-actions';
import { CodegenConfigSchema } from '../../schema/codegen-config.schema';
import { WORKSPACE_COMMAND_EFFECTS, WORKSPACE_COMMAND_PERMISSIONS } from '../../../runtime/subsystems/identity/names';

const operationsOf = (config: Record<string, unknown>) =>
	outsideActionsOf({ cwd: '/nowhere', config: CodegenConfigSchema.parse({ runtime: 'package', ...config }), configPath: null } as never).flatMap((o) => o.operations);
const HONO = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } };

describe('what has no permission', () => {
	it('is what the project installed and generates, and nothing else', () => {
		expect(operationsOf({})).toEqual([]);
		expect(operationsOf({ subsystems: { install: ['events', 'jobs', 'cache'] }, ...HONO })).toEqual([]);
		expect(operationsOf({ subsystems: { install: ['auth'] } })).toEqual(['connect an account', 'its callback']);
		expect(operationsOf({ ...HONO, generate: { mcp: true } })).toEqual(['describe_entities']);
	});

	it('names every workspace command that asks for no permission; the ones that do are in the table', () => {
		const without = Object.keys(WORKSPACE_COMMAND_EFFECTS).filter((name) => !(name in WORKSPACE_COMMAND_PERMISSIONS));
		expect(without).toContain('user me');
		expect(without).not.toContain('membership list');
		expect(operationsOf({ ...HONO, subsystems: { install: ['identity'] } })).toEqual(without);
	});
});
