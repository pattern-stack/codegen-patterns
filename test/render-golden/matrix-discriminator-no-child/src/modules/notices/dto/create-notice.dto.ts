
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateNoticeSchema = requestSchema({
  kind: z.enum(['info', 'alert']),
  body: z.string(),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { kind: 'info', body: 'Example body' } });

export type CreateNoticeDto = z.infer<typeof CreateNoticeSchema>;
