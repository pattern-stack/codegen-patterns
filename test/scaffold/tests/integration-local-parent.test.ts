/**
 * An Integrated entity under a parent that is not integrated, against real Postgres
 * (docs/specs/integration-local-parent-keys.md).
 *
 * `smart_light` is `pattern: Integrated` and belongs_to `household`, a `pattern: Base` entity whose table has no
 * `provider` / `external_id`. Before the fix its generated config resolved `household` on those columns, so every
 * write threw. Now the write carries `householdId`, the parent's local id, as given (`integrationConfig.localFks`).
 *
 * The repository under test extends the REAL `IntegratedEntityRepository` and takes `behaviors`, `scopeEnforcement`
 * and `integrationConfig` from the GENERATED `SmartLightRepository`, so what runs is what codegen emitted (as
 * tenancy-column.test.ts does).
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let constraintViolationOf: any;
let households: any;
let repo: any;
let emitted: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { IntegratedEntityRepository } = await import(
    '@gen/runtime/base-classes/integrated-entity-repository'
  );
  ({ constraintViolationOf } = await import('@gen/runtime/db-constraint-errors'));
  const schema = await import('../schema');
  households = schema.households;
  const { SmartLightRepository } = await import('@gen/modules/smart-lights/smart-light.repository');
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));

  emitted = new (SmartLightRepository as any)(getTestDb() as any);

  class SmartLightRealRepository extends (IntegratedEntityRepository as any) {
    readonly table = schema.smart_lights;
    protected readonly behaviors = emitted.behaviors;
    protected readonly scopeEnforcement = emitted.scopeEnforcement;
    protected readonly integrationConfig = emitted.integrationConfig;
  }
  repo = new SmartLightRealRepository(getTestDb() as any);
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const aHousehold = async (name: string): Promise<string> => {
  const [row] = await getTestDb().insert(households).values({ name }).returning();
  return row.id;
};

d('an Integrated entity under a parent that is not integrated', () => {
  test('the generated config writes the household as its local id, with no resolver', () => {
    expect(emitted.integrationConfig.fkResolvers).toEqual([]);
    expect(emitted.integrationConfig.localFks).toEqual([{ column: 'householdId', strict: true }]);
  });

  test('a write carrying the local id is stored, and a second run updates in place', async () => {
    const home = await aHousehold('home');
    const first = await repo.integrationUpsertOne(
      { externalId: 'light.kitchen', name: 'Kitchen', householdId: home },
      'home_assistant',
    );
    expect(first.householdId).toBe(home);

    const second = await repo.integrationUpsertOne(
      { externalId: 'light.kitchen', name: 'Kitchen ceiling', householdId: home },
      'home_assistant',
    );
    expect(second.id).toBe(first.id);
    expect(second.name).toBe('Kitchen ceiling');
    expect(second.householdId).toBe(home);
  });

  test('a write without the local id is refused, naming the column and why', async () => {
    await expect(
      repo.integrationUpsertOne({ externalId: 'light.hall', name: 'Hall' }, 'home_assistant'),
    ).rejects.toThrow("'householdId' is required — its parent is not integrated");
  });

  test('a local id that names no household is a foreign-key violation', async () => {
    let err: unknown = null;
    try {
      await repo.integrationUpsertOne(
        { externalId: 'light.porch', name: 'Porch', householdId: '33333333-3333-4333-8333-333333333333' },
        'home_assistant',
      );
    } catch (e) {
      err = e;
    }
    expect(constraintViolationOf(err)?.code).toBe('foreign_key_violation');
  });
});
