// The smoke app's own auth module (`frontend.auth`, `@/lib/collections/auth`): what the generated browser code asks the
// app for. The check says who is signed in and in which workspace.
export const session: { user: string; workspaceId: string | null } = { user: '', workspaceId: null };

export function getAuthorizationHeader(): string {
  return `Bearer ${session.user}`;
}

export function getWorkspaceId(): string | null {
  return session.workspaceId;
}
