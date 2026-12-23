/**
 * The ONE loader for `codegen.config.yaml` (CFG-0, #640).
 *
 * Reads, parses and validates the file through `CodegenConfigSchema` — once per
 * file text — for every reader: the CLI context (`src/cli/shared/context.ts`) and
 * the hygen side (`src/config/config-loader.mjs` → `paths.mjs`,
 * `runtime-mode.mjs`, `templates/_shared/entity-naming.mjs`,
 * the entity and junction prompts). Nothing else parses the file.
 *
 * An unknown or removed key, or a value of the wrong shape, is a
 * {@link CodegenConfigError} naming every offending key path and the file —
 * never a warning, never a silent default.
 *
 * Ships in the package's `files` (the templates import it, `.ts` resolved by
 * bun), so it may import only node built-ins, `yaml`, codegen's Zod
 * (`src/schema/zod.ts`) and other shipped modules.
 */

import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { codegenMessages, z } from '../schema/zod.js';
import {
	CodegenConfigSchema,
	type CodegenConfig,
} from '../schema/codegen-config.schema.js';
import { findConfigUpward } from './entities-dir.js';

export type { CodegenConfig };

/**
 * Environment variable the CLI sets for the hygen subprocess, so the prompts
 * read the file the CLI resolved (an explicit `--config` included).
 */
export const CONFIG_PATH_ENV = 'CODEGEN_CONFIG_PATH';

export class CodegenConfigError extends Error {
	/** Clipanion prints `<name>: <message>` without a stack for a `none` meta. */
	readonly clipanion = { type: 'none' as const };

	constructor(
		readonly configPath: string,
		readonly issues: string[],
	) {
		super(
			`${configPath} is not a valid codegen.config.yaml:\n` +
				issues.map((issue) => `  - ${issue}`).join('\n'),
		);
		this.name = 'CodegenConfigError';
	}
}

/** Strip the wrappers that do not change an object's key set. */
function unwrap(schema: z.ZodType): z.ZodType {
	let s = schema;
	for (;;) {
		if (
			s instanceof z.ZodDefault ||
			s instanceof z.ZodPrefault ||
			s instanceof z.ZodOptional ||
			s instanceof z.ZodNullable
		) {
			s = s.unwrap() as z.ZodType;
		} else if (s instanceof z.ZodPipe) s = s.in as z.ZodType;
		else return s;
	}
}

/**
 * The keys an object schema accepts. A union of objects (`target:` once `TARGET_PAIRS` has two rows) accepts the keys
 * of any option, in first-seen order. Anything else has no key set: `[]`.
 */
export function objectSchemaKeys(schema: z.ZodType): string[] {
	const s = unwrap(schema);
	if (s instanceof z.ZodObject) return Object.keys(s.shape);
	if (s instanceof z.ZodUnion) {
		return [...new Set((s.options as readonly z.ZodType[]).flatMap((option) => objectSchemaKeys(option)))];
	}
	return [];
}

/** The keys the schema accepts at `at` (an object path), for the error message. */
function keysAt(at: readonly PropertyKey[]): string[] {
	let s: z.ZodType = unwrap(CodegenConfigSchema);
	for (const segment of at) {
		if (s instanceof z.ZodObject) s = unwrap((s.shape as Record<PropertyKey, z.ZodType>)[segment] ?? z.never());
		else if (s instanceof z.ZodRecord) s = unwrap(s.valueType as z.ZodType);
		else if (s instanceof z.ZodArray) s = unwrap(s.element as z.ZodType);
		else return [];
	}
	return objectSchemaKeys(s);
}

function formatIssues(error: z.ZodError): string[] {
	const out: string[] = [];
	for (const issue of error.issues) {
		const where = issue.path.join('.');
		if (issue.code === 'unrecognized_keys') {
			const expected = keysAt(issue.path);
			const hint = expected.length > 0 ? ` (expected one of: ${expected.join(', ')})` : '';
			for (const key of issue.keys) {
				out.push(`${where ? `${where}.` : ''}${key}: unknown key${hint}`);
			}
		} else {
			out.push(`${where || '(root)'}: ${issue.message}`);
		}
	}
	return out;
}

