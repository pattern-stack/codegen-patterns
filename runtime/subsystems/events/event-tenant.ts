/**
 * Whose event it is, under `events.multi_tenant: true` (LAYER-3).
 *
 * One rule for every bus: the tenant the event names, else the requester's. `undefined` means nobody named one: the typed
 * bus refuses the publish, and a lifecycle event is stored with no tenant. `null` is a value, the null-tenant partition.
 * Off, nothing asks: the bridge starts a job in its event's tenant, so a stamp there would move where jobs run.
 */
import { tryGetRequester } from '../../base-classes/tenant-context';
import type { DomainEvent } from './event-bus.protocol';

export function eventTenant(metadata: Record<string, unknown> | undefined): string | null | undefined {
  const named = metadata?.['tenantId'] as string | null | undefined;
  return named === undefined ? tryGetRequester()?.tenantId : named;
}

/** The event with its tenant in its metadata, as a multi-tenant bus stores it; the event itself when nobody named one. */
export function withEventTenant(event: DomainEvent): DomainEvent {
  const tenantId = eventTenant(event.metadata);
  if (tenantId === undefined || event.metadata?.['tenantId'] === tenantId) return event;
  return { ...event, metadata: { ...event.metadata, tenantId } };
}
