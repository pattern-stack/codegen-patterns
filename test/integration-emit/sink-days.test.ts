/**
 * The emitted sink, run (DATE-1): a day the vendor repeats is not a change, and a moment given for a day fails that item,
 * naming the field, before anything is written. `runtime: vendored`, with the two imports pointed at this checkout's
 * runtime and at a repository that records what it was given.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DeepEqualDiffer } from '../../runtime/subsystems/integration/deep-equal.differ';
import { emitFixture } from './_emit';

const emitted = emitFixture('vendored');
/** In the checkout, so the emitted file's runtime resolves `zod` from here. */
const tmpBase = resolve(import.meta.dir, '../tmp');
mkdirSync(tmpBase, { recursive: true });
const dir = mkdtempSync(join(tmpBase, 'sink-days-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(resolve(emitted.integrationsRoot, '../..'), { recursive: true, force: true });
});

const [file] = [...new Bun.Glob('**/opportunity.sink.generated.ts').scanSync({ cwd: emitted.integrationsRoot, absolute: true })];
const source = readFileSync(file!, 'utf-8');
writeFileSync(join(dir, 'repository.ts'), 'export class OpportunityRepository {}\n');
writeFileSync(
  join(dir, 'sink.ts'),
  source
    .replaceAll("'@shared/subsystems/integration'", `'${resolve(import.meta.dir, '../../runtime/subsystems/integration/core')}'`)
    .replace(/'[^']*opportunity\.repository'/, "'./repository'"),
);
const sinks = await import(join(dir, 'sink.ts'));

function sinkOver(stored: Record<string, unknown>) {
  const written: unknown[] = [];
  const repo = {
    findByExternalIdProjected: async () => ({ record: stored, deleted: null }),
    integrationUpsertOne: async (write: unknown) => {
      written.push(write);
      return { id: 'row' };
    },
  };
  class Sink extends sinks.OpportunitySinkBase {
    protected toCanonicalView = sinks.defaultOpportunityToCanonicalView;
    protected buildWrite = sinks.defaultOpportunityBuildWrite;
  }
  return { sink: new (Sink as new (repo: unknown, provider: string) => InstanceType<typeof Sink>)(repo, 'salesforce'), written };
}

const record = (closeDate: unknown) => ({ externalId: 'x1', name: 'Renewal', amount: '10', closeDate });

describe('a day through the emitted sink', () => {
  it('a day the vendor repeats is not a change', async () => {
    const { sink } = sinkOver({ id: 'row', ...record('2027-03-12') });
    const stored = (await sink.findByExternalId('u', 'x1'))!.record as Record<string, unknown>;
    const incoming = record('2027-03-12');
    expect(new DeepEqualDiffer<Record<string, unknown>>().diff(stored, incoming, sinks.defaultOpportunityCompares)).toBe('noop');
  });

  it('a day is written; no day is written as none', async () => {
    const { sink, written } = sinkOver({});
    await sink.upsertByExternalId('u', record('2027-03-12'), 'salesforce');
    await sink.upsertByExternalId('u', record(null), 'salesforce');
    expect(written).toEqual([expect.objectContaining({ closeDate: '2027-03-12' }), expect.objectContaining({ closeDate: null })]);
  });

  it('a moment given for a day fails that item, says which field, and writes nothing', async () => {
    const { sink, written } = sinkOver({});
    for (const sent of ['2027-03-12T00:00:00.000Z', new Date('2027-03-12T00:00:00.000Z')]) {
      await expect(sink.upsertByExternalId('u', record(sent), 'salesforce')).rejects.toThrow(
        `'closeDate' holds no day: expected a day, as 2027-03-12`,
      );
    }
    expect(written).toEqual([]);
  });

  it("the refused value is a customer's, and a run's log gets the message: it is not in it", async () => {
    const { sink } = sinkOver({});
    const refused = await sink.upsertByExternalId('u', record('MARKED-VALUE'), 'salesforce').then(
      () => new Error('accepted'),
      (error: Error) => error,
    );
    expect(refused.message).toContain("'closeDate'");
    expect(refused.message).not.toContain('MARKED-VALUE');
  });
});
