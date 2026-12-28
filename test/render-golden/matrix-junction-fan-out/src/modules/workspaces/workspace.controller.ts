
import { BadRequestException, Controller, Get, Post, Patch, Delete, Body, HttpCode, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonBodyGuard } from '@shared/http/json-body.guard';
import { SignedInGuard } from '@shared/nest-signed-in.guard';
import { ZodValidationPipe } from '@shared/pipes/zod-validation.pipe';
import type { Page as RuntimePage } from '@shared/http/page';
import { includeQuerySchema, type IncludeQuery as RuntimeIncludeQuery } from '@shared/http/request';
import { ListWorkspacesQuerySchema } from './dto/list-workspaces.query';
import type { ListWorkspacesQueryDto } from './dto/list-workspaces.query';
import { FindWorkspaceByIdUseCase } from './use-cases/find-workspace-by-id.use-case';
import { ListWorkspacesUseCase } from './use-cases/list-workspaces.use-case';
import { CreateWorkspaceUseCase } from './use-cases/create-workspace.use-case';
import { UpdateWorkspaceUseCase } from './use-cases/update-workspace.use-case';
import { DeleteWorkspaceUseCase } from './use-cases/delete-workspace.use-case';
import { CreateWorkspaceSchema } from './dto/create-workspace.dto';
import type { CreateWorkspaceDto } from './dto/create-workspace.dto';
import { UpdateWorkspaceSchema } from './dto/update-workspace.dto';
import type { UpdateWorkspaceDto } from './dto/update-workspace.dto';
import type { Workspace } from './workspace.entity';
// REL-2 (#587): the HTTP include allowlist (charter I6). A client sends dot
// PATHS; this controller looks each one up in a compile-time literal map and
// merges the fragments. It never builds an include tree from client input, and a
// path the allowlist does not name is a 400.
import {
  IncludeNotAllowedError,
  resolveAllowedInclude,
  withInclude,
} from '@shared/http/includes';
// SHAPES-1: each read route's default is a shape (`WorkspaceShapes.http`), widened by an allowlisted `?include=`.
import { WorkspaceShapes } from './workspace.shapes';
import type { WorkspaceApiResult, WorkspaceApiSummary } from './workspace.repository';

// OPENAPI-3: decorators reference registered schemas by `$ref` because
// the DTOs are Zod-derived types (OPENAPI-2 registers them by name at
// onModuleInit). `ErrorResponseDto` is auto-registered by the shared
// registry.
@ApiBearerAuth()
@ApiTags('workspaces')
@UseGuards(SignedInGuard)
@Controller('workspaces')
export class WorkspaceController {
  constructor(
    // All routes go through use cases (ADR-003 — no controller → service shortcuts)
    private readonly findByIdUseCase: FindWorkspaceByIdUseCase,
    private readonly listUseCase: ListWorkspacesUseCase,
    private readonly createUseCase: CreateWorkspaceUseCase,
    private readonly updateUseCase: UpdateWorkspaceUseCase,
    private readonly deleteUseCase: DeleteWorkspaceUseCase,
  ) {}

