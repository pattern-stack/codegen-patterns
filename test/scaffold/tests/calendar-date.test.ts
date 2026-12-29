/**
 * DATE-1 — a calendar date is the string `YYYY-MM-DD`, so it is the same day in every zone: written, read plainly,
 * through a relation and by a finder, through the generated repository on real Postgres. A `Date` at midnight UTC is
 * the day before in New York.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { scaffoldDatabaseUrl } from '../harness-env';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

let truncateAll: () => Promise<void>;
let closeDb: () => Promise<void>;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ truncateAll, closeDb } = await import('./setup'));
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

function inZone(zone: string): any {
  const child = spawnSync(process.execPath, [join(import.meta.dir, 'calendar-date.script.ts'), scaffoldDatabaseUrl()], {
    env: { ...process.env, TZ: zone },
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (child.status !== 0) throw new Error(`the script in ${zone} failed:\n${child.stderr}`);
  return JSON.parse(child.stdout.trim().split('\n').at(-1)!);
}

const first = { bookedFor: '2027-03-12', remindOn: '2027-05-04' };

d('a day is the same day in New York and in Berlin (DATE-1)', () => {
  test.each([
    ['America/New_York', 300],
    ['Europe/Berlin', -60],
  ])('in %s', (zone, offset) => {
    const read = inZone(zone);
    // Not UTC, so a day read as a moment would show.
    expect(read.offset).toBe(offset);
    expect(read.created).toEqual(first);
    expect(read.plain).toEqual(first);
    expect(read.related).toEqual(first);
    expect(read.found).toEqual([first]);
    // The second row holds the first one's `remind_on`, and a reference to no row is the key's refusal.
    expect(read.copied).toBe('2027-05-04');
    expect(read.missing).toBe('23503');
    expect(read.stored).toEqual([first, { bookedFor: '2027-03-28', remindOn: '2027-05-04' }]);
  });
});
