// The smoke's principal source: the principal is what the browser sends in `Authorization`. A test's sign-in; never an
// app's (anyone can send a header).
import type { PrincipalSource } from '../shared/subsystems/identity/core';

export const principalSource: PrincipalSource = {
  principalOf: async (request) => request.header('Authorization')?.replace(/^Bearer /, '') || null,
};
