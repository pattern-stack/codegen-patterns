/**
 * An app that took this package and has not generated again never answers without the check (ACCESS-2c-2): its services refuse
 * to start, by name. Over what version 0.37.1 generated, byte for byte (`test/fixtures/generated-0.37.1`): a service that asks
 * for nothing.
 */
import { expect, it } from 'bun:test';
import path from 'node:path';

it("a service 0.37.1 generated doesn't start, and says which it is and what to run", async () => {
	const { TenantService } = await import(path.resolve(import.meta.dir, '../../../../test/fixtures/generated-0.37.1/tenants/tenant.service.ts'));
	const said = (): string => {
		try {
			new TenantService({});
		} catch (err) {
			return (err as Error).message;
		}
		return 'it started';
	};
	// First in the constructor: before anything else about an old service can fail with words of its own.
	expect(said()).toStartWith("TenantService: this app's generated code is from an older codegen, and this version can't run it. Run `codegen entity new --all`");
	// The constructor's own words: the claim of its reads, later in there, refuses with the same beginning.
	expect(said()).toEndWith('(A service written by hand: give it `requireRead()`, which asks for the permission its reads need.)');
});
