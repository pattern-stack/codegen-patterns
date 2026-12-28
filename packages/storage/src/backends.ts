import { BadSettingsError } from './errors.ts';
import type { FileStore } from './file-store.ts';

type RawSettings = Readonly<Record<string, unknown>>;

/** A kind of store: how its settings are checked, and how it opens. */
interface Backend<Settings> {
  /** Whether the files are still there when the process has ended. */
  lasting: boolean;
  /** Throws `BadSettingsError` naming the setting, never its value: it may be a secret. */
  check(raw: RawSettings): Settings;
  /** Checks, then opens. What the store needs is imported here, so an app loads only the store it uses. */
  open(raw: RawSettings): Promise<FileStore>;
}

function backend<Settings>(
  lasting: boolean,
  check: (raw: RawSettings) => Settings,
  open: (settings: Settings) => Promise<FileStore>,
): Backend<Settings> {
  return { lasting, check, open: async (raw) => open(check(raw)) };
}

/** Every store there is. A new one is a row here. */
export const STORAGE_BACKENDS = {
  memory: backend(
    false,
    (raw) => {
      onlySettings(raw, []);
      return {};
    },
    async () => (await import('./memory.ts')).memoryStore(),
  ),
  local: backend(
    true,
    (raw) => {
      onlySettings(raw, ['folder']);
      return { folder: requiredText(raw, 'folder') };
    },
    async (settings) => (await import('./local.ts')).localStore(settings),
  ),
  s3: backend(
    true,
    (raw) => {
      onlySettings(raw, ['bucket', 'region', 'endpoint', 'accessKeyId', 'secretAccessKey', 'pathStyle']);
      const { endpoint, pathStyle } = raw;
      if (pathStyle !== undefined && typeof pathStyle !== 'boolean') {
        throw new BadSettingsError("The 's3' store's 'pathStyle' is true or false.");
      }
      return {
        bucket: requiredText(raw, 'bucket'),
        region: requiredText(raw, 'region'),
        accessKeyId: requiredText(raw, 'accessKeyId'),
        secretAccessKey: requiredText(raw, 'secretAccessKey'),
        ...(endpoint === undefined ? {} : { endpoint: requiredText(raw, 'endpoint') }),
        ...(pathStyle === undefined ? {} : { pathStyle }),
      };
    },
    async (settings) => (await import('./s3.ts')).s3Store(settings),
  ),
} satisfies Record<string, Backend<object>>;

export type StorageBackend = keyof typeof STORAGE_BACKENDS;

/** What an app writes down: the store's name, and that store's own settings. */
export type StorageSettings = {
  [Name in StorageBackend]: { backend: Name } & ReturnType<(typeof STORAGE_BACKENDS)[Name]['check']>;
}[StorageBackend];

/** Opens the store the settings name. They are checked here too, because they mostly come from outside the program. */
export async function openStore(settings: StorageSettings): Promise<FileStore> {
  return rowOf(settings.backend).open(settings);
}

function rowOf(name: string): Backend<object> {
  if (!Object.hasOwn(STORAGE_BACKENDS, name)) {
    throw new BadSettingsError(`A store's 'backend' is one of: ${Object.keys(STORAGE_BACKENDS).join(', ')}.`);
  }
  return STORAGE_BACKENDS[name as StorageBackend];
}

function onlySettings(raw: RawSettings, allowed: readonly string[]): void {
  const unknown = Object.keys(raw).filter((name) => name !== 'backend' && !allowed.includes(name));
  if (unknown.length > 0) {
    const has = allowed.length > 0 ? `it has: ${allowed.join(', ')}` : 'it has none';
    throw new BadSettingsError(`The '${raw.backend}' store has no setting '${unknown.join("', '")}'; ${has}.`);
  }
}

function requiredText(raw: RawSettings, name: string): string {
  const value = raw[name];
  if (typeof value !== 'string' || value === '') {
    throw new BadSettingsError(`The '${raw.backend}' store needs the setting '${name}'.`);
  }
  return value;
}
