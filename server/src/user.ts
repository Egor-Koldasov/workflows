// Only the bare URL can address the local owner. A name is never a credential.
export function selectedUser(query: URLSearchParams) {
  const ids = query.getAll("user");
  if (!ids.length) return null;
  return ids.length === 1 && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(ids[0])
    ? ids[0]
    : undefined;
}
