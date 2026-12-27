
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateAuditEntrySchema = requestSchema({
  message: z.string(),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { message: 'Example message' } });

export type CreateAuditEntryDto = z.infer<typeof CreateAuditEntrySchema>;
