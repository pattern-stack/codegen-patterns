/** What the page sends in somebody's first minute. `signIn` is the header your sign-in reads. */
export async function firstMinute(api: string, signIn: Record<string, string>) {
  const send = async (path: string, headers = {}, init: RequestInit = {}) => {
    const answer = await fetch(api + path, { ...init, headers: { ...signIn, ...headers } });
    if (!answer.ok) throw new Error(`${path}: ${answer.status} ${await answer.text()}`);
    return answer.json();
  };

  const none = await send('/my/households'); // []
  const made = await send(
    '/my/households',
    { 'content-type': 'application/json' },
    { method: 'POST', body: JSON.stringify({ name: 'The Smiths', slug: 'smiths' }) },
  );
  const inside = { 'x-household': made.id }; // every request from now on
  const household = await send(`/households/${made.id}`, inside);
  const members = await send('/members', inside); // you, the owner
  const mine = await send('/my/households'); // the one you made
  return { none, made, household, members, mine };
}
