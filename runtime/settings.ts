/**
 * Settings, loaded and checked once (SET-1). Framework-free: nothing here imports Nest.
 *
 * A project's settings are declared once, in the YAML (a provider's `settings:`, a subsystem's own), and codegen writes
 * them as data: `<generated>/settings.ts`'s `SETTINGS`, a {@link SettingsSpec}. {@link loadSettings} reads every value
 * through one {@link SettingsSource}, checks them with one Zod schema, and throws once, naming every value that is
 * missing or malformed. The generated `settings` system calls it, so a pattern-stack app fails at compose with the
 * whole list, not at the first part that needs one.
 *
 * A source is the seam for where values come from: the environment today ({@link processEnvSource}), a `.env` file
 * ({@link dotEnvFileSource}, what `codegen project settings` also reads), later a sops-decrypted file or a committed
 * config file. A source is asked for a setting by its whole reference (`group`, `key`, `env`), so a file keyed by
 * `group.key` is a source too, not a second kind of setting. Sources compose with {@link layered}: the first that has
 * a value wins.
 */
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';

import { hostsProblem, listenAddressProblem, originsProblem } from './http/origin';
import { electricSecretProblem, serverAddressProblem } from './sync/setting-checks';

/** How a setting's value is checked: the one list (codegen's derived settings read the type too). */
export const SETTING_FORMATS = ['string', 'url', 'boolean', 'port', 'number', 'server-address', 'origins', 'hosts', 'listen-address'] as const;
export type SettingFormat = (typeof SETTING_FORMATS)[number];

/** A check by a rule of its own, which says what is wrong without the value. */
const heldTo = (problemOf: (value: string) => string | null) => () =>
  z.string().superRefine((value, ctx) => {
    const problem = problemOf(value);
    if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
  });

/** Each format's check, one row each: a new format is a compile error here until it has one. */
export const SETTING_FORMAT_SCHEMAS: Readonly<Record<SettingFormat, () => z.ZodType<string>>> = {
  string: () => z.string().min(1),
  url: () => z.string().url(),
  boolean: () => z.enum(['true', 'false'], { error: 'expected true or false' }),
  // H-1b: a TCP port a server listens on.
  port: () =>
    z.string().refine((v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535, { error: 'expected a port, 1 to 65535' }),
  // J-3: a positive number (a rate, a dollar ceiling).
  number: () => z.string().refine((v) => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0, { error: 'expected a positive number' }),
  // SYNC-2: the address of a server this app asks; and the pages on other origins that may ask this one.
  'server-address': heldTo(serverAddressProblem),
  origins: heldTo(originsProblem),
  // The names this app's requests arrive with, and the address it listens on.
  hosts: heldTo(hostsProblem),
  'listen-address': heldTo(listenAddressProblem),
};

/** One setting: the env var it is read from, whether it is a secret, its default, and what it is for. */
export interface SettingSpec {
  readonly env: string;
  readonly secret: boolean;
  /** Used when the source has no value. None ⇒ required, unless `optional`. */
  readonly default?: string;
  /** The app runs without it: unset, it loads as `undefined`, and what reads it decides what that means. */
  readonly optional?: true;
  /** `url` values are checked as absolute URLs; `boolean` values are `true` or `false` (the value stays a string). */
  readonly format?: SettingFormat;
  readonly description?: string;
}

/** Every setting, by group (`salesforce`, `database`) then key (`clientId`). */
export type SettingsSpec = { readonly [group: string]: { readonly [key: string]: SettingSpec } };

/** The typed settings a spec describes: every value a string, or `undefined` for an optional one that is unset. */
export type SettingsOf<S extends SettingsSpec> = {
  readonly [G in keyof S]: { readonly [K in keyof S[G]]: S[G][K] extends { readonly optional: true } ? string | undefined : string };
};

/** The setting a source is asked for. An env source reads `env`; a config file keyed by setting reads `group.key`. */
export interface SettingRef {
  readonly group: string;
  readonly key: string;
  readonly env: string;
}

/** Where values come from: the setting's value, or undefined. */
export type SettingsSource = (setting: SettingRef) => string | undefined;

/** The process environment. An empty value counts as unset. */
export const processEnvSource: SettingsSource = ({ env }) => {
  const value = typeof process === 'undefined' ? undefined : process.env[env];
  return value === '' ? undefined : value;
};

/** A source that reads nothing. */
export const emptySource: SettingsSource = () => undefined;

/**
 * A `.env` file: `KEY=value` lines, `#` comments, an optional `export `, and single- or double-quoted values. A missing
 * file reads as empty. Read once, when the source is made.
 */
export function dotEnvFileSource(file: string): SettingsSource {
  const values = existsSync(file) ? parseDotEnv(readFileSync(file, 'utf8')) : new globalThis.Map<string, string>();
  return ({ env }) => values.get(env);
}

export function parseDotEnv(text: string): globalThis.Map<string, string> {
  const values = new globalThis.Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const rest = match[2]!;
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(rest);
    const value = quoted ? quoted[2]! : rest.replace(/\s+#.*$/, '');
    if (value !== '') values.set(match[1]!, value);
  }
  return values;
}

/**
 * A project's source, the one the generated `settings` system and `codegen project settings` both read: the
 * environment, then `<dir>/.env`, then `<dir>/.env.config` (where the auth install writes its key). So a value the
 * check counts as set is one the app finds, on Node as on Bun.
 */
export function projectSource(dir: string = typeof process === 'undefined' ? '.' : process.cwd()): SettingsSource {
  return layered(processEnvSource, dotEnvFileSource(`${dir}/.env`), dotEnvFileSource(`${dir}/.env.config`));
}

/** The first source with a value wins. */
export function layered(...sources: SettingsSource[]): SettingsSource {
  return (setting) => {
    for (const source of sources) {
      const value = source(setting);
      if (value !== undefined) return value;
    }
    return undefined;
  };
}

/** One value that failed to load. */
export interface SettingProblem {
  readonly group: string;
  readonly key: string;
  readonly env: string;
  readonly problem: 'missing' | 'invalid';
  readonly message: string;
}

/** Every setting that failed, in one error. */
export class SettingsError extends Error {
  constructor(readonly problems: readonly SettingProblem[]) {
    super(
      `${problems.length} setting${problems.length === 1 ? '' : 's'} could not be loaded:\n` +
        problems.map((p) => `  - ${p.env} (${p.group}.${p.key}): ${p.message}`).join('\n') +
        '\nSet them in the environment, or the project\'s .env or .env.config (`codegen project settings` lists every one).',
    );
    this.name = 'SettingsError';
  }
}

/** A spec's check: its format's row (`string` when it names none). */
function schemaFor(spec: Pick<SettingSpec, 'format'>): z.ZodType<string> {
  return SETTING_FORMAT_SCHEMAS[spec.format ?? 'string']();
}

/** Why `raw` is not a valid value for `spec`, or null (the one rule {@link loadSettings} and the check apply). */
export function settingValueProblem(spec: Pick<SettingSpec, 'format'>, raw: string): string | null {
  const parsed = schemaFor(spec).safeParse(raw);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? 'invalid');
}

