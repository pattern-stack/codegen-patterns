/**
 * The project's settings as the CLI reads them (SET-1): the derivation over this project's provider YAMLs and installed
 * subsystems, the `.env.example` it writes, and each setting's status for `codegen project settings`.
 */

import { writeRecorded } from '../../utils/written-files.js';
import fs from 'node:fs';
import path from 'node:path';

import type { Context } from './context.js';
import { projectLayout } from './project-layout.js';
import { isSubsystemInstalled, type SubsystemName } from './subsystem-detect.js';
import { loadProviderSet } from './provider-module-generator.js';
import {
	deriveProjectSettings,
	SUBSYSTEM_SETTINGS,
	SUBSYSTEM_SETTINGS_BY_WIRING,
	type ProjectSetting,
} from '../../derived/settings/index.js';
import { envExampleContent } from '../../emitters/settings/emit-settings.js';
import { generating, isCodegenBanner } from '../../utils/generated-file.js';
import { configOrDefaults } from '../../config/project-config.js';
import { targetApp } from '../../targets/apps.js';
import { GROUP_RULES, projectSource, settingValueProblem, type SettingsSource } from '../../../runtime/settings.js';
import { syncLayerOf } from './sync-layer.js';
import { printWarning } from '../ui/output.js';

/** The installed subsystems that declare settings: `isSubsystemInstalled`'s one rule, as the composition reads it. */
function installedWithSettings(ctx: Context): string[] {
	// Every subsystem that declares a setting: under any wiring (SUBSYSTEM_SETTINGS), or under one (J-1: jobs' worker flag).
	const names = [
		...new Set([...Object.keys(SUBSYSTEM_SETTINGS), ...Object.values(SUBSYSTEM_SETTINGS_BY_WIRING).flatMap((t) => Object.keys(t))]),
	];
	return names.filter((n) => isSubsystemInstalled(ctx, n as SubsystemName));
}

/**
 * Every setting the project needs, from its YAML. A provider YAML that fails to load is refused here (as the composition
 * does), not dropped: a setting it declares must not vanish from the list.
 */
export function projectSettings(ctx: Context): ProjectSetting[] {
	const layout = projectLayout(ctx.cwd, ctx.config);
	const providers = loadProviderSet({ providersDir: layout.providers, entitySurfaces: new Set(), skipImportCheck: true });
	const failures = providers.loadFailures;
	if (failures.length > 0) {
		throw new Error(
			`[codegen] definitions/providers: ${failures.map((f) => `${f.error} (${path.relative(ctx.cwd, f.filePath)})`).join('; ')}`,
		);
	}
	return deriveProjectSettings({
		providers: providers.loaded,
		installedSubsystems: installedWithSettings(ctx),
		cwd: ctx.cwd,
		wiring: targetApp(configOrDefaults(ctx.config).target).wiring,
		// H-1b: the HTTP layer's settings (the port), from its row; Nest's and `none`'s have none.
		http: targetApp(configOrDefaults(ctx.config).target).http,
		// J-3 §1.7: each model provider's rate and the spend ceiling, when the project lists its providers.
		jobsProviders: ctx.config?.jobs?.providers ?? [],
		// SYNC-2: the feeds', when the project serves any.
		feeds: syncLayerOf(ctx) !== null,
	});
}

/** Where `.env.example` goes: beside `codegen.config.yaml`. */
export function envExamplePath(ctx: Context): string {
	return path.join(ctx.cwd, '.env.example');
}

/**
 * Write `.env.example` from the settings, when it changed. A `.env.example` codegen didn't write (no banner) is the
 * project's: left as it is, with a warning, so a curated one is never replaced. Returns the file it wrote (or, on a dry
 * run, would write), and null for the project's own.
 */
export function writeEnvExample(
	ctx: Context,
	settings: readonly ProjectSetting[],
	{ dryRun = false }: { dryRun?: boolean } = {},
): string | null {
	const file = envExamplePath(ctx);
	const content = envExampleContent(settings);
	const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
	if (text !== null && !isCodegenBanner(text.split('\n', 1)[0] ?? '')) {
		// The real run says so: a dry run's step prints nothing.
		if (!dryRun) {
			printWarning(
				`.env.example is yours (it has no codegen banner), so it was left as it is; ` +
					'`codegen project settings` lists every value the project needs',
			);
		}
		return null;
	}
	if (!dryRun && text !== content) generating(file, () => writeRecorded(file, content));
	return file;
}

/** What `codegen project settings` reads: the project's source, the one the generated `settings` system reads too. */
export function checkSource(ctx: Context): SettingsSource {
	return projectSource(ctx.cwd);
}

/** `unset`: an optional one with no value, which is not a problem. */
export type SettingStatus = 'set' | 'default' | 'unset' | 'missing' | 'invalid';

export interface SettingRow extends ProjectSetting {
	status: SettingStatus;
	/** The value, for a non-secret that is set (never a secret's). */
	value?: string;
	/** Why the value (or the default) would be refused at startup. */
	problem?: string;
}

/** Each setting with its status under `source`: its own check, then its group's, as `loadSettings` applies them at startup. */
export function settingRows(settings: readonly ProjectSetting[], source: SettingsSource): SettingRow[] {
	const rows = settings.map((s): SettingRow => {
		const value = source({ group: s.group, key: s.key, env: s.env });
		const shown = value !== undefined && !s.secret ? { value } : {};
		const raw = value ?? s.default;
		if (raw === undefined) return { ...s, status: s.optional ? ('unset' as const) : ('missing' as const) };
		// The rule `loadSettings` applies at startup, so the check never passes a value compose would refuse.
		const problem = settingValueProblem(s, raw);
		if (problem) return { ...s, status: 'invalid' as const, problem, ...shown };
		return { ...s, status: value !== undefined ? ('set' as const) : ('default' as const), ...shown };
	});
	return rows.map((row) => {
		const rule = GROUP_RULES[row.group];
		if (rule?.on !== row.key) return row;
		const values = rows.filter((r) => r.group === row.group && r.status !== 'invalid').map((r) => [r.key, source(r) ?? r.default] as const);
		const problem = rule.problemOf(Object.fromEntries(values));
		return problem === null ? row : { ...row, status: row.status === 'unset' ? 'missing' : 'invalid', problem };
	});
}
