
import { Injectable } from '@nestjs/common';
import { UserService } from '../user.service';
import type { UserShapes, UserReadOptions, UserResultOfRead } from '../user.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindUserByIdUseCase {
  constructor(private readonly service: UserService) {}

  execute<R extends UserReadOptions = typeof UserShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<UserResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
