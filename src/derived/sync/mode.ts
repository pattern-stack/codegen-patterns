/**
 * What an entity's `sync:` resolves to (SYNC-1): the one rule. The frontend emitter (which collection it writes), the
 * family rule R8 (`src/parser/validate-inheritance.ts`) and the feeds (`./feeds.ts`) read it here; none restates it.
 *
 * An entity's own `sync:` wins. Else the project's `frontend.sync.mode`, when the project emits a frontend. Else
 * `api`: with no browser half, nothing asked for a feed.
 */

import { FrontendSyncConfigSchema } from '../../schema/codegen-config.schema.js';
import type { SyncDeclaration, SyncLoad, SyncMode } from '../../schema/sync.js';
import { targetApp } from '../../targets/apps.js';
import { DEFAULT_TARGET_PAIR, targetPairRow } from '../../targets/pairs.js';
import { rowFor } from '../../utils/keyed-row.js';
import { exposure, type ExposureInput, type NetworkWay } from '../api/exposure.js';
import type { ResolvedSync } from './types.js';

/** How a mode loads when `sync:` does not say: a feed whole, and `api` has no feed to load. */
const LOAD_BY_DEFAULT: Readonly<Record<SyncMode, SyncLoad | null>> = { api: null, electric: 'whole' };

/** What the rule reads of `codegen.config.yaml`. */
export interface SyncModeConfig {
	generate?: { frontend?: boolean };
	frontend?: unknown;
	target?: { database: string; orm: string; wiring?: string; http?: string };
}

/**
 * Whether `entity new` emits a frontend for this project: `generate.frontend: true`, on a target that has one. A
 * storage-only database and pattern-stack wiring skip that step whatever the switch says, so there is no browser to
 * sync to. A project with no config file emits none.
 */
export function emitsFrontend(config: SyncModeConfig | null | undefined): boolean {
	if (config?.generate?.frontend !== true) return false;
	const target: NonNullable<SyncModeConfig['target']> = config.target ?? DEFAULT_TARGET_PAIR;
	return targetPairRow(target).layers === 'nest' && targetApp(target).frontend;
}

/** What an entity with no `sync:` of its own resolves to in this project. */
export function projectSyncMode(config: SyncModeConfig | null | undefined): SyncMode {
	if (!emitsFrontend(config)) return 'api';
	return FrontendSyncConfigSchema.parse((config?.frontend as { sync?: unknown } | null | undefined)?.sync).mode;
}

/**
 * Whether an entity asks for a feed: it syncs, and has a way in over the network. With no way in, the project's default
 * does not ask it to; its own `sync:` does, contradicts itself, and is refused (`./feeds.ts`). So in a set that generates,
 * the entities this holds for are the ones with a feed.
 */
export function asksForFeed(definition: ExposureInput & { entity: { sync?: SyncDeclaration } }, projectMode: SyncMode): boolean {
	const { load, declared } = resolveSync(definition.entity.sync, projectMode);
	return load !== null && (declared || exposure(definition, 'sync').exposed);
}

/** An entity's resolved sync: its declaration, or the project's mode. */
export function resolveSync(declaration: SyncDeclaration | null | undefined, projectMode: SyncMode): ResolvedSync {
	const own = typeof declaration === 'string' ? { mode: declaration } : (declaration ?? null);
	const mode = own?.mode ?? projectMode;
	return { mode, load: own?.load ?? rowFor('sync', LOAD_BY_DEFAULT, mode), declared: own !== null };
}

/** The way each mode reaches the browser: over REST, or as a feed. */
const BROWSER_WAY: Readonly<Record<SyncMode, NetworkWay>> = { api: 'rest', electric: 'sync' };

/** What a message says of an entity the frontend does not have ({@link inBrowser} is false). */
export const NOT_IN_BROWSER = 'has no way for its rows to reach the browser (api: false, or no rest in expose:)';

/** Whether the frontend has the entity: there is a way for its rows to get there (ADR-051 §2). */
export function inBrowser(definition: ExposureInput & { entity: { sync?: SyncDeclaration } }, projectMode: SyncMode): boolean {
	return exposure(definition, rowFor('sync', BROWSER_WAY, resolveSync(definition.entity.sync, projectMode).mode)).exposed;
}
