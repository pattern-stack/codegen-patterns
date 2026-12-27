
import { z } from 'zod';
import { listQuerySchema } from '@shared/http/page';

/**
 * List query DTO for `GET /field_definitions` (pagination-by-default).
 *
 * What every list takes (page/cursor/pageSize/sort_by/sort_order) and the include. Any other key is refused by name
 * (HTTP-1). pageSize is clamped (default 50, max 200) and the default sort is
 * `created_at desc, id desc` — both applied in the service's `page` via `resolveListQuery`. `cursor` is
 * accepted but v1 ignores it for fetching (offset engine); the keyset seek is a
 * deferred seam.
 */
export const ListFieldDefinitionsQuerySchema = listQuerySchema({ include: z.string().optional() });

export type ListFieldDefinitionsQueryDto = z.infer<typeof ListFieldDefinitionsQuerySchema>;
