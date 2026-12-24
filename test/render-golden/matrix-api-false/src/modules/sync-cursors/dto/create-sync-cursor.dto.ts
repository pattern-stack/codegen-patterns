
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateSyncCursorSchema = requestSchema({
  accountId: z.guid().meta({ description: 'The id of an existing account (GET /accounts lists them). The example is a placeholder: replace it with a real id before sending.' }),
  position: z.string(),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { accountId: '00000000-0000-4000-8000-000000000001', position: 'Example position' } });

export type CreateSyncCursorDto = z.infer<typeof CreateSyncCursorSchema>;
