/**
 * The project's settings, derived once from the YAML (SET-1, `docs/specs/SET-1.md`).
 *
 * A setting is one value the app reads at startup: a provider's (its YAML's `settings:` block, and its
 * `client.base_url`), a subsystem's (the table below), or the project's (the database URL). Every output that names
 * one prints from this list: `codegen project settings`, `<generated>/settings.ts`, `.env.example`, the provider
 * factory, the auth install's `.env.config` lines. None re-lists a name.
 *
 * Each setting carries its provenance (`source`: the YAML or table that declared it), as `src/derived/api` does.
 */

import type { TargetWiring } from '../../targets/apps.js';
import { rowFor } from '../../utils/keyed-row.js';
import path from 'node:path';

import { camelCase } from '../../config/file-naming.js';
import type { LoadedProvider } from '../../parser/validate-providers.js';
import { isActiveProvider } from '../../schema/provider-definition.schema.js';
import { HTTP_LAYERS } from '../../targets/http.js';
import { SYNC_LAYERS } from '../../targets/sync.js';
import type { TargetHttp } from '../../targets/apps.js';
import { TOKEN_ENCRYPTION_KEY_ENV } from '../../../runtime/subsystems/auth/backends/encryption-key/env.js';
import type { SettingFormat } from '../../../runtime/settings.js';

export interface ProjectSetting {
	/** Where it sits in the typed settings: `settings.<group>.<key>`. */
	group: string;
	key: string;
	/** The env var it is read from. */
	env: string;
	secret: boolean;
	/** Used when unset; none ⇒ required, unless `optional`. */
	default?: string;
	/** The app runs without it (SYNC-2): unset, it loads as `undefined`. */
	optional?: true;
	/** With `optional`: only beside this line, and needed without it. The rule is the group's (`GROUP_RULES`); this is what is printed. */
	unless?: string;
	format: SettingFormat;
	description: string;
	owner: { kind: 'project' | 'subsystem' | 'provider'; name: string };
	/** What declared it: a provider YAML's path (`settings.client_id`), or the subsystem table. */
	source: string;
}

/** The key a provider's client base URL (`client.base_url`) is read under: the setting the client, not the auth, takes. */
export const PROVIDER_BASE_URL_KEY = 'baseUrl';

/** How each kind of owner is named in messages, settings.ts and .env.example. */
const OWNER_LABEL: Readonly<Record<ProjectSetting['owner']['kind'], (name: string) => string>> = {
	project: () => 'the project',
	subsystem: (name) => `subsystem ${name}`,
	provider: (name) => `provider ${name}`,
};

/** A setting's owner, as every surface names it. */
export function settingOwnerLabel(owner: ProjectSetting['owner']): string {
	return OWNER_LABEL[owner.kind](owner.name);
}

/** The env var the project's database URL is read from. */
export const DATABASE_URL_ENV = 'DATABASE_URL';

/** The auth subsystem's redirect base: its env var and default (the auth install writes both to `.env.config`). */
export const AUTH_REDIRECT_URI_BASE_ENV = 'AUTH_REDIRECT_URI_BASE';
export const DEFAULT_AUTH_REDIRECT_URI_BASE = 'http://localhost:3000';

export type DeclaredSetting = Omit<ProjectSetting, 'owner' | 'source'>;
type Declared = DeclaredSetting;

/** The env var a pattern-stack app's `jobs` system reads its worker flag from (J-1). */
export const JOBS_WORKER_ENV = 'JOBS_WORKER';

const TABLE = 'src/derived/settings (codegen)';

/** The env var the jobs engine's per-run spend ceiling is read from (J-3 §1.7). */
export const JOBS_MAX_USD_PER_RUN_ENV = 'JOBS_MAX_USD_PER_RUN';
/** The ceiling when unset: the `task` profile's `maxUsd`, so no profile is capped below its own limit. */
export const DEFAULT_JOBS_MAX_USD_PER_RUN = '5';
/** A model provider's calls per minute when unset. */
export const DEFAULT_JOBS_MODEL_CALLS_PER_MINUTE = '60';

