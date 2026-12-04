/* The services were built in parallel; where a response shape is not pinned down by a contract the UI reads it defensively
   (several spellings, arrays or keyed maps) and falls back to showing what it got instead of breaking. */

export const isObj = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** first array found: the value itself, or one of `keys` on it */
export function asArray<T = any>(x: unknown, ...keys: string[]): T[] {
  if (Array.isArray(x)) return x as T[];
  if (isObj(x)) {
    for (const k of keys) if (Array.isArray(x[k])) return x[k] as T[];
    for (const k of ['items', 'rows', 'data', 'results']) if (Array.isArray(x[k])) return x[k] as T[];
  }
  return [];
}

/** read a dotted path, trying several alternatives; undefined when none exists */
export function pick(obj: unknown, ...paths: string[]): any {
  for (const p of paths) {
    let cur: any = obj;
    for (const seg of p.split('.')) {
      if (cur === null || cur === undefined) break;
      cur = cur[seg];
    }
    if (cur !== undefined && cur !== null) return cur;
  }
  return undefined;
}

export const num = (x: unknown): number | undefined => {
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string' && x.trim() !== '' && Number.isFinite(Number(x))) return Number(x);
  return undefined;
};
export const pickNum = (obj: unknown, ...paths: string[]): number | undefined => num(pick(obj, ...paths));

/** `{A: 3, B: 4}` or `[{key:'A', n:3}]` -> [['A',3],['B',4]] */
export function entriesOf(x: unknown, keyNames: string[] = ['key', 'status', 'name', 'kind', 'state'], valNames: string[] = ['n', 'count', 'value', 'total']): Array<[string, number]> {
  if (Array.isArray(x)) {
    const out: Array<[string, number]> = [];
    for (const r of x) {
      if (!isObj(r)) continue;
      const k = keyNames.map((n) => r[n]).find((v) => v !== undefined);
      const v = valNames.map((n) => num(r[n])).find((v2) => v2 !== undefined);
      if (k !== undefined && v !== undefined) out.push([String(k), v]);
    }
    return out;
  }
  if (isObj(x)) return Object.entries(x).flatMap(([k, v]) => (num(v) !== undefined ? ([[k, num(v)!]] as Array<[string, number]>) : []));
  return [];
}
export const sumOf = (x: unknown): number => entriesOf(x).reduce((s, [, v]) => s + v, 0);
export const countOf = (x: unknown, key: string): number => entriesOf(x).find(([k]) => k.toUpperCase() === key.toUpperCase())?.[1] ?? 0;

/** flatten any JSON into key/value lines (last-resort viewer for shapes we did not anticipate) */
export function flatten(x: unknown, prefix = '', depth = 0, out: Array<[string, string]> = []): Array<[string, string]> {
  if (out.length > 80) return out;
  if (isObj(x)) {
    for (const [k, v] of Object.entries(x)) flatten(v, prefix ? `${prefix}.${k}` : k, depth + 1, out);
  } else if (Array.isArray(x)) {
    if (x.length === 0) out.push([prefix, '[]']);
    else if (x.every((v) => typeof v !== 'object' || v === null)) out.push([prefix, x.slice(0, 12).join(', ') + (x.length > 12 ? ` … (+${x.length - 12})` : '')]);
    else x.slice(0, 6).forEach((v, i) => flatten(v, `${prefix}[${i}]`, depth + 1, out));
  } else if (prefix) {
    out.push([prefix, String(x)]);
  }
  return out;
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const unique = <T>(xs: T[]): T[] => [...new Set(xs)];
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const byKey = <T,>(xs: T[], key: (x: T) => string): Record<string, T> => Object.fromEntries(xs.map((x) => [key(x), x]));
