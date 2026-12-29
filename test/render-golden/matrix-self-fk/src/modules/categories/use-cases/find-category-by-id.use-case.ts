
import { Injectable } from '@nestjs/common';
import { CategoryService } from '../category.service';
import type { CategoryShapes, CategoryReadOptions, CategoryResultOfRead } from '../category.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindCategoryByIdUseCase {
  constructor(private readonly service: CategoryService) {}

  execute<R extends CategoryReadOptions = typeof CategoryShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<CategoryResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