/** The env var a model provider's `model.<provider>` limiter reads its rate from (`anthropic` → `JOBS_MODEL_ANTHROPIC_…`). */
export const jobsModelRateEnv = (provider: string): string => `JOBS_MODEL_${constantCase(provider)}_CALLS_PER_MINUTE`;

/**
 * The jobs settings a project's model providers add (J-3 §1.7, `jobs.providers` in codegen.config.yaml): one rate per
 * provider, read by its `model.<provider>` limiter, and the ceiling over every run's `maxUsd`. A provider is one config
 * line, never code. None when the project lists no providers (it runs no agent steps).
 */
export function jobsAgentSettings(providers: readonly string[]): Declared[] {
	if (providers.length === 0) return [];
	return [
		...providers.map(
			(provider): Declared => ({
				group: 'jobs',
				key: `${camelCase(provider.replace(/-/g, '_'))}CallsPerMinute`,
				env: jobsModelRateEnv(provider),
				secret: false,
				default: DEFAULT_JOBS_MODEL_CALLS_PER_MINUTE,
				format: 'number',
				description: `Model calls per minute to ${provider}: the rate of its model.${provider} limiter.`,
			}),
		),
		{
			group: 'jobs',
			key: 'maxUsdPerRun',
			env: JOBS_MAX_USD_PER_RUN_ENV,
			secret: false,
			default: DEFAULT_JOBS_MAX_USD_PER_RUN,
			format: 'number',
			description: "The most one job run may spend, in US dollars: a ceiling over every profile's and run's maxUsd.",
		},
	];
}

/** What the feeds need (SYNC-2), when an entity syncs and the target has routes to serve them: its address and its secret. */
export const SYNC_SETTINGS: readonly Declared[] = [
	{
		group: 'sync',
		key: 'electricUrl',
		env: 'ELECTRIC_URL',
		// Printed nowhere: a password written into it by mistake is refused, and must not be shown by what refuses it.
		secret: true,
		format: 'server-address',
		description: "Electric's address (http://localhost:3000); only this app reaches it, never a browser.",
	},
	{
		group: 'sync',
		key: 'electricSecret',
		env: 'ELECTRIC_SECRET',
		secret: true,
		optional: true,
		unless: 'ELECTRIC_INSECURE=true',
		format: 'string',
		description: "Electric's own secret, the same one Electric is run with (`openssl rand -base64 32`). An Electric without one answers any web page open in a browser on its machine.",
	},
	{
		group: 'sync',
		key: 'electricInsecure',
		env: 'ELECTRIC_INSECURE',
		// Printed nowhere: Electric's secret, written into this one by mistake, must not be shown by what refuses it.
		secret: true,
		optional: true,
		format: 'boolean',
		description: 'true: Electric runs with no secret. Only on a machine nobody else reaches, with the same line for Electric, and never beside ELECTRIC_SECRET.',
	},
];

/**
 * The project's database. Required, with no default: an app that guessed its database when the setting is missing would
 * read and write whatever happens to be there. Every generated file that connects reads it through the settings loader,
 * which refuses, naming the setting and where to set it.
 */
export const DATABASE_URL_SETTING: Declared = {
	group: 'database',
	key: 'url',
	env: DATABASE_URL_ENV,
	secret: true,
	format: 'string',
	description: 'The Postgres connection string, such as postgresql://localhost:5432/app_dev.',
};

/** The project's own settings: every project has a database. */
export const PROJECT_SETTINGS: readonly Declared[] = [DATABASE_URL_SETTING];

/**
 * Each subsystem's settings, included when it is installed. Events and integration read none today. Jobs' worker flag
 * is read under pattern-stack only (a Nest app's `main.ts` / `worker.ts` pass it). `REDIS_URL` joins with the BullMQ
 * executor, and the logger's `LOG_LEVEL` when the logger reads one.
 */
export const SUBSYSTEM_SETTINGS: Readonly<Record<string, readonly Declared[]>> = {
		auth: [
		{
			group: 'auth',
			key: 'tokenEncryptionKey',
			env: TOKEN_ENCRYPTION_KEY_ENV,
			secret: true,
			format: 'string',
			description: 'Encrypts stored OAuth tokens: 32 bytes, base64 (`openssl rand -base64 32`). Never rotate in place.',
		},
		{
			group: 'auth',
			key: 'redirectUriBase',
			env: AUTH_REDIRECT_URI_BASE_ENV,
			secret: false,
			default: DEFAULT_AUTH_REDIRECT_URI_BASE,
			format: 'url',
			description: 'The public base URL OAuth providers redirect back to.',
		},
	],
};

