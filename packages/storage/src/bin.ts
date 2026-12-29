#!/usr/bin/env node
/** The command `copy`: `copyFiles` for two stores named by their settings files. */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { openStore, STORAGE_BACKENDS, type StorageSettings } from './backends.ts';
import { copyFiles, type CopyAnswer, type CopyNumbers, type CopyOptions, OUTCOME_NAMES, OUTCOMES, saidBy } from './copy.ts';
import { BadOptionError } from './errors.ts';
import { isKey } from './keys.ts';

const USAGE = `pattern-stack-storage copy --from <settings.json> --to <settings.json> [options]

Copies every file from one store to another, reads each back and compares it. Deletes nothing.

  --from, --to <file>   a store's settings: { "backend": "s3", "bucket": …, "secretAccessKey": "\${FILES_SECRET}" }
                        \${NAME} is read from the environment
  --report <file>       writes what is proved there, and goes on from what an earlier run wrote
  --overwrite           writes over a file in the target that differs; without it, it is only told
  --at-once <number>    files at a time, 1 to 64 (8)

Every file that isn't fine is a line on stdout, and the last line is the result; progress is on stderr.
Exit code: 0 when everything is there and the same, 1 when not, 2 when the command is given wrongly.
`;

const PROGRESS_EVERY_MS = 5000;

/** The command can't begin: what it was given is wrong. */
class WrongUse extends Error {}

function argumentsOf(args: string[]) {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    throw new WrongUse(`${(error as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.help) return null;
  if (positionals.join(' ') !== 'copy') throw new WrongUse(`The one command is 'copy'.\n\n${USAGE}`);
  const { from, to, report, overwrite } = values;
  if (!from || !to) throw new WrongUse(`'copy' needs --from and --to.\n\n${USAGE}`);
  const atOnce = values['at-once'];
  if (atOnce !== undefined && !/^\d+$/.test(atOnce)) throw new WrongUse('--at-once is a whole number from 1 to 64.');
  return { from, to, overwrite, ...(report === undefined ? {} : { report }), ...(atOnce === undefined ? {} : { atOnce: Number(atOnce) }) };
}

const parse = (args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      report: { type: 'string' },
      'at-once': { type: 'string' },
      overwrite: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

/** Says nothing of what is in the file: a secret may stand there. Neither does it give the parser's own message, which quotes it. */
async function settingsIn(path: string, option: string): Promise<StorageSettings> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new WrongUse(`The settings file of ${option} can't be read: ${(error as { code?: string }).code ?? 'an unknown error'}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new WrongUse(`The settings file of ${option} is not a JSON object.`);
  }
  const filled = Object.entries(raw).map(([name, value]) => [name, typeof value === 'string' ? fromEnvironment(value, name, option) : value]);
  return Object.fromEntries(filled) as StorageSettings;
}

function fromEnvironment(value: string, setting: string, option: string): string {
  return value.replace(/\$\{([^}]*)\}?/g, (written, name: string) => {
    if (!written.endsWith('}') || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new WrongUse(`The setting '${setting}' of ${option} has a '\${' that isn't followed by a variable's name and '}'.`);
    }
    const found = process.env[name];
    if (!found) throw new WrongUse(`The setting '${setting}' of ${option} needs the environment variable ${name}, which is not set.`);
    return found;
  });
}

async function open(path: string, option: string) {
  const settings = await settingsIn(path, option);
  try {
    const store = await openStore(settings);
    // A copy into it would be proved, and gone a moment later.
    if (!STORAGE_BACKENDS[settings.backend].lasting) {
      throw new WrongUse(`${option} names a '${settings.backend}' store, whose files are gone when this command ends.`);
    }
    return store;
  } catch (error) {
    throw error instanceof WrongUse ? error : new WrongUse(`${option}: ${saidBy(error)}`);
  }
}

const listOf = (numbers: CopyNumbers) => OUTCOME_NAMES.map((name) => `${numbers[name]} ${OUTCOMES[name].says}`).join(', ');

function sizeOf(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  let size = bytes;
  for (; size >= 1000 && unit < units.length - 1; unit++) size /= 1000;
  return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
}

function resultOf({ ok, numbers, stopped }: CopyAnswer): { code: number; line: string } {
  const all = listOf(numbers);
  if (stopped) {
    const store = stopped.store === 'from' ? 'source' : 'target';
    return { code: 1, line: `STOPPED before the end, because of the ${store}: ${stopped.why} Until then: ${all}.` };
  }
  // Wrong settings mostly look like this: a folder that isn't there is an empty store.
  const seen = OUTCOME_NAMES.some((name) => name !== 'onlyInTarget' && numbers[name] > 0);
  if (!seen) return { code: 1, line: `NOTHING TO COPY: the source has no files. Are its settings right? ${all}.` };
  return ok
    ? { code: 0, line: `Everything is there and the same: ${all}.` }
    : { code: 1, line: `NOT everything is there and the same: ${all}.` };
}

/** Somebody else's name can hold anything, a line break or a terminal's commands too. */
const shown = (key: string) =>
  isKey(key) ? key : JSON.stringify(key).replace(/\p{C}/gu, (letter) => `\\u{${letter.codePointAt(0)?.toString(16)}}`);

/** Waits until it is taken, so that a slow reader of very many lines doesn't fill the memory. */
const say = (stream: NodeJS.WriteStream, line: string) => new Promise<void>((done) => stream.write(`${line}\n`, () => done()));

async function main(): Promise<number> {
  const given = argumentsOf(process.argv.slice(2));
  if (!given) {
    await say(process.stdout, USAGE.trimEnd());
    return 0;
  }
  const { from, to, ...others } = given;
  const began = Date.now();
  let soFar: CopyNumbers | null = null;
  const options: CopyOptions = {
    ...others,
    from: await open(from, '--from'),
    to: await open(to, '--to'),
    onProgress: (numbers) => {
      soFar = numbers;
    },
    onFinding: ({ outcome, key, why }) => say(process.stdout, `${OUTCOMES[outcome].says}: ${shown(key)} (${why})`),
  };
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - began) / 1000);
    if (soFar) void say(process.stderr, `${seconds} s: ${listOf(soFar)}; ${sizeOf(soFar.bytesRead)} read`);
  }, PROGRESS_EVERY_MS);
  try {
    const { code, line } = resultOf(await copyFiles(options));
    await say(process.stdout, line);
    return code;
  } finally {
    clearInterval(timer);
  }
}

// Whoever read the lines has gone, as `head` does: there is nobody left to tell.
process.stdout.on('error', () => process.exit(1));

let code: number;
try {
  code = await main();
} catch (error) {
  await say(process.stderr, error instanceof WrongUse ? error.message : saidBy(error));
  code = error instanceof WrongUse || error instanceof BadOptionError ? 2 : 1;
}
// Not by itself: a client may keep a connection open.
process.exit(code);
