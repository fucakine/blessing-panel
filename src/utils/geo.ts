import type { DbAdapter } from '../types/index.js';

export interface GeoSourceResult {
  source: string;
  city: string;
  countryCode: string;
  formatted: string; // "City, CC"
}

export interface GeoCandidate {
  value: string; // "Los Angeles, US"
  city: string;
  countryCode: string;
  count: number;
  sources: string[];
}

const CITY_IATA_MAP: Record<string, string> = {
  'los angeles': 'LAX',
  'san jose': 'SJC',
  'san francisco': 'SFO',
  'seattle': 'SEA',
  'new york': 'NYC',
  'ashburn': 'IAD',
  'chicago': 'ORD',
  'dallas': 'DFW',
  'miami': 'MIA',
  'atlanta': 'ATL',
  'phoenix': 'PHX',
  'las vegas': 'LAS',
  'denver': 'DEN',
  'boston': 'BOS',
  'santa clara': 'SJC',
  'fremont': 'SJC',
  'piscataway': 'EWR',
  'buffalo': 'BUF',
  'toronto': 'YYZ',
  'vancouver': 'YVR',
  'montreal': 'YUL',
  'hong kong': 'HKG',
  'tokyo': 'TYO',
  'osaka': 'OSA',
  'singapore': 'SIN',
  'seoul': 'ICN',
  'taipei': 'TPE',
  'shanghai': 'SHA',
  'beijing': 'BJS',
  'guangzhou': 'CAN',
  'shenzhen': 'SZX',
  'hangzhou': 'HGH',
  'chengdu': 'CTU',
  'chongqing': 'CKG',
  'wuhan': 'WUH',
  'nanjing': 'NKG',
  'qingdao': 'TAO',
  'jinan': 'TNA',
  'fuzhou': 'FOC',
  'xiamen': 'XMN',
  'london': 'LON',
  'frankfurt': 'FRA',
  'amsterdam': 'AMS',
  'paris': 'PAR',
  'moscow': 'MOW',
  'zurich': 'ZRH',
  'madrid': 'MAD',
  'milan': 'MIL',
  'rome': 'ROM',
  'stockholm': 'STO',
  'warsaw': 'WAW',
  'vienna': 'VIE',
  'dublin': 'DUB',
  'falkenstein': 'FRA',
  'nuremberg': 'NUE',
  'helsinki': 'HEL',
  'sydney': 'SYD',
  'melbourne': 'MEL',
  'bangkok': 'BKK',
  'kuala lumpur': 'KUL',
  'manila': 'MNL',
  'jakarta': 'CGK',
  'ho chi minh city': 'SGN',
  'hanoi': 'HAN',
  'mumbai': 'BOM',
  'new delhi': 'DEL',
  'dubai': 'DXB',
  'istanbul': 'IST',
  'johannesburg': 'JNB',
  'sao paulo': 'SAO'
};

export function cityToThreeLetterCode(city: string): string {
  const cleaned = city.trim().toLowerCase();
  if (!cleaned) return 'VPS';
  if (CITY_IATA_MAP[cleaned]) {
    return CITY_IATA_MAP[cleaned];
  }
  const letters = cleaned.replace(/[^a-z]/g, '').toUpperCase();
  return (letters.slice(0, 3) || 'VPS').padEnd(3, 'X');
}

export function aggregateGeoResults(items: GeoSourceResult[]): GeoCandidate[] {
  const map = new Map<string, GeoCandidate>();

  for (const item of items) {
    const city = item.city.trim();
    const cc = item.countryCode.trim().toUpperCase();
    if (!city || !cc || cc.length !== 2) continue;

    const value = `${city}, ${cc}`;
    const existing = map.get(value);
    if (existing) {
      existing.count += 1;
      if (!existing.sources.includes(item.source)) {
        existing.sources.push(item.source);
      }
    } else {
      map.set(value, {
        value,
        city,
        countryCode: cc,
        count: 1,
        sources: [item.source]
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

export async function generateNextCityHostname(
  db: DbAdapter,
  city: string,
  excludeVpsId?: number
): Promise<string> {
  const code = cityToThreeLetterCode(city);
  const rows = await db.queryAll<{ id: number; name: string }>(
    `SELECT id, name FROM vps_assets WHERE name LIKE ?`,
    [`${code}%`]
  );

  let maxNum = 0;
  const re = new RegExp(`^${code}(\\d+)$`, 'i');
  for (const row of rows) {
    if (excludeVpsId !== undefined && row.id === excludeVpsId) continue;
    const m = row.name.trim().match(re);
    if (m) {
      const n = Number(m[1]);
      if (n > maxNum) maxNum = n;
    }
  }

  const next = maxNum + 1;
  return `${code}${String(next).padStart(2, '0')}`;
}
