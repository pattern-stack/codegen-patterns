
import { examplePick } from '@shared/openapi';
import { AuditEntryOutputSchema } from './dto/audit-entry-output.dto';

/**
 * How `audit_entry` looks when something refers to it (ADR-048 §3): the id. audit_entry.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const AuditEntryReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const AuditEntryReferenceSchema = AuditEntryOutputSchema.pick({ id: true }).meta({
  example: examplePick(AuditEntryOutputSchema, ['id']),
});
