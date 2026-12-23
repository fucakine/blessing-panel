export type DualStackMap<T> = {
  ipv4?: T;
  ipv6?: T;
};

export function normalizeDualStack<T extends { ipVersion?: string }>(
  rawJson: string | null | undefined,
  isLegacySingle: (obj: Record<string, unknown>) => boolean
): DualStackMap<T> | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if ('ipv4' in parsed || 'ipv6' in parsed) {
      const res: DualStackMap<T> = {};
      if (parsed.ipv4) res.ipv4 = parsed.ipv4 as T;
      if (parsed.ipv6) res.ipv6 = parsed.ipv6 as T;
      return res.ipv4 || res.ipv6 ? res : null;
    }
    if (isLegacySingle(parsed)) {
      const ver = parsed.ipVersion === 'ipv6' ? 'ipv6' : 'ipv4';
      return { [ver]: parsed as T };
    }
    return null;
  } catch {
    return null;
  }
}

export function mergeDualStackJson<T extends { ipVersion?: string }>(
  existingJson: string | null | undefined,
  ipVersion: 'ipv4' | 'ipv6',
  report: T,
  isLegacySingle: (obj: Record<string, unknown>) => boolean
): string {
  const existing = normalizeDualStack<T>(existingJson, isLegacySingle) || {};
  return JSON.stringify({
    ...existing,
    [ipVersion]: report
  });
}
