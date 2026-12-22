// Shared URL contract for the chat page, HTTP API and live events.
// null means the configured user. Invalid input must never select that user.
export const testID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function selectedUser(search: URLSearchParams) {
  const ids = search.getAll("user");
  if (!ids.length) return null;
  if (ids.length !== 1 || !testID.test(ids[0])) return undefined;
  return ids[0];
}

export const testPrefix = "workflows:test:";
export function threadKey(user: string | null, defaultId: string) {
  return user === null || user === defaultId ? defaultId : testPrefix + user;
}
