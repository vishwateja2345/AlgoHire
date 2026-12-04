/** Concurrent operators can share an aggregate read after the gateway authorizes each request. */
export function sharedReading<T>(load: (key: string) => Promise<T>, keepMs = 0) {
  const entries = new Map<string, { promise: Promise<T>; expires: number }>();
  return {
    read(key: string) {
      const existing = entries.get(key);
      if (existing && existing.expires > Date.now()) return existing.promise;
      // Global readings use one key. Exam readings are removed as soon as they settle.
      const entry = { promise: Promise.resolve().then(() => load(key)), expires: Infinity };
      entries.set(key, entry);
      entry.promise.then(() => {
        if (entries.get(key) !== entry) return;
        if (keepMs) entry.expires = Date.now() + keepMs;
        else entries.delete(key);
      }, () => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      return entry.promise;
    },
    invalidate(key: string) { entries.delete(key); },
  };
}
