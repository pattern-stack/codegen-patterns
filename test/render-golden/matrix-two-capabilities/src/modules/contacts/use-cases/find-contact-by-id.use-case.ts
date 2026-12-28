
import { Injectable } from '@nestjs/common';
import { ContactService } from '../contact.service';
import type { ContactShapes, ContactReadOptions, ContactResultOfRead } from '../contact.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindContactByIdUseCase {
  constructor(private readonly service: ContactService) {}

  execute<R extends ContactReadOptions = typeof ContactShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ContactResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
