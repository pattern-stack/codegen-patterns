// CONSUMER-OWNED, not generated.
//
// Mirrors `../entities/notice.yaml` the way a real consumer's `@repo/db` package would. Drift between this and
// the YAML shows up as a `tsc` error in the emitted tree.
import { z } from 'zod';

export const noticeSchema = z.object({
	id: z.string(),
	label: z.string(),
});

export type Notice = z.infer<typeof noticeSchema>;
