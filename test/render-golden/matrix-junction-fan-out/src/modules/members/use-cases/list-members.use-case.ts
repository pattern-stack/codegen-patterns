
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { MemberService } from '../member.service';
import type { members } from '../member.entity';
import type { MemberShapes, MemberReadOptions, MemberResultOfRead } from '../member.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListMembersUseCase {
  constructor(private readonly service: MemberService) {}

  execute<R extends MemberReadOptions = typeof MemberShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof members> } = {},
  ): Promise<Page<MemberResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