/**
 * The subsystem settings one wiring reads and the other doesn't, by `target.wiring` (J-1). Jobs' worker flag is read by
 * a pattern-stack app's `jobs` system; a Nest app's `main.ts` / `worker.ts` pass theirs.
 */
export const SUBSYSTEM_SETTINGS_BY_WIRING: Readonly<Record<TargetWiring, Readonly<Record<string, readonly Declared[]>>>> = {
	nest: {},
	'pattern-stack': {
		jobs: [
			{
				group: 'jobs',
				key: 'worker',
				env: JOBS_WORKER_ENV,
				secret: false,
				default: 'true',
				format: 'boolean',
				description: "Whether this process runs the jobs executor's loop (false in a process that only starts runs).",
			},
		],
	},
};

/** `salesforce` → `SALESFORCE`; `google-workspace` → `GOOGLE_WORKSPACE`. */
function constantCase(s: string): string {
	return s.replace(/-/g, '_').toUpperCase();
}

/** A provider's settings group: its slug, camelCased (`google-workspace` → `googleWorkspace`). */
export function providerSettingsGroup(slug: string): string {
	return camelCase(slug.replace(/-/g, '_'));
}

/** A provider's settings: `client.base_url`, then its YAML's `settings:` (an entry overrides `base_url`). */
export function providerSettings(provider: LoadedProvider, cwd?: string): ProjectSetting[] {
	const def = provider.definition;
	// A planned provider is a catalog stub: nothing is built from it, so it needs nothing at startup.
	if (!isActiveProvider(def)) return [];
	const group = providerSettingsGroup(def.slug);
	const file = cwd ? path.relative(cwd, provider.filePath) : provider.filePath;
	const owner = { kind: 'provider' as const, name: def.slug };
	const declared = new Map<string, ProjectSetting>();
	{
		declared.set('base_url', {
			group,
			key: PROVIDER_BASE_URL_KEY,
			env: `${constantCase(def.slug)}_BASE_URL`,
			secret: false,
			default: def.client.base_url,
			format: 'url',
			description: `The ${def.display_name ?? def.slug} API's base URL (the YAML's client.base_url).`,
			owner,
			source: `${file}: client.base_url`,
		});
	}
	for (const [name, s] of Object.entries(def.settings ?? {})) {
		const prior = declared.get(name);
		declared.set(name, {
			group,
			key: camelCase(name),
			env: s.env ?? `${constantCase(def.slug)}_${name.toUpperCase()}`,
			secret: s.secret ?? false,
			...(s.default !== undefined ? { default: s.default } : prior?.default !== undefined && !s.secret ? { default: prior.default } : {}),
			format: prior?.format ?? 'string',
			description: s.description ?? prior?.description ?? `${def.display_name ?? def.slug}: ${name.replace(/_/g, ' ')}.`,
			owner,
			source: `${file}: settings.${name}`,
		});
	}
	return [...declared.values()];
}

/**
 * The subsystem settings a project's config adds (included when the subsystem is installed): jobs' model providers
 * and spend ceiling, from `jobs.providers` (J-3 §1.7). A subsystem with settings from its config is one row here.
 */
const SUBSYSTEM_SETTINGS_FROM_CONFIG: Readonly<Record<string, (input: DeriveProjectSettingsInput) => readonly Declared[]>> = {
	jobs: (input) => jobsAgentSettings(input.jobsProviders ?? []),
};

