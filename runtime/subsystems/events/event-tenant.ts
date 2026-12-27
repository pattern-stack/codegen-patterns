/**
 * Whose event it is, under `events.multi_tenant: true` (LAYER-3).
 *
 * One rule for every bus: the tenant the event names, else the requester's. `undefined` means nobody named one: the typed
 * bus refuses the publish, and a lifecycle event is stored with no tenant. `null` is a value, the null-tenant partition.
 * Off, nothing asks: the bridge starts a job in its event's tenant, so a stamp there would move where jobs run.
 *
 * A job's step may name its own run's `tenantId`, which is a word when the run has no tenant. It is read here, so no word
 * is ever stored as a tenant (ACCESS-2b-1): the run has said it has none, and none is not the requester's.
 */
import { tenantOf, tryGetRequester } from '../../base-classes/tenant-context';
import type { DomainEvent } from './event-bus.protocol';

export function eventTenant(metadata: Record<string, unknown> | undefined): string | null | undefined {
  const named = metadata?.['tenantId'] as string | null | undefined;
  return named === undefined ? tryGetRequester()?.tenantId : tenantOf(named);
}

/** The event with its tenant in its metadata, as a multi-tenant bus stores it; with none when nobody named one. */
export function withEventTenant(event: DomainEvent): DomainEvent {
  const tenantId = eventTenant(event.metadata);
  if (event.metadata?.['tenantId'] === tenantId) return event;
  const { tenantId: _named, ...metadata } = event.metadata ?? {};
  return { ...event, metadata: tenantId === undefined ? metadata : { ...metadata, tenantId } };
}