/**
 * Validate an already-parsed YAML value. An empty file (`null`) is `{}`.
 * Throws {@link CodegenConfigError}.
 */
export function parseCodegenConfig(raw: unknown, configPath: string): CodegenConfig {
	const result = CodegenConfigSchema.safeParse(raw ?? {}, { error: codegenMessages });
	if (!result.success) throw new CodegenConfigError(configPath, formatIssues(result.error));
	return result.data;
}

/**
 * Whether the file itself says the key at `at` (an object path), and not only the schema's default for it. For a message
 * about a default: what a value is comes from the parsed config, never from here.
 */
export function configFileStates(configPath: string, at: readonly string[]): boolean {
	let found: unknown = yaml.parse(fs.readFileSync(configPath, 'utf-8'));
	for (const key of at) {
		if (typeof found !== 'object' || found === null || !Object.hasOwn(found, key)) return false;
		found = (found as Record<string, unknown>)[key];
	}
	return true;
}

/** Parsed configs by path, each with the file text it was parsed from. */
const cache = new Map<string, { text: string; config: CodegenConfig }>();

/**
 * Read + parse + validate the file at `configPath`. The parse is cached per
 * path and reused while the file's text is unchanged — `subsystem install`
 * edits the file and re-reads it in the same process. Throws
 * {@link CodegenConfigError}.
 */
export function loadCodegenConfig(configPath: string): CodegenConfig {
	const abs = path.resolve(configPath);
	const text = fs.readFileSync(abs, 'utf-8');
	const cached = cache.get(abs);
	if (cached && cached.text === text) return cached.config;
	const config = parseCodegenConfigText(text, abs);
	cache.set(abs, { text, config });
	return config;
}

/**
 * The config a file with this text holds: `loadCodegenConfig`'s parse, for `project init`, which knows the text before
 * the file exists. Throws {@link CodegenConfigError}.
 */
export function parseCodegenConfigText(text: string, configPath: string): CodegenConfig {
	let raw: unknown;
	try {
		raw = yaml.parse(text);
	} catch (err) {
		throw new CodegenConfigError(configPath, [`not valid YAML: ${(err as Error).message}`]);
	}
	return parseCodegenConfig(raw, configPath);
}

/**
 * The config file for a project rooted at `cwd`: `$CODEGEN_CONFIG_PATH` when
 * the CLI set it, else the nearest `codegen.config.yaml` walking upward (the
 * CLI's own rule). `null` when there is none.
 */
export function resolveConfigPath(cwd: string = process.cwd()): string | null {
	const fromEnv = process.env[CONFIG_PATH_ENV];
	if (fromEnv) return path.resolve(fromEnv);
	return findConfigUpward(cwd);
}

/**
 * The parsed config for the project at `cwd`, or `null` when it has no
 * `codegen.config.yaml`. Throws {@link CodegenConfigError}.
 */
export function loadProjectConfig(cwd: string = process.cwd()): CodegenConfig | null {
	const configPath = resolveConfigPath(cwd);
	return configPath ? loadCodegenConfig(configPath) : null;
}

/**
 * The config a project with no `codegen.config.yaml` gets: every schema
 * default, `paths.*` resolved (PATH-0, #642). The one fallback every reader
 * uses — no reader carries its own default literal.
 */
export const DEFAULT_CODEGEN_CONFIG: CodegenConfig = Object.freeze(CodegenConfigSchema.parse({}));

/** `config`, or {@link DEFAULT_CODEGEN_CONFIG} when the project has no file. */
export function configOrDefaults(config: CodegenConfig | null | undefined): CodegenConfig {
	return config ?? DEFAULT_CODEGEN_CONFIG;
}
