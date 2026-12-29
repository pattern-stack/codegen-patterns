/**
 * The workspace operations as commands (ID-1b): the same things `WorkspaceService` does, as every way in calls them
 * (HTTP, MCP tools, a CLI). Hand-written, because `workspace` and `membership` have no generated commands
 * (`generate.commands: false`): a generic `workspace list` would read every tenant's workspaces. Likewise `user`.
 *
 * Each runs on the `workspaces` module (`{ service }`) and reads the requester from the request state, as the service
 * does: a request's way in has set it, and other work runs `invokeCommand` inside the `requester` system's `runAs`. What the service throws for a caller's mistake is a
 * refusal by `attempt`'s one table: nobody signed in is `unauthenticated`, a role that may not is `forbidden`, the last
 * owner or a second add is `conflict`, a user or member that isn't there is `not-found`, a taken slug `unique-violation`.
 * `<generated>/commands.ts` lists them with the generated ones, built for the project: its workspace source (where a
 * membership change is routed) and its `workspace.yaml`'s limits (what `workspace create` accepts).
 */
import { z } from 'zod';
import { defineCommand, type Command } from '@pattern-stack/wiring/commands';
import { attempt, SUCCESS_STATUS, type CommandExpose, type CommandHttp, type WorkspaceFree } from '../../commands';
import { requestSchema } from '../../http/request';
import { ROLES, WORKSPACE_COMMAND_EFFECTS, WORKSPACE_EXPOSE, WORKSPACE_ROUTES, type WorkspaceCommandName, type WorkspaceFieldLimits } from './names';
import type { WorkspaceService } from './workspace-service';
import type { WorkspaceSource } from './workspace-sources';

/**
 * What the workspace commands run on: the `workspaces` module. `S` is its service, whose `user` shapes are the
 * project's, so what `membership list` and `user me` answer is typed by the generated shapes.
 */
export interface WorkspaceCommandApis<S extends WorkspaceService = WorkspaceService> {
  readonly service: S;
}

/** What the project decides about them: its workspace source, and its `workspace.yaml`'s field limits. */
export interface WorkspaceCommandsOptions {
  readonly source: Pick<WorkspaceSource, 'routePrefix'>;
  readonly limits: WorkspaceFieldLimits;
}

const role = z.enum(ROLES);

/**
 * Every workspace command, each exact, with where else it is offered (`expose`, from `WORKSPACE_EXPOSE`) and its HTTP
 * binding (`http`, the shape a derived command carries): its route
 * from `WORKSPACE_ROUTES`, under the source's `routePrefix` when it acts in a workspace (where the requester port reads
 * the workspace from), and its status from `SUCCESS_STATUS`.
 */
export function workspaceCommandsFor<Service extends WorkspaceService = WorkspaceService>({ source, limits }: WorkspaceCommandsOptions) {
  type Apis = WorkspaceCommandApis<Service>;
  // Said as types of `Service`, so each command's result is the project's own shapes: left to `tsc` to infer here, where
  // `Service` is still generic, they come out as `unknown`.
  type Members = Awaited<ReturnType<Service['listMembers']>>;
  type Own = Awaited<ReturnType<Service['me']>>;
  const prefixes = { root: '', workspace: source.routePrefix } as const;
  /** A command, named by its `WORKSPACE_ROUTES` row (so one without a route fails `tsc`), with its HTTP binding. */
  const route = <S extends z.ZodType, T>(
    name: WorkspaceCommandName,
    spec: Omit<Command<Apis, z.output<S>, T>, 'name' | 'effect' | 'input'> & { readonly input: S },
  ) => {
    const at = WORKSPACE_ROUTES[name];
    const http: CommandHttp = {
      tag: at.tag,
      verb: at.verb,
      path: `${prefixes[at.under]}${at.path}`,
      binding: { path: [...at.pathFields], query: [], body: at.body },
      success: SUCCESS_STATUS[at.verb],
    };
    const expose: CommandExpose = WORKSPACE_EXPOSE[name];
    // One fact: what is routed at the root is what needs no workspace.
    const { needsNoWorkspace }: WorkspaceFree = { needsNoWorkspace: at.under === 'root' };
    return { ...defineCommand<Apis, S, T>({ name, effect: WORKSPACE_COMMAND_EFFECTS[name], ...spec } as never), http, expose, needsNoWorkspace };
  };
  return [
    route('workspace create', {
      summary: 'Create a workspace; you become its owner',
      destructive: false,
      args: ['name', 'slug'],
      input: requestSchema({ name: z.string().min(1).max(limits.name), slug: z.string().min(1).max(limits.slug) }),
      run: (apis: Apis, input) => attempt(() => apis.service.createWorkspace(input)),
    }),
    route('workspace list-mine', {
      summary: 'List the workspaces you belong to, with your role in each',
      input: requestSchema({}),
      run: (apis: Apis) => attempt(() => apis.service.listMine()),
    }),
    route('membership add', {
      summary: 'Add an existing user to this workspace, with a role',
      args: ['userId', 'role'],
      input: requestSchema({ userId: z.guid(), role }),
      run: (apis: Apis, input) => attempt(() => apis.service.addMember(input)),
    }),
    route('membership change-role', {
      summary: "Change a member's role in this workspace",
      args: ['userId', 'role'],
      input: requestSchema({ userId: z.guid(), role }),
      run: (apis: Apis, input) => attempt(() => apis.service.changeRole(input)),
    }),
    route('membership remove', {
      summary: 'Remove a member from this workspace (yourself, to leave)',
      args: ['userId'],
      input: requestSchema({ userId: z.guid() }),
      run: (apis: Apis, input) => attempt(() => apis.service.removeMember(input)),
    }),
    route('membership list', {
      summary: "List who is in this workspace, with each one's role",
      input: requestSchema({}),
      run: (apis: Apis) => attempt((): Promise<Members> => apis.service.listMembers() as Promise<Members>),
    }),
    route('user me', {
      summary: 'Who you are: your own id, email and name',
      input: requestSchema({}),
      run: (apis: Apis) => attempt((): Promise<Own> => apis.service.me() as Promise<Own>),
    }),
  ] as const;
}
