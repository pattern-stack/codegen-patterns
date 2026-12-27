---
to: "<%= outputPaths.listQueryDto %>"
force: true
---
<%- generatedBanner %>
import { z } from 'zod';
import { listQuerySchema } from '<%= paginationImport %>';

/**
 * List query DTO for `GET /<%= entityNamePlural %>` (pagination-by-default).
 *
 * What every list takes (page/cursor/pageSize/sort_by/sort_order) and the include. Any other key is refused by name
 * (HTTP-1)<% if (searchQuery) { %>: the filters are the search's<% } %>. pageSize is clamped (default 50, max 200) and the default sort is
 * <% if (defaultSort === 'created_at') { %>`created_at desc, id desc`<% } else { %>`id desc`<% } %> — both applied in the service's `page` via `resolveListQuery`. `cursor` is
 * accepted but v1 ignores it for fetching (offset engine); the keyset seek is a
 * deferred seam.
 */
export const <%= classNames.listQuerySchema %> = listQuerySchema({ include: z.string().optional() }<% if (searchQuery) { %>, [<%- searchQuery.filterKeys.map((k) => `'${k}'`).join(', ') %>]<% } %>);

export type <%= classNames.listQueryDto %> = z.infer<typeof <%= classNames.listQuerySchema %>>;
