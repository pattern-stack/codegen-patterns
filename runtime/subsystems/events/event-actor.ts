/**
 * Who an event's handlers run as (ACCESS-2b-1): the app's own actor, in the tenant the event names, whoever published it
 * and whichever bus carries it. Every bus runs its handlers inside `access.runAs(eventActor(event), …)`.
 *
 * An event that names no tenant gives its handlers none: a tenant-scoped read then throws, naming itself. A scheduled
 * tick is one (it is nobody's), and so is every event while `events.multi_tenant` is off.
 */
import { systemActor, type RequesterContext } from '../../base-classes/tenant-context';
import type { DomainEvent } from './event-bus.protocol';

export function eventActor(event: DomainEvent): RequesterContext {
  return systemActor(event.metadata?.['tenantId'] as string | null | undefined);
}
