// @generated
/**
 * The tRPC router (TRPC-1): each command exposed to tRPC as a procedure, a query when it reads and a mutation when it
 * writes. A client imports the type alone: `createTRPCClient<AppRouter>(…)`.
 */
import { mutation, query, router, trpcWayIn } from '@shared/trpc';
import type { RequesterPort, WayInHandler } from '@shared/requester';
import type { App } from './commands';
import { pageWithDays, withDays, type DayMap } from '@shared/days';
import { callCommands } from '../modules/calls/call.commands';
import { projectCommands } from '../modules/work/projects/project.commands';
import { readingCommands } from '../modules/readings/reading.commands';
import { workOrderCommands } from '../modules/work/work-orders/work-order.commands';

/** Where a result holds a day with no time, per table: it is sent as `2027-03-12`, not as a moment. */
const DAYS: DayMap = {
  projects: { days: ['dueOn'], relations: {} },
  work_orders: { days: [], relations: { project: 'projects' } },
};

export const appRouter = router({
  calls: router({
    find: query('call find', callCommands[0], (app: App) => app.module('entities').call.useCases),
    list: query('call list', callCommands[1], (app: App) => app.module('entities').call.useCases),
    create: mutation('call create', callCommands[2], (app: App) => app.module('entities').call.useCases),
    update: mutation('call update', callCommands[3], (app: App) => app.module('entities').call.useCases),
    delete: mutation('call delete', callCommands[4], (app: App) => app.module('entities').call.useCases),
  }),
  projects: router({
    find: query('project find', projectCommands[0], (app: App) => app.module('work').project.useCases, (result) => withDays(DAYS, 'projects', result)),
    list: query('project list', projectCommands[1], (app: App) => app.module('work').project.useCases, (result) => pageWithDays(DAYS, 'projects', result)),
    create: mutation('project create', projectCommands[2], (app: App) => app.module('work').project.useCases, (result) => withDays(DAYS, 'projects', result)),
    update: mutation('project update', projectCommands[3], (app: App) => app.module('work').project.useCases, (result) => withDays(DAYS, 'projects', result)),
    delete: mutation('project delete', projectCommands[4], (app: App) => app.module('work').project.useCases),
    search: query('project search', projectCommands[5], (app: App) => app.module('work').project.useCases, (result) => pageWithDays(DAYS, 'projects', result)),
  }),
  readings: router({
    find: query('reading find', readingCommands[0], (app: App) => app.module('entities').reading.useCases),
    list: query('reading list', readingCommands[1], (app: App) => app.module('entities').reading.useCases),
  }),
  workOrders: router({
    find: query('work-order find', workOrderCommands[0], (app: App) => app.module('work').workOrder.useCases, (result) => withDays(DAYS, 'work_orders', result)),
    list: query('work-order list', workOrderCommands[1], (app: App) => app.module('work').workOrder.useCases, (result) => pageWithDays(DAYS, 'work_orders', result)),
    create: mutation('work-order create', workOrderCommands[2], (app: App) => app.module('work').workOrder.useCases, (result) => withDays(DAYS, 'work_orders', result)),
    update: mutation('work-order update', workOrderCommands[3], (app: App) => app.module('work').workOrder.useCases, (result) => withDays(DAYS, 'work_orders', result)),
    delete: mutation('work-order delete', workOrderCommands[4], (app: App) => app.module('work').workOrder.useCases),
  }),
});

export type AppRouter = typeof appRouter;

/** The router as `createApp` mounts it. `requester` says who each request is from; null where nothing depends on it. */
export function trpcHandler(app: App, requester: RequesterPort | null): WayInHandler {
  return trpcWayIn(appRouter, app, requester, app.system('access'));
}
