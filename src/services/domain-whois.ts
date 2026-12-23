export interface RegistrantContact {
  name?: string;
  org?: string;
  email?: string;
  phone?: string;
}

export interface DomainWhoisResult {
  ok: boolean;
  registrar: string;
  registrarUrl: string;
  status: string;
  registeredAt: string;
  expiresAt: string;
  whoisUpdatedAt: string;
  nameservers: string[];
  registrantContact: RegistrantContact;
  whoisRaw: string;
  error?: string;
}

const REGISTRAR_URLS: Array<[RegExp, string]> = [
  [/cloudflare/i, 'https://dash.cloudflare.com/'],
  [/namecheap/i, 'https://ap.www.namecheap.com/'],
  [/spaceship/i, 'https://www.spaceship.com/'],
  [/porkbun/i, 'https://porkbun.com/account/domainsSpeedy'],
  [/godaddy/i, 'https://dcc.godaddy.com/control/portfolio'],
  [/namesilo/i, 'https://www.namesilo.com/account_domains.php'],
  [/dynadot/i, 'https://www.dynadot.com/account/domain/name/list.html'],
  [/gandi/i, 'https://admin.gandi.net/'],
  [/ovh/i, 'https://www.ovh.com/manager/'],
  [/upflare/i, 'https://upflare.com/'],
  [/crazy\s*domains|dreamscape\s+networks/i, 'https://www.crazydomains.com/'],
  [/squarespace|google\s*domains/i, 'https://account.squarespace.com/domains'],
  [/name\.com/i, 'https://www.name.com/account/domain'],
  [/hover/i, 'https://www.hover.com/control_panel'],
  [/sav\.com|\bsav\b/i, 'https://www.sav.com/domains'],
  [/epik/i, 'https://registrar.epik.com/'],
  [/njalla/i, 'https://njal.la/domains/'],
  [/ionos|1&1/i, 'https://my.ionos.com/domains'],
  [/network\s*solutions/i, 'https://www.networksolutions.com/'],
  [/dreamhost/i, 'https://panel.dreamhost.com/'],
  [/amazon|aws|route\s*53/i, 'https://console.aws.amazon.com/route53/'],
  [/gransy/i, 'https://subreg.cz/'],
  [/west\.cn|西部数码|成都西维数码|chengdu\s+west\s+dimension/i, 'https://www.west.cn/']
];

const REGISTRAR_BRAND_ALIASES: Array<[RegExp, string]> = [
  [/成都西维数码|chengdu\s+west\s+dimension|west\.cn|西部数码/i, '西部数码'],
  [/cloudflare/i, 'Cloudflare'],
  [/namecheap/i, 'Namecheap'],
  [/porkbun/i, 'Porkbun'],
  [/spaceship/i, 'Spaceship'],
  [/godaddy/i, 'GoDaddy'],
  [/namesilo/i, 'NameSilo'],
  [/dynadot/i, 'Dynadot'],
  [/gandi/i, 'Gandi'],
  [/ovh/i, 'OVHcloud'],
  [/upflare/i, 'Upflare'],
  [/crazy\s*domains|dreamscape\s+networks/i, 'Crazy Domains'],
  [/squarespace/i, 'Squarespace Domains'],
  [/name\.com/i, 'Name.com'],
  [/hover/i, 'Hover'],
  [/sav\.com|\bsav\b/i, 'Sav.com'],
  [/njalla/i, 'Njalla'],
  [/ionos|1&1/i, 'IONOS'],
  [/amazon|aws|route\s*53/i, 'AWS Route 53'],
  [/gransy/i, 'Gransy']
];

