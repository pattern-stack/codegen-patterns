
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { UserService } from '../user.service';
import type { users } from '../user.entity';
import type { UserShapes, UserReadOptions, UserResultOfRead } from '../user.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListUsersUseCase {
  constructor(private readonly service: UserService) {}

  execute<R extends UserReadOptions = typeof UserShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof users> } = {},
  ): Promise<Page<UserResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
