/**
 * The calendar guide, `consumer-skills/integration/calendar.md` (SYNC-DELETE-1), held to the code: the entity it shows is
 * the one the scaffold generates and runs on Postgres (`test/scaffold/tests/sync-calendar.test.ts`, which also runs the
 * source), and the source compiles against the runtime.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

import { guideEntity, guideSource } from '../../../test/_calendar-guide';

const ROOT = path.resolve(import.meta.dir, '../../..');

describe("the calendar guide's page", () => {
  it('shows the entity the scaffold runs, but for the name of the provider', () => {
    const page = parse(guideEntity());
    const copy = parse(fs.readFileSync(path.join(ROOT, 'test/scaffold/entities/calendar-event-scaffold.yaml'), 'utf8'));
    const { providers, ...integration } = page.integration;
    expect({ ...page, integration: { ...integration, providers: { helpdesk: providers.google } } }).toEqual(copy);
  });

  it('shows a source that compiles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-page-'));
    try {
      fs.writeFileSync(path.join(dir, 'source.ts'), guideSource());
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          extends: path.join(ROOT, 'tsconfig.build.json'),
          compilerOptions: {
            noEmit: true,
            rootDir: '/',
            typeRoots: [path.join(ROOT, 'node_modules/@types')],
            paths: { '@shared/subsystems/integration/core': [path.join(ROOT, 'runtime/subsystems/integration/core.ts')] },
          },
          include: [path.join(dir, 'source.ts')],
          exclude: [],
        }),
      );
      const run = spawnSync(path.join(ROOT, 'node_modules/.bin/tsc'), ['-p', path.join(dir, 'tsconfig.json')], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(run.stdout).toBe('');
      expect(run.status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
