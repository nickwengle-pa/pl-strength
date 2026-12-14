// Keep reads in this tab only. A new Firebase user object (including a new
// login with the same UID) must never inherit another session's results.
export function createReadCache<T>(capacity = 256) {
  type Entry = { promise: Promise<T>; expires: number };
  const entries = new Map<string, Entry>();
  let owner: object | null = null;

  function clear() {
    entries.clear();
    owner = null;
  }

  function read(user: object | null | undefined, key: string, load: () => Promise<T>, ttlMs = 0): Promise<T> {
    if (owner !== user) clear();
    if (!user) return load();
    owner = user;
    const existing = entries.get(key);
    if (existing && existing.expires > Date.now()) return existing.promise;

    entries.delete(key);
    if (entries.size >= capacity) entries.delete(entries.keys().next().value!);
    const entry: Entry = { promise: load(), expires: Infinity };
    entries.set(key, entry);

    // Only the original request may expire its own entry. An edit, sign-out,
    // or replacement request can invalidate it while the read is pending.
    const finish = (ttl: number) => {
      if (entries.get(key) !== entry) return;
      if (ttl > 0) entry.expires = Date.now() + ttl;
      else entries.delete(key);
    };
    entry.promise.then(() => finish(ttlMs), () => finish(0));
    return entry.promise;
  }

  function invalidatePrefix(prefix: string) {
    for (const key of entries.keys()) {
      if (key.startsWith(prefix)) entries.delete(key);
    }
  }

  return { read, clear, invalidate: (key: string) => entries.delete(key), invalidatePrefix };
}
