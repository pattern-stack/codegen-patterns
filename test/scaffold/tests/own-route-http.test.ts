/**
 * HTTP-1: a controller of an app's own, over the generated services and Postgres. A bare `get` and `public<Entity>` over a
 * write's row give no vendor data and no `match:` copy, in the row or in the related one.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Controller, Get, Inject, Module, Param, Post } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { as, signIn } from './sign-in';

const TENANT = '00000000-0000-4000-8000-0000000000a1';
const ASSET = '00000000-0000-4000-8000-0000000000b1';

let app: any;
let request: any;
let closeDb: () => Promise<void>;

beforeAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	const { Test } = await import('@nestjs/testing');
	const { AppModule } = await import('../src/app.module');
	const supertest = (await import('supertest')).default;
	const setup = await import('./setup');
	closeDb = setup.closeDb;
	// Codegen OUTPUT, imported once the CLI has run, so there is no type to name here.
	const { publicSticker } = (await import('@gen/generated/public')) as any;
	const { AssetsModule } = (await import('@gen/modules/assets/assets.module')) as any;
	const { StickersModule } = (await import('@gen/modules/stickers/stickers.module')) as any;
	const { AssetService } = (await import('@gen/modules/assets/asset.service')) as any;
	const { StickerService } = (await import('@gen/modules/stickers/sticker.service')) as any;

	@Controller('own')
	class OwnController {
		constructor(@Inject(ModuleRef) private readonly modules: ModuleRef) {}

		@Get('assets/:id')
		asset(@Param('id') id: string) {
			return this.modules.get<any>(AssetService, { strict: false }).get(id);
		}

		@Post('assets/:id/stickers')
		async stick(@Param('id') assetId: string) {
			const made = await this.modules.get<any>(StickerService, { strict: false }).create({ label: 'fragile', assetId });
			const asset = await this.modules.get<any>(AssetService, { strict: false }).findById(assetId);
			return publicSticker({ ...made, asset });
		}
	}
	@Module({ imports: [AppModule, AssetsModule, StickersModule], controllers: [OwnController] })
	class OwnModule {}

	await setup.truncateAll();
	const db = setup.getTestDb();
	await db.execute(sql`INSERT INTO assets (id, tenant_id, kind, name, provider, external_id, provider_metadata)
		VALUES (${ASSET}, ${TENANT}, 'vehicle', 'van', 'vendor', 'x-1', '{"raw":"kept"}')`);
	await db.execute(sql`INSERT INTO vehicles (id, tenant_id, kind, plate) VALUES (${ASSET}, ${TENANT}, 'vehicle', 'AB 1')`);

	app = (await Test.createTestingModule({ imports: [OwnModule, await signIn()] }).compile()).createNestApplication();
	await app.init();
	request = as(supertest, app, { tenantId: TENANT });
});

afterAll(async () => {
	if (!SHOULD_RUN_SCAFFOLD) return;
	await app?.close();
	await closeDb();
});

d("a route of an app's own", () => {
	test('a bare `get` gives no vendor data', async () => {
		const { body } = await request.get(`/own/assets/${ASSET}`).expect(200);
		expect(body).toMatchObject({ id: ASSET, name: 'van', externalId: 'x-1' });
		expect(JSON.stringify(body)).not.toMatch(/provider|kept/);
	});

	test("`public<Entity>` over a write's row and its related row gives none either", async () => {
		const { body } = await request.post(`/own/assets/${ASSET}/stickers`).expect(201);
		// Neither the sticker's `match:` copy nor the tenant column codegen gave it. The asset's YAML declares its own, so that is shown.
		const { asset, ...sticker } = body;
		expect(sticker).toEqual({ id: expect.any(String), label: 'fragile', assetId: ASSET });
		expect(asset).toEqual({ id: ASSET, tenantId: TENANT, kind: 'vehicle', name: 'van', externalId: 'x-1' });
	});
});
