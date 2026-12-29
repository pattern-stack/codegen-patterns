
import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { SignedInGuard } from '@shared/nest-signed-in.guard';
import { ZodValidationPipe } from '@shared/pipes/zod-validation.pipe';
import { listQuerySchema, type Page } from '@shared/http/page';
import { SearchTasksUseCase } from './use-cases/search-tasks.use-case';
import type { TaskApiSummary } from './task.repository';

/**
 * The list endpoint's query (page / pageSize / cursor / sort_by / sort_order)
 * extended with the filters declared in task.yaml — so search pages
 * and sorts exactly as `GET /tasks` does (#744). Any other key is refused by name (HTTP-1).
 */
const TaskFiltersSchema = listQuerySchema({
  projectId: z.guid().optional(),
  search: z.string().optional(),
});

/**
 * Filtered search controller — generated from the `queries: - name: search`
 * block in task.yaml. Returns the same `Page<T>` envelope as the
 * list endpoint.
 */
@ApiBearerAuth()
@ApiTags('tasks')
@UseGuards(SignedInGuard)
@Controller('tasks')
export class TaskSearchController {
  constructor(private readonly searchUseCase: SearchTasksUseCase) {}

  @ApiOperation({ summary: 'Search tasks', operationId: 'searchTasks' })
  @ApiQuery({ name: 'page', required: false, type: 'integer', example: 1, description: '1-based page number (default 1).' })
  @ApiQuery({ name: 'pageSize', required: false, type: 'integer', example: 50, description: 'Page size (default 50, max 200).' })
  @ApiQuery({ name: 'cursor', required: false, type: 'string', description: 'Opaque keyset cursor (accepted; v1 paginates by offset).' })
  @ApiQuery({ name: 'sort_by', required: false, type: 'string', description: "A column of the answer to sort by (default 'id')." })
  @ApiQuery({ name: 'sort_order', required: false, enum: ['asc', 'desc'], description: "Sort direction (default 'desc')." })
  @ApiQuery({ name: 'projectId', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Only rows whose projectId is this.' })
  @ApiQuery({ name: 'search', required: false, type: 'string', description: 'Only rows whose title contains this, in any case.' })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/TaskSummaryDto' } },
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
  @Get('search')
  async search(
    @Query(new ZodValidationPipe(TaskFiltersSchema))
    query: z.infer<typeof TaskFiltersSchema>,
  ): Promise<Page<TaskApiSummary>> {
    return this.searchUseCase.execute(query);
  }
}
