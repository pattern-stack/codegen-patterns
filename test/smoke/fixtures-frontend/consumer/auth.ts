// CONSUMER-OWNED, not generated.
//
// `locations.frontendCollectionsAuth` (default import `@/lib/collections/auth`)
// names the module every request the generated code makes takes
// `frontend.auth.function` from — `getAuthorizationHeader` by default
// (ADR-043). Supplying it keeps the smoke on the DEFAULT auth path rather than
// switching it off, so the emitted `Authorization:` header lines are compiled
// too.
let header = 'Bearer smoke';

/** What `run/` has a request sent with from now on. */
export function signIn(as: string): void {
	header = as;
}

export function getAuthorizationHeader(): string {
	return header;
}
