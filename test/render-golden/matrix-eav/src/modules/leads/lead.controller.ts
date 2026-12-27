
import { BadRequestException, Controller, Get, Post, Patch, Delete, Body, HttpCode, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JsonBodyGuard } from '@shared/http/json-body.guard';
import { SignedInGuard } from '@shared/nest-signed-in.guard';
import { ZodValidationPipe } from '@shared/pipes/zod-validation.pipe';
import type { Page as RuntimePage } from '@shared/http/page';
import { includeQuerySchema, noQuerySchema, type IncludeQuery as RuntimeIncludeQuery } from '@shared/http/request';
import { pickOutput, type OutputOf as RuntimeOutputOf } from '@shared/http/output';
import { LeadOutputSchema, type LeadOutputDto } from './dto/lead-output.dto';
import { ListLeadsQuerySchema } from './dto/list-leads.query';
import type { ListLeadsQueryDto } from './dto/list-leads.query';
import { FindLeadByIdUseCase } from './use-cases/find-lead-by-id.use-case';
import { ListLeadsUseCase } from './use-cases/list-leads.use-case';
import { FindLeadByIdWithFieldsUseCase } from './use-cases/find-lead-by-id-with-fields.use-case';
import { ListLeadsWithFieldsUseCase } from './use-cases/list-leads-with-fields.use-case';
import { CreateLeadUseCase } from './use-cases/create-lead.use-case';
import { UpdateLeadUseCase } from './use-cases/update-lead.use-case';
import { DeleteLeadUseCase } from './use-cases/delete-lead.use-case';
import { CreateLeadSchema } from './dto/create-lead.dto';
import type { CreateLeadDto } from './dto/create-lead.dto';
import { UpdateLeadSchema } from './dto/update-lead.dto';
import type { UpdateLeadDto } from './dto/update-lead.dto';
import type { Lead } from './lead.entity';
// REL-2 (#587): the HTTP include allowlist (charter I6). A client sends dot
// PATHS; this controller looks each one up in a compile-time literal map and
// merges the fragments. It never builds an include tree from client input, and a
// path the allowlist does not name is a 400.
import {
  IncludeNotAllowedError,
  resolveAllowedInclude,
  withInclude,
} from '@shared/http/includes';
// SHAPES-1: each read route's default is a shape (`LeadShapes.http`), widened by an allowlisted `?include=`.
import { LeadShapes } from './lead.shapes';
import type { LeadApiResult, LeadApiSummary } from './lead.repository';

// OPENAPI-3: decorators reference registered schemas by `$ref` because
// the DTOs are Zod-derived types (OPENAPI-2 registers them by name at
// onModuleInit). `ErrorResponseDto` is auto-registered by the shared
// registry.
@ApiBearerAuth()
@ApiTags('leads')
@UseGuards(SignedInGuard)
@Controller('leads')
export class LeadController {
  constructor(
    // All routes go through use cases (ADR-003 — no controller → service shortcuts)
    private readonly findByIdUseCase: FindLeadByIdUseCase,
    private readonly listUseCase: ListLeadsUseCase,
    private readonly findByIdWithFieldsUseCase: FindLeadByIdWithFieldsUseCase,
    private readonly listWithFieldsUseCase: ListLeadsWithFieldsUseCase,
    private readonly createUseCase: CreateLeadUseCase,
    private readonly updateUseCase: UpdateLeadUseCase,
    private readonly deleteUseCase: DeleteLeadUseCase,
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

  @ApiOperation({ summary: 'List leads', operationId: 'listLeads' })
  @ApiQuery({ name: 'page', required: false, type: 'integer', example: 1, description: '1-based page number (default 1).' })
  @ApiQuery({ name: 'pageSize', required: false, type: 'integer', example: 50, description: 'Page size (default 50, max 200).' })
  @ApiQuery({ name: 'cursor', required: false, type: 'string', description: 'Opaque keyset cursor (accepted; v1 paginates by offset).' })
  @ApiQuery({ name: 'sort_by', required: false, type: 'string', description: "A column of the answer to sort by (default 'created_at')." })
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
        items: { type: 'array', items: { $ref: '#/components/schemas/LeadSummaryDto' } },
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
    @Query(new ZodValidationPipe(ListLeadsQuerySchema)) query: ListLeadsQueryDto,
  ): Promise<RuntimePage<LeadApiSummary>> {
    // The default is the summary; an allowlisted `?include=` widens it (SHAPES-1). With no allowlist for this route
    // any `?include=` is a 400, and nothing widens it (charter I6).
    return this.listUseCase.execute(query, {
      read: withInclude(LeadShapes.http.summary, this.resolveInclude(query.include, undefined)),
    });
  }

