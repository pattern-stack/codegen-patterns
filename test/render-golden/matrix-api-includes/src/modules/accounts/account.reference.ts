
import { examplePick } from '@shared/openapi';
import { AccountOutputSchema } from './dto/account-output.dto';

/**
 * How `account` looks when something refers to it (ADR-048 §3): the id. account.yaml declares no `shapes.reference`, so
 * nothing else leaks until it does. Every read that reaches it through a foreign key nests this.
 */
export const AccountReference = { columns: { id: true } } as const;

/** The reference's HTTP body: the output schema, picked to the same columns. */
export const AccountReferenceSchema = AccountOutputSchema.pick({ id: true }).meta({
  example: examplePick(AccountOutputSchema, ['id']),
});