/** What is wrong with a group's settings taken together, beside each one's own check, and the key it is said on. Null: nothing. */
export type GroupRule = { readonly on: string; readonly problemOf: (values: { readonly [key: string]: string | undefined }) => string | null };

/** The groups with such a rule. {@link loadSettings} holds them at startup, and `codegen project settings --check` before it. */
export const GROUP_RULES: { readonly [group: string]: GroupRule } = {
  sync: { on: 'electricSecret', problemOf: electricSecretProblem },
};

/**
 * Read and check every setting of `spec` through `source`: one Zod schema over them all. Throws a
 * {@link SettingsError} naming each missing or malformed value; never stops at the first.
 */
export function loadSettings<S extends SettingsSpec>(spec: S, source: SettingsSource = projectSource()): SettingsOf<S> {
  const problems: SettingProblem[] = [];
  const out: { [group: string]: { [key: string]: string | undefined } } = {};
  for (const [group, settings] of globalThis.Object.entries(spec)) {
    out[group] = {};
    for (const [key, setting] of globalThis.Object.entries(settings)) {
      const raw = source({ group, key, env: setting.env }) ?? setting.default;
      if (raw === undefined && setting.optional) {
        out[group]![key] = undefined;
        continue;
      }
      if (raw === undefined) {
        problems.push({ group, key, env: setting.env, problem: 'missing', message: 'not set' });
        continue;
      }
      const problem = settingValueProblem(setting, raw);
      if (problem) {
        problems.push({ group, key, env: setting.env, problem: 'invalid', message: setting.secret ? problem : `${problem} (got '${raw}')` });
        continue;
      }
      out[group]![key] = raw;
    }
    const rule = globalThis.Object.hasOwn(GROUP_RULES, group) ? GROUP_RULES[group]! : undefined;
    const said = rule && settings[rule.on];
    const problem = said ? rule.problemOf(out[group]!) : null;
    if (problem !== null) problems.push({ group, key: rule!.on, env: said!.env, problem: out[group]![rule!.on] === undefined ? 'missing' : 'invalid', message: problem });
  }
  if (problems.length > 0) throw new SettingsError(problems);
  return out as SettingsOf<S>;
}
