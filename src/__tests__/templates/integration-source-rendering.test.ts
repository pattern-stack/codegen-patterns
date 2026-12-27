/**
 * ADR-033.1 c — Provider-keyed integration-source module emission.
 *
 * Verifies the rendered <entity>-integration-source.module.ts:
 *   1. Emits a single module per entity, regardless of provider count.
 *   2. Exports exactly <ENTITY>_POLL_FETCH_REGISTRY and <ENTITY>_CHANGE_SOURCES
 *      (plus the module class). <ENTITY>_DETECTION_CONFIGS stays internal.
 *   3. Provider keys appear as data only — the configs map and never as
 *      generated TS symbols.
 *   4. Iterates `Object.entries` once for both single- and multi-provider
 *      cases — no `isMultiProvider` branch.
 *   5. Typechecks against the runtime types (buildChangeSource,
 *      IChangeSource<T>, PollFetchCallback<T>) under the same strict
 *      tsconfig the smoke test uses.
 */

import { describe, it, expect } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import ejs from 'ejs';

import { tscGateErrors } from '../../../test/smoke/_consumer-errors';
import { runPinned } from '../_pinned-tools';

const TEMPLATE_PATH = resolve(
  import.meta.dir,
  '../../../templates/entity/new/backend/integration-source.ejs.t',
);
const REPO_ROOT = resolve(import.meta.dir, '../../..');
const RUNTIME_INTEGRATION_DIR = join(REPO_ROOT, 'runtime/subsystems/integration');

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return source;
  return lines.slice(end + 1).join('\n');
}

function renderModule(detectionBlock: Record<string, unknown>): string {
  const body = extractBody(readFileSync(TEMPLATE_PATH, 'utf8'));
  return ejs.render(body, {
    entityName: 'opportunity',
    entityFileStem: 'opportunity',
    classNames: { entity: 'Opportunity' },
    hasDetection: Object.keys(detectionBlock).length > 0,
    detectionConfigsLiteral: JSON.stringify(detectionBlock, null, 2),
    imports: { integrationSourceToEntity: './opportunity.entity' },
    generatedBanner: '// @generated',
    integrationSubsystemImport: '@shared/subsystems/integration',
  });
}

const TWO_PROVIDERS = {
  'hubspot-crm': {
    mode: 'poll',
    poll: { cursor: { kind: 'timestamp', field: 'hs_lastmodifieddate' } },
    mapping: [{ source: 'dealname', target: 'name' }],
    filters: [],
  },
  'salesforce-crm': {
    mode: 'poll',
    poll: { cursor: { kind: 'systemModstamp', field: 'SystemModstamp' } },
    mapping: [{ source: 'Name', target: 'name' }],
    filters: [],
  },
};

describe('integration-source.ejs.t (ADR-033.1 c)', () => {
  it('emits exactly two exported runtime symbols + the module class', () => {
    const out = renderModule(TWO_PROVIDERS);
    expect(out).toMatch(/export const OPPORTUNITY_POLL_FETCH_REGISTRY = globalThis.Symbol\('OPPORTUNITY_POLL_FETCH_REGISTRY'\);/);
    expect(out).toMatch(/export const OPPORTUNITY_CHANGE_SOURCES = globalThis.Symbol\('OPPORTUNITY_CHANGE_SOURCES'\);/);
    expect(out).toMatch(/export class OpportunityIntegrationSourceModule \{\}/);
    // <ENTITY>_DETECTION_CONFIGS is module-internal; not exported.
    expect(out).not.toMatch(/export const OPPORTUNITY_DETECTION_CONFIGS/);
  });

  it('returns ReadonlyMap (not Map) and uses globalThis.Object.entries — no isMultiProvider branch', () => {
    const out = renderModule(TWO_PROVIDERS);
    expect(out).toContain('ReadonlyMap<string, IChangeSource<Opportunity>>');
    expect(out).toContain('globalThis.Object.entries(OPPORTUNITY_DETECTION_CONFIGS)');
    expect(out).not.toMatch(/isMultiProvider/);
  });

  it('preserves YAML insertion order in the configs map', () => {
    const out = renderModule(TWO_PROVIDERS);
    const hubspotIdx = out.indexOf('"hubspot-crm"');
    const salesforceIdx = out.indexOf('"salesforce-crm"');
    expect(hubspotIdx).toBeGreaterThan(-1);
    expect(salesforceIdx).toBeGreaterThan(hubspotIdx);
  });

  it('emits one module for the single-provider case (same template path)', () => {
    const out = renderModule({ 'hubspot-crm': TWO_PROVIDERS['hubspot-crm'] });
    expect(out).toContain('"hubspot-crm"');
    expect(out).not.toContain('"salesforce-crm"');
    expect(out).toMatch(/export class OpportunityIntegrationSourceModule \{\}/);
  });

  it('typechecks the rendered module against runtime integration types under strict + noUncheckedIndexedAccess', () => {
    // The real path: tsc prints locations relative to it, and one through macOS's `/var` link reads as outside the project.
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'integration-source-typecheck-'));
    try {
      // Against the runtime itself, not a copy of part of it: a copy that lacks a file it imports reports nothing but that.
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
      writeFileSync(
        join(dir, 'opportunity.entity.ts'),
        'export interface Opportunity { id: string; }\n',
        'utf8',
      );

      // Render + write the module under test.
      writeFileSync(
        join(dir, 'opportunity-integration-source.module.ts'),
        renderModule(TWO_PROVIDERS),
        'utf8',
      );

      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'es2022',
              module: 'esnext',
              moduleResolution: 'bundler',
              strict: true,
              skipLibCheck: true,
              noEmit: true,
              noUncheckedIndexedAccess: true,
              experimentalDecorators: true,
              emitDecoratorMetadata: true,
              types: ['node'],
              paths: {
                '@shared/subsystems/integration': [join(RUNTIME_INTEGRATION_DIR, 'index.ts')],
              },
            },
            include: ['*.ts'],
          },
          null,
          2,
        ),
        'utf8',
      );

      expect(tscGateErrors(runPinned('tsc', ['--noEmit', '-p', dir], { cwd: dir }), dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
