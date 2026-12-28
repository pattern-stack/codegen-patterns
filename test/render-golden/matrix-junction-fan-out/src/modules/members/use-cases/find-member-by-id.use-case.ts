
import { Injectable } from '@nestjs/common';
import { MemberService } from '../member.service';
import type { MemberShapes, MemberReadOptions, MemberResultOfRead } from '../member.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindMemberByIdUseCase {
  constructor(private readonly service: MemberService) {}

  execute<R extends MemberReadOptions = typeof MemberShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<MemberResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
