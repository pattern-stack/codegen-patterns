// The smoke's sign-in where a browser connects an account (AUTH-2): the principal is the `smoke_session` cookie, which a
// browser sends by itself. A test's sign-in; never an app's (the value is just a user's id).
import type { PrincipalSource } from '../shared/subsystems/identity/core';

export const principalSource: PrincipalSource = {
  principalOf: async (request) => /(?:^|;)[ \t]*smoke_session=([^;]+)/.exec(request.header('cookie') ?? '')?.[1] ?? null,
};