  /**
   * Resolve `?include=` against ONE route's allowlist, or reject.
   *
   * `allow === undefined` means the route declares no `api.includes` entry, and
   * that is not "allow everything" — it is "allow nothing". Every entity that
   * exists today is in exactly that state, which is what makes REL-2 change no
   * HTTP behaviour until a consumer opts in (charter I6). With no allowlist there is
   * no fragment either: `never`, so nothing it returns can widen a read.
   */
  private resolveInclude<TFragment = never>(
    raw: string | undefined,
    allow: globalThis.Readonly<globalThis.Record<string, TFragment>> | undefined,
  ): TFragment | undefined {
    try {
      return resolveAllowedInclude(raw, allow);
    } catch (err: unknown) {
      if (err instanceof IncludeNotAllowedError) {
        throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: err.code, path: err.path, message: err.message });
      }
      throw err;
    }
  }

  @ApiOperation({ summary: 'List workspaces', operationId: 'listWorkspaces' })
  @ApiQuery({ name: 'page', required: false, type: 'integer', example: 1, description: '1-based page number (default 1).' })
  @ApiQuery({ name: 'pageSize', required: false, type: 'integer', example: 50, description: 'Page size (default 50, max 200).' })
  @ApiQuery({ name: 'cursor', required: false, type: 'string', description: 'Opaque keyset cursor (accepted; v1 paginates by offset).' })
  @ApiQuery({ name: 'sort_by', required: false, type: 'string', description: "A column of the answer to sort by (default 'id')." })
  @ApiQuery({ name: 'sort_order', required: false, enum: ['asc', 'desc'], description: "Sort direction (default 'desc')." })
  @ApiQuery({
    name: 'include',
    required: false,
    type: 'string',
    description:
      'No include is exposed on this route (no api.includes.list in the entity YAML), so any value is a 400.',
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/WorkspaceSummaryDto' } },
        page: { type: 'integer' },
        pageCount: { type: 'integer' },
        total: { type: 'integer' },
        pageSize: { type: 'integer' },
        nextCursor: { type: 'string', nullable: true },
      },
      required: ['items', 'page', 'pageCount', 'total', 'pageSize', 'nextCursor'],
    },
  })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @Get()
  async getAll(
    @Query(new ZodValidationPipe(ListWorkspacesQuerySchema)) query: ListWorkspacesQueryDto,
  ): Promise<RuntimePage<WorkspaceApiSummary>> {
    // The default is the summary; an allowlisted `?include=` widens it (SHAPES-1). With no allowlist for this route
    // any `?include=` is a 400, and nothing widens it (charter I6).
    return this.listUseCase.execute(query, {
      read: withInclude(WorkspaceShapes.http.summary, this.resolveInclude(query.include, undefined)),
    });
  }

  @ApiOperation({ summary: 'Find workspace by id', operationId: 'findWorkspaceById' })
  @ApiResponse({ status: 200, schema: { $ref: '#/components/schemas/WorkspaceDetailedDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The workspace\'s id (from a create or GET /workspaces response). The example is a placeholder: replace it with a real id before sending.' })
  @ApiQuery({
    name: 'include',
    required: false,
    type: 'string',
    description:
      'No include is exposed on this route (no `api.includes.find_by_id` in the entity YAML), so any value is a 400.',
  })
  @Get(':id')
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodValidationPipe(includeQuerySchema)) { include }: RuntimeIncludeQuery,
  ): Promise<WorkspaceApiResult> {
    // The service's API read throws not-found on a missing row (LAYER-2).
    // The default is `http.detailed` (see the shapes file); an allowlisted `?include=` widens it (SHAPES-1).
    return this.findByIdUseCase.execute(
      id,
      withInclude(WorkspaceShapes.http.detailed, this.resolveInclude(include, undefined)),
    );
  }


  @ApiOperation({ summary: 'Create workspace', operationId: 'createWorkspace' })
  @ApiBody({ schema: { $ref: '#/components/schemas/CreateWorkspaceDto' } })
  @ApiResponse({ status: 201, schema: { $ref: '#/components/schemas/WorkspaceOutputDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'A unique value is already taken (code unique_violation), or another write was in the way, and the same request can be sent again (code try_again).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'A foreign key names no existing row (code foreign_key_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @Post()
  @UseGuards(JsonBodyGuard)
  async create(
    @Body(new ZodValidationPipe(CreateWorkspaceSchema)) dto: CreateWorkspaceDto,
  ): Promise<Workspace> {
    return this.createUseCase.execute(dto);
  }

  @ApiOperation({ summary: 'Update workspace', operationId: 'updateWorkspace' })
  @ApiBody({ schema: { $ref: '#/components/schemas/UpdateWorkspaceDto' } })
  @ApiResponse({ status: 200, schema: { $ref: '#/components/schemas/WorkspaceOutputDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'A unique value is already taken (code unique_violation), or another write was in the way, and the same request can be sent again (code try_again).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'A foreign key names no existing row (code foreign_key_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The workspace\'s id (from a create or GET /workspaces response). The example is a placeholder: replace it with a real id before sending.' })
  @Patch(':id')
  @UseGuards(JsonBodyGuard)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(UpdateWorkspaceSchema)) dto: UpdateWorkspaceDto,
  ): Promise<Workspace> {
    // The service throws not-found for a row that is missing, deleted or out of scope; so does its delete (LAYER-3).
    return this.updateUseCase.execute(id, dto);
  }

  @ApiOperation({ summary: 'Delete workspace', operationId: 'deleteWorkspace' })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'Another row still references this one (code still_referenced), or another write was in the way, and the same request can be sent again (code try_again).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'Clearing the references to this row would break a rule of another table (code check_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The workspace\'s id (from a create or GET /workspaces response). The example is a placeholder: replace it with a real id before sending.' })
  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.deleteUseCase.execute(id);
  }

}
