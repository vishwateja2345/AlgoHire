export function searchWords(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\bcenter(s?)\b/g, 'centre$1').replace(/\bgovt\b/g, 'government')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function searchItems<T>(items: readonly T[], query: string, fields: (item: T) => string): T[] {
  const tokens = searchWords(query);
  if (!tokens.length) return [...items];
  return items.filter((item) => {
    const text = searchWords(fields(item)).join(' ');
    return tokens.every((token) => text.includes(token));
  });
}

const centreCode = (text: string): string | undefined => /^c[\s-]*0*(\d+)$/i.exec(text.trim())?.[1];

export function searchCentres<T extends { centreId: string; name: string; district: string; address?: string; status?: string }>(
  centres: readonly T[], query: string, districtName: (code: string) => string,
): T[] {
  const code = centreCode(query);
  const exact = centres.filter((centre) => centre.centreId.toLowerCase() === query.trim().toLowerCase() || (code !== undefined && centreCode(centre.centreId) === code));
  if (exact.length || code !== undefined) return exact;
  return searchItems(centres, query, (c) => `${c.centreId} ${c.name} ${c.address ?? ''} ${c.district} ${districtName(c.district)} ${c.status ?? ''}`);
}