export function normalizeRegistrarName(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  for (const [re, brand] of REGISTRAR_BRAND_ALIASES) {
    if (re.test(s)) return brand;
  }
  let cleaned = s;
  for (let i = 0; i < 3; i++) {
    const next = cleaned
      .replace(
        /[,\s]+(?:co\.?\s*,?\s*ltd\.?|inc\.?|incorporated|fz-?llc|l\.l\.c\.?|llc|ltd\.?|limited|corp\.?|corporation|gmbh|s\.r\.o\.?|s\.a\.?|sas|b\.v\.?|pty\.?\s*ltd\.?|pte\.?\s*ltd\.?|plc|ag|nv|ab|oy|aps|k\.k\.?)\.?\s*$/i,
        ''
      )
      .replace(/[,\s]+$/g, '')
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned || s;
}

export function resolveRegistrarUrl(registrar: string, customUrl?: string): string {
  if (customUrl && customUrl.trim()) return customUrl.trim();
  const r = (registrar || '').trim();
  if (!r) return '';
  for (const [re, url] of REGISTRAR_URLS) {
    if (re.test(r)) return url;
  }
  return '';
}

function toIsoDate(input?: string): string {
  if (!input) return '';
  const m = String(input).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(input);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toISOString().slice(0, 10);
}

function cleanContactField(val?: string, kind: 'text' | 'email' | 'phone' = 'text'): string {
  if (!val) return '';
  let s = String(val).trim();
  if (kind === 'phone') s = s.replace(/^tel:/i, '').trim();
  if (kind === 'email') s = s.replace(/^mailto:/i, '').trim();
  if (!s || /^[-._\s]+$/.test(s)) return '';
  const low = s.toLowerCase();
  if (
    /^(n\/a|na|none|null|unknown|redacted|masked|hidden|unavailable)$/i.test(low) ||
    /redacted|privacy|protected|withheld|whoisguard|domains\s*by\s*proxy|statutory\s*masking|not\s*disclosed|please\s*query|select\s*contact|data\s*protected|gdpr|perfect\s*privacy|anonymize|private\s*registration|contact\s*domain\s*holder/i.test(
      low
    )
  ) {
    return '';
  }
  if (kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return '';
  if (kind === 'phone' && !/\d{4,}/.test(s)) return '';
  return s;
}

function extractVcardFn(vcardArray: unknown): string {
  if (!Array.isArray(vcardArray) || vcardArray.length < 2 || !Array.isArray(vcardArray[1])) return '';
  for (const prop of vcardArray[1]) {
    if (Array.isArray(prop) && (prop[0] === 'fn' || prop[0] === 'org') && typeof prop[3] === 'string') {
      return prop[3].trim();
    }
  }
  return '';
}

function extractVcardContact(vcardArray: unknown): RegistrantContact {
  const out: RegistrantContact = {};
  if (!Array.isArray(vcardArray) || vcardArray.length < 2 || !Array.isArray(vcardArray[1])) return out;
  for (const prop of vcardArray[1]) {
    if (!Array.isArray(prop) || typeof prop[3] !== 'string') continue;
    const key = prop[0];
    const val = prop[3];
    if (key === 'fn' && !out.name) {
      const c = cleanContactField(val, 'text');
      if (c) out.name = c;
    } else if (key === 'org' && !out.org) {
      const c = cleanContactField(val, 'text');
      if (c) out.org = c;
    } else if (key === 'email' && !out.email) {
      const c = cleanContactField(val, 'email');
      if (c) out.email = c;
    } else if (key === 'tel' && !out.phone) {
      const c = cleanContactField(val, 'phone');
      if (c) out.phone = c;
    }
  }
  return out;
}

async function queryRdap(domain: string): Promise<DomainWhoisResult | null> {
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      headers: { Accept: 'application/rdap+json, application/json', 'User-Agent': 'Blessing/1.0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ldhName?: string;
      status?: string[];
      events?: Array<{ eventAction?: string; eventDate?: string }>;
      nameservers?: Array<{ ldhName?: string }>;
      entities?: Array<{ roles?: string[]; vcardArray?: unknown; links?: Array<{ href?: string; rel?: string }> }>;
      secureDNS?: { delegationSigned?: boolean };
    };

    let registrar = '';
    let registrarUrl = '';
    const registrantContact: RegistrantContact = {};
    for (const ent of data.entities || []) {
      if (ent.roles?.includes('registrar')) {
        registrar = extractVcardFn(ent.vcardArray) || registrar;
        const altLink = ent.links?.find((l) => l.rel === 'alternate' || l.rel === 'related')?.href;
        if (altLink && /^https?:\/\//i.test(altLink)) registrarUrl = altLink;
      }
      if (ent.roles?.includes('registrant')) {
        const c = extractVcardContact(ent.vcardArray);
        if (c.name && !registrantContact.name) registrantContact.name = c.name;
        if (c.org && !registrantContact.org) registrantContact.org = c.org;
        if (c.email && !registrantContact.email) registrantContact.email = c.email;
        if (c.phone && !registrantContact.phone) registrantContact.phone = c.phone;
      }
    }

    let registeredAt = '';
    let expiresAt = '';
    let lastUpdatedAt = '';
    for (const ev of data.events || []) {
      const action = (ev.eventAction || '').toLowerCase();
      if (action === 'registration') registeredAt = toIsoDate(ev.eventDate);
      else if (action === 'expiration') expiresAt = toIsoDate(ev.eventDate);
      else if (action === 'last changed' || action === 'last update of rdap database') {
        if (!lastUpdatedAt) lastUpdatedAt = toIsoDate(ev.eventDate);
      }
    }

    const normalizedRegistrar = normalizeRegistrarName(registrar);
    const nameservers = (data.nameservers || [])
      .map((n) => (n.ldhName || '').toLowerCase().trim())
      .filter(Boolean);
    const status = (data.status || []).slice(0, 4).join(', ');
    if (!registrarUrl) registrarUrl = resolveRegistrarUrl(normalizedRegistrar);

    const summaryLines = [
      `Domain: ${data.ldhName || domain}`,
      normalizedRegistrar ? `Registrar: ${normalizedRegistrar}` : '',
      registeredAt ? `Creation Date: ${registeredAt}` : '',
      expiresAt ? `Registry Expiry Date: ${expiresAt}` : '',
      lastUpdatedAt ? `Updated Date: ${lastUpdatedAt}` : '',
      status ? `Domain Status: ${status}` : '',
      data.secureDNS?.delegationSigned !== undefined
        ? `DNSSEC: ${data.secureDNS.delegationSigned ? 'signedDelegation' : 'unsigned'}`
        : '',
      ...nameservers.map((ns) => `Name Server: ${ns}`)
    ].filter(Boolean);

    return {
      ok: true,
      registrar: normalizedRegistrar,
      registrarUrl,
      status,
      registeredAt,
      expiresAt,
      whoisUpdatedAt: lastUpdatedAt,
      nameservers,
      registrantContact,
      whoisRaw: summaryLines.join('\n')
    };
  } catch {
    return null;
  }
}

async function queryTcpWhoisNode(domain: string): Promise<DomainWhoisResult | null> {
  const netMod = ['node', 'net'].join(':');
  let net: typeof import('node:net');
  try {
    net = (await import(netMod)) as typeof import('node:net');
  } catch {
    return null;
  }

  const rawWhois = (server: string, query: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: server, port: 43 });
      let out = '';
      sock.setTimeout(5000);
      sock.on('connect', () => sock.write(`${query}\r\n`));
      sock.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      sock.on('timeout', () => {
        sock.destroy();
        reject(new Error('WHOIS timeout'));
      });
      sock.on('error', (err) => reject(err));
      sock.on('end', () => resolve(out));
    });

  try {
    const iana = await rawWhois('whois.iana.org', domain);
    const referMatch = iana.match(/^refer:\s*(\S+)/im);
    const server = referMatch?.[1]?.trim();
    if (!server) return null;

    let body = await rawWhois(server, domain);
    const subWhois = body.match(/Registrar WHOIS Server:\s*(\S+)/i)?.[1]?.trim();
    if (subWhois && subWhois !== server && !subWhois.includes('://')) {
      try {
        const subBody = await rawWhois(subWhois, domain);
        if (subBody.length > 80) body = subBody;
      } catch {
        // keep registry body
      }
    }

    const rawRegistrar =
      body.match(/Registrar:\s*(.+)/i)?.[1]?.trim() ||
      body.match(/Sponsoring Registrar:\s*(.+)/i)?.[1]?.trim() ||
      '';
    const registrar = normalizeRegistrarName(rawRegistrar);
    const regDateRaw =
      body.match(/(?:Creation Date|Registration Time|Registered on)[:\s]+([^\r\n]+)/i)?.[1]?.trim() || '';
    const expDateRaw =
      body.match(/(?:Registry Expiry Date|Registrar Registration Expiration Date|Expiration Time|Expiry date|paid-till)[:\s]+([^\r\n]+)/i)?.[1]?.trim() || '';
    const updDateRaw =
      body.match(/(?:Updated Date|Last Updated|Last Modified|Modified Date)[:\s]+([^\r\n]+)/i)?.[1]?.trim() || '';
    const nsMatches = Array.from(body.matchAll(/Name Server:\s*([^\s\r\n]+)/gi))
      .map((m) => m[1].toLowerCase())
      .filter(Boolean);
    const statusMatches = Array.from(body.matchAll(/Domain Status:\s*([^\s\r\n]+)/gi))
      .map((m) => m[1])
      .slice(0, 4);

    const registrantContact: RegistrantContact = {};
    const regName = cleanContactField(
      body.match(/(?:Registrant Name|Registrant|Holder of domain name)[:\s]+([^\r\n]+)/i)?.[1],
      'text'
    );
    const regOrg = cleanContactField(
      body.match(/(?:Registrant Organization|Registrant Org)[:\s]+([^\r\n]+)/i)?.[1],
      'text'
    );
    const regEmail = cleanContactField(
      body.match(/(?:Registrant Email|Registrant Contact Email)[:\s]+([^\r\n]+)/i)?.[1],
      'email'
    );
    const regPhone = cleanContactField(
      body.match(/(?:Registrant Phone|Registrant Phone Number)[:\s]+([^\r\n]+)/i)?.[1],
      'phone'
    );
    if (regName) registrantContact.name = regName;
    if (regOrg) registrantContact.org = regOrg;
    if (regEmail) registrantContact.email = regEmail;
    if (regPhone) registrantContact.phone = regPhone;

    return {
      ok: true,
      registrar,
      registrarUrl: resolveRegistrarUrl(registrar),
      status: statusMatches.join(', '),
      registeredAt: toIsoDate(regDateRaw),
      expiresAt: toIsoDate(expDateRaw),
      whoisUpdatedAt: toIsoDate(updDateRaw),
      nameservers: Array.from(new Set(nsMatches)),
      registrantContact,
      whoisRaw: body.slice(0, 8000)
    };
  } catch {
    return null;
  }
}

export async function lookupDomainWhois(domain: string, runtime: 'node' | 'cloudflare-workers'): Promise<DomainWhoisResult> {
  const rdap = await queryRdap(domain);
  if (rdap) return rdap;

  if (runtime === 'node') {
    const tcp = await queryTcpWhoisNode(domain);
    if (tcp) return tcp;
  }

  return {
    ok: false,
    registrar: '',
    registrarUrl: '',
    status: '',
    registeredAt: '',
    expiresAt: '',
    whoisUpdatedAt: '',
    nameservers: [],
    registrantContact: {},
    whoisRaw: '',
    error: 'RDAP / WHOIS 查询失败或暂不支持该后缀'
  };
}
