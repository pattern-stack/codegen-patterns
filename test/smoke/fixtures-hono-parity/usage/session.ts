/** Whose request it is, for the app's own households (TEN-2). An app reads its own session here; this one believes a header. */
export const userOf = async (header: (name: string) => string | undefined): Promise<string | null> => header('x-user') ?? null;
