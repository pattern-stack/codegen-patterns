/**
 * An Integrated entity under a parent that is not integrated, against real Postgres
 * (docs/specs/integration-local-parent-keys.md).
 *
 * `smart_light` is `pattern: Integrated` and belongs_to `household`, a `pattern: Base` entity whose table has no
 * `provider` / `external_id`. Before the fix its generated config resolved `household` on those columns, so every
 * write threw. Now the write carries `householdId`, the parent's local id, as given (`integrationConfig.localFks`).
 *
 * The repository under test extends the REAL `IntegratedEntityRepository` and takes `behaviors` and
 * `integrationConfig` from the GENERATED `SmartLightRepository`, so what runs is what codegen emitted (as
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
let withRequester: any;
let DeepEqualDiffer: any;
let schema: any;
let households: any;
let repo: any;
let emitted: any;
let beacons: any;
let beaconsEmitted: any;
let scenes: any;
let scenesEmitted: any;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const OWNER = '33333333-3333-4333-8333-333333333333';

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { IntegratedEntityRepository } = await import(
    '@gen/runtime/base-classes/integrated-entity-repository'
  );
  ({ constraintViolationOf } = await import('@gen/runtime/db-constraint-errors'));
  ({ withRequester } = await import('@gen/runtime/base-classes/tenant-context'));
  ({ DeepEqualDiffer } = await import('@gen/runtime/subsystems/integration/deep-equal.differ'));
  schema = await import('../schema');
  households = schema.households;
  const { SmartLightRepository } = await import('@gen/modules/smart-lights/smart-light.repository');
  const { RegionBeaconRepository } = await import('@gen/modules/region-beacons/region-beacon.repository');
  const { LampSceneRepository } = await import('@gen/modules/lamp-scenes/lamp-scene.repository');
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));

  // The generated class's own configuration, run on the REAL base class (its own base is the scaffold's stub).
  const real = (Generated: any, table: unknown) => {
    const generated = new Generated(getTestDb() as any);
    class Real extends (IntegratedEntityRepository as any) {
      readonly table = table;
      protected readonly behaviors = generated.behaviors;
      protected readonly integrationConfig = generated.integrationConfig;
    }
    return { generated, repo: new Real(getTestDb() as any) };
  };
  ({ generated: emitted, repo } = real(SmartLightRepository, schema.smart_lights));
  ({ generated: beaconsEmitted, repo: beacons } = real(RegionBeaconRepository, schema.region_beacons));
  ({ generated: scenesEmitted, repo: scenes } = real(LampSceneRepository, schema.lamp_scenes));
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
    expect(emitted.integrationConfig.localFks).toEqual([
      { column: 'householdId', strict: true },
      { column: 'roomId' },
    ]);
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

d('a local key the change moves or clears', () => {
  test('a second run with another household moves the light', async () => {
    const home = await aHousehold('home');
    const cabin = await aHousehold('cabin');
    const first = await repo.integrationUpsertOne(
      { externalId: 'light.desk', name: 'Desk', householdId: home },
      'home_assistant',
    );
    const moved = await repo.integrationUpsertOne(
      { externalId: 'light.desk', name: 'Desk', householdId: cabin },
      'home_assistant',
    );
    expect(moved.id).toBe(first.id);
    expect(moved.householdId).toBe(cabin);
  });

  test('an explicit null clears a nullable key, and the next diff is empty', async () => {
    const home = await aHousehold('home');
    const [kitchen] = await getTestDb().insert(schema.rooms).values({ name: 'kitchen' }).returning();
    await repo.integrationUpsertOne(
      { externalId: 'light.lamp', name: 'Lamp', householdId: home, roomId: kitchen.id },
      'home_assistant',
    );
    // The light left its room in the provider: the canonical carries `roomId: null`, and the sink writes it.
    const canonical = { externalId: 'light.lamp', name: 'Lamp', householdId: home, roomId: null };
    const cleared = await repo.integrationUpsertOne(canonical, 'home_assistant');
    expect(cleared.roomId).toBeNull();

    const stored = await repo.findByExternalIdProjected('light.lamp', 'home_assistant');
    expect(new DeepEqualDiffer().diff(stored?.record ?? null, canonical, { externalId: 'not_compared', name: 'value', householdId: 'uuid', roomId: 'uuid' })).toBe('noop');
  });

  test('a write that says nothing about the room leaves it alone', async () => {
    const home = await aHousehold('home');
    const [hall] = await getTestDb().insert(schema.rooms).values({ name: 'hall' }).returning();
    await repo.integrationUpsertOne(
      { externalId: 'light.hall', name: 'Hall', householdId: home, roomId: hall.id },
      'home_assistant',
    );
    const renamed = await repo.integrationUpsertOne(
      { externalId: 'light.hall', name: 'Hallway', householdId: home },
      'home_assistant',
    );
    expect(renamed.roomId).toBe(hall.id);
  });
});

d('a tenant-scoped Integrated entity under a parent that is not integrated', () => {
  const asTenant = <T>(fn: () => Promise<T>): Promise<T> =>
    // The region's owner: a region is one user's own, and only somebody who can read it may name it (REF-2).
    withRequester({ userId: OWNER, organizationId: null, tenantId: TENANT_A }, fn);

  test('the write carries the region as its local id, and the row is stamped with the caller\'s tenant', async () => {
    expect(beaconsEmitted.integrationConfig.localFks).toEqual([{ column: 'regionId', strict: true }]);
    const [north] = await getTestDb().insert(schema.regions).values({ name: 'north', tenantId: TENANT_A, userId: OWNER }).returning();
    const beacon = await asTenant(() =>
      beacons.integrationUpsertOne({ externalId: 'beacon-1', name: 'Gate', regionId: north.id }, 'home_assistant'),
    );
    expect(beacon.regionId).toBe(north.id);
    const [row] = await getTestDb().select().from(schema.region_beacons);
    expect(row.tenantId).toBe(TENANT_A);
    expect(row.regionId).toBe(north.id);
  });
});

d('an Integrated entity under a family child whose base is integrated', () => {
  const aDevice = async (kind: 'lamp' | 'plug', externalId: string): Promise<string> => {
    const [device] = await getTestDb()
      .insert(schema.devices)
      .values({ kind, name: externalId, provider: 'home_assistant', externalId })
      .returning();
    if (kind === 'lamp') await getTestDb().insert(schema.lamps).values({ id: device.id });
    return device.id;
  };

  test('the generated resolver looks the lamp up on devices, through lamps', () => {
    const [fk] = scenesEmitted.integrationConfig.fkResolvers;
    expect(fk.lookup).toBe('base');
    expect(fk.ref.table).toBe(schema.devices);
    expect(fk.via).toBe(schema.lamps);
  });

  test("a lamp's external id resolves to the lamp", async () => {
    const lampId = await aDevice('lamp', 'light.reading');
    const scene = await scenes.integrationUpsertOne(
      { externalId: 'scene.evening', name: 'Evening', lampExternalId: 'light.reading' },
      'home_assistant',
    );
    expect(scene.lampId).toBe(lampId);
  });

  test("a device of another kind is unresolved, with the resolver's message, not a foreign-key error", async () => {
    await aDevice('plug', 'switch.kettle');
    await expect(
      scenes.integrationUpsertOne(
        { externalId: 'scene.tea', name: 'Tea', lampExternalId: 'switch.kettle' },
        'home_assistant',
      ),
    ).rejects.toThrow("unresolved parent 'switch.kettle' (provider 'home_assistant') for 'lampId'");
  });
});