  @ApiOperation({
    summary: 'List leads with EAV fields',
    operationId: 'listLeadsWithFields',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @Get('with-fields')
  async getAllWithFields(
    // It takes no key, paging included: a page asked for and not given would look like one.
    @Query(new ZodValidationPipe(noQuerySchema)) _query: globalThis.Record<string, never>,
  ): Promise<Array<RuntimeOutputOf<Lead, LeadOutputDto> & { fields: globalThis.Record<string, unknown> }>> {
    return (await this.listWithFieldsUseCase.execute()).map((row) => pickOutput(LeadOutputSchema, row, { fields: true }));
  }

  @ApiOperation({ summary: 'Find lead by id', operationId: 'findLeadById' })
  @ApiResponse({ status: 200, schema: { $ref: '#/components/schemas/LeadDetailedDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The lead\'s id (from a create or GET /leads response). The example is a placeholder: replace it with a real id before sending.' })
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
  ): Promise<LeadApiResult> {
    // The service's API read throws not-found on a missing row (LAYER-2).
    // The default is `detailed`, minus any hop to an entity with no HTTP data plane; an allowlisted `?include=`
    // widens it (SHAPES-1).
    return this.findByIdUseCase.execute(
      id,
      withInclude(LeadShapes.http.detailed, this.resolveInclude(include, undefined)),
    );
  }

  @ApiOperation({
    summary: 'Find lead with EAV fields',
    operationId: 'findLeadByIdWithFields',
  })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The lead\'s id (from a create or GET /leads response). The example is a placeholder: replace it with a real id before sending.' })
  @Get(':id/with-fields')
  async getByIdWithFields(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodValidationPipe(noQuerySchema)) _query: globalThis.Record<string, never>,
  ): Promise<RuntimeOutputOf<Lead, LeadOutputDto> & { fields: globalThis.Record<string, unknown> }> {
    // The service throws not-found on a missing row (LAYER-2).
    return pickOutput(LeadOutputSchema, await this.findByIdWithFieldsUseCase.execute(id), { fields: true });
  }


  @ApiOperation({ summary: 'Create lead', operationId: 'createLead' })
  @ApiBody({ schema: { $ref: '#/components/schemas/CreateLeadDto' } })
  @ApiResponse({ status: 201, schema: { $ref: '#/components/schemas/LeadOutputDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'A unique value is already taken (code unique_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'A foreign key names no existing row (code foreign_key_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @Post()
  @UseGuards(JsonBodyGuard)
  async create(
    @Body(new ZodValidationPipe(CreateLeadSchema)) dto: CreateLeadDto,
  ): Promise<RuntimeOutputOf<Lead, LeadOutputDto>> {
    return pickOutput(LeadOutputSchema, await this.createUseCase.execute(dto));
  }

  @ApiOperation({ summary: 'Update lead', operationId: 'updateLead' })
  @ApiBody({ schema: { $ref: '#/components/schemas/UpdateLeadDto' } })
  @ApiResponse({ status: 200, schema: { $ref: '#/components/schemas/LeadOutputDto' } })
  @ApiResponse({ status: 400, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'A unique value is already taken (code unique_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'A foreign key names no existing row (code foreign_key_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The lead\'s id (from a create or GET /leads response). The example is a placeholder: replace it with a real id before sending.' })
  @Patch(':id')
  @UseGuards(JsonBodyGuard)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(UpdateLeadSchema)) dto: UpdateLeadDto,
  ): Promise<RuntimeOutputOf<Lead, LeadOutputDto>> {
    // The service throws not-found for a row that is missing, deleted or out of scope; so does its delete (LAYER-3).
    return pickOutput(LeadOutputSchema, await this.updateUseCase.execute(id, dto));
  }

  @ApiOperation({ summary: 'Delete lead', operationId: 'deleteLead' })
  @ApiResponse({ status: 204 })
  @ApiResponse({ status: 401, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 403, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 404, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 409, description: 'Another row still references this one (code still_referenced).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiResponse({ status: 422, description: 'Clearing the references to this row would break a rule of another table (code check_violation).', schema: { $ref: '#/components/schemas/ErrorResponseDto' } })
  @ApiParam({ name: 'id', type: 'string', format: 'uuid', example: '00000000-0000-4000-8000-000000000001', description: 'The lead\'s id (from a create or GET /leads response). The example is a placeholder: replace it with a real id before sending.' })
  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.deleteUseCase.execute(id);
  }

}