export interface DeriveProjectSettingsInput {
	/** The loaded provider YAMLs (active and planned; a planned one has no settings). */
	providers: readonly LoadedProvider[];
	/** The installed subsystems' names (`subsystems.install`, or detected). */
	installedSubsystems: readonly string[];
	/** For provenance paths. */
	cwd?: string;
	/** The project's `target.wiring`: a subsystem setting read under one wiring only is listed under that one. */
	wiring?: TargetWiring;
	/** The pattern-stack target's `http` (H-1b): its layer's settings (`HTTP_LAYERS`, the port) are included. */
	http?: TargetHttp;
	/** The project serves feeds (SYNC-2): an entity syncs, and the target has routes. Their settings are included. */
	feeds?: boolean;
	/** `jobs.providers` (J-3 §1.7): each model provider's rate, and the spend ceiling, join the jobs subsystem's settings. */
	jobsProviders?: readonly string[];
}

/**
 * Every setting the project needs, in a stable order: the project's, each installed subsystem's, then each provider's
 * (by slug). Throws when two settings would share a `group.key` or an env var, naming both.
 */
export function deriveProjectSettings(input: DeriveProjectSettingsInput): ProjectSetting[] {
	const out: ProjectSetting[] = PROJECT_SETTINGS.map((s) => ({ ...s, owner: { kind: 'project', name: 'project' }, source: TABLE }));
	for (const s of (input.http ? rowFor('target.http', HTTP_LAYERS, input.http)?.settings : undefined) ?? []) {
		out.push({ ...s, secret: false, owner: { kind: 'project', name: 'project' }, source: `src/targets/http (codegen): ${input.http}` });
	}
	if (input.feeds) {
		for (const s of SYNC_SETTINGS) out.push({ ...s, owner: { kind: 'project', name: 'project' }, source: `${TABLE}: sync` });
		for (const s of (input.http ? rowFor('target.http', SYNC_LAYERS, input.http)?.settings : undefined) ?? []) {
			out.push({ ...s, secret: false, owner: { kind: 'project', name: 'project' }, source: `src/targets/sync (codegen): ${input.http}` });
		}
	}
	const byWiring = rowFor('target.wiring', SUBSYSTEM_SETTINGS_BY_WIRING, input.wiring ?? 'nest');
	const names = [...Object.keys(SUBSYSTEM_SETTINGS), ...Object.keys(byWiring), ...Object.keys(SUBSYSTEM_SETTINGS_FROM_CONFIG)];
	for (const name of [...new Set(names)].sort()) {
		if (!input.installedSubsystems.includes(name)) continue;
		const fromConfig = SUBSYSTEM_SETTINGS_FROM_CONFIG[name]?.(input) ?? [];
		for (const s of [...(SUBSYSTEM_SETTINGS[name] ?? []), ...(byWiring[name] ?? []), ...fromConfig]) {
			out.push({ ...s, owner: { kind: 'subsystem', name }, source: `${TABLE}: ${name}` });
		}
	}
	const reserved = new Set(out.map((s) => s.group));
	for (const p of [...input.providers].sort((a, b) => a.definition.slug.localeCompare(b.definition.slug))) {
		const group = providerSettingsGroup(p.definition.slug);
		if (reserved.has(group)) {
			throw new Error(
				`[codegen] settings: provider '${p.definition.slug}' would be the settings group '${group}', which ` +
					`${out.find((s) => s.group === group)!.owner.name} already uses; rename the provider`,
			);
		}
		out.push(...providerSettings(p, input.cwd));
	}
	const byKey = new Map<string, ProjectSetting>();
	const byEnv = new Map<string, ProjectSetting>();
	for (const s of out) {
		const k = `${s.group}.${s.key}`;
		const other = byKey.get(k) ?? byEnv.get(s.env);
		if (other) {
			throw new Error(
				`[codegen] settings: ${s.source} and ${other.source} are both ` +
					`${byKey.has(k) ? `'${k}'` : `read from ${s.env}`}; rename one`,
			);
		}
		byKey.set(k, s);
		byEnv.set(s.env, s);
	}
	return out;
}

/** The settings grouped as `settings.ts`'s `SETTINGS` prints them: group → key → setting. */
export function settingsByGroup(settings: readonly ProjectSetting[]): Map<string, ProjectSetting[]> {
	const groups = new Map<string, ProjectSetting[]>();
	for (const s of settings) {
		const list = groups.get(s.group) ?? [];
		list.push(s);
		groups.set(s.group, list);
	}
	return groups;
}
