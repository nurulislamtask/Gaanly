/**
 * Stale-while-revalidate for Home's read-only lookups: what was loaded last time shows at once, and a fresh copy is
 * fetched in the background for the next visit. First launch (nothing saved yet) waits for the network as before.
 */
const PREFIX = "gaanly:swr:";
const mem = new Map<string, unknown>();
const refreshing = new Set<string>();

function read<T>(key: string): { t: number; v: T } | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as { t: number; v: T }) : null;
  } catch {
    return null;
  }
}

function write(key: string, v: unknown) {
  mem.set(key, v);
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify({ t: Date.now(), v }));
  } catch {
    // Storage full: drop the oldest saved lookups and move on.
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith(PREFIX))
        .slice(0, 20)
        .forEach((k) => localStorage.removeItem(k));
    } catch {
      /* ignore */
    }
  }
}

export async function swr<T>(key: string, fetcher: () => Promise<T>, freshMs = 30 * 60_000): Promise<T> {
  const hit = (mem.get(key) as T | undefined) ?? read<T>(key)?.v;
  const saved = read<T>(key);
  if (hit !== undefined) {
    const age = saved ? Date.now() - saved.t : Infinity;
    if (age > freshMs && !refreshing.has(key)) {
      refreshing.add(key);
      fetcher()
        .then((v) => {
          if (Array.isArray(v) ? v.length : v) write(key, v);
        })
        .catch(() => {})
        .finally(() => refreshing.delete(key));
    }
    mem.set(key, hit);
    return hit;
  }
  const v = await fetcher();
  if (Array.isArray(v) ? v.length : v) write(key, v);
  return v;
}
