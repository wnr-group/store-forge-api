import { domainToASCII } from 'node:url';

/** Same shape the database enforces (`store_domains_domain_check`). */
const DOMAIN_PATTERN =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;

/** Hosts a customer can never attach: the platform's own and local/test names. */
const ALWAYS_RESERVED = ['lvh.me', 'localhost', 'vercel.app'];

/** TXT records are published here, so the apex's own TXT records (SPF, site verification...) stay untouched. */
export const VERIFICATION_LABEL = '_storeforge-verify';
export const VERIFICATION_VALUE_PREFIX = 'storeforge-verify=';

export const verificationHost = (domain: string) =>
  `${VERIFICATION_LABEL}.${domain}`;
export const verificationValue = (token: string) =>
  `${VERIFICATION_VALUE_PREFIX}${token}`;

export type DomainProblem = 'empty' | 'has_port' | 'invalid' | 'reserved';

/**
 * Turns what a person typed into the one spelling that is stored and compared: lower case, no scheme, no path, no trailing
 * dot, internationalized names in their ASCII (punycode) form. Ports and credentials are refused rather than dropped, so
 * "shop.com:8080" never silently becomes "shop.com".
 */
export function normalizeDomain(
  input: string,
  rootDomain?: string,
): { domain: string } | { problem: DomainProblem } {
  let host = input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '');
  host = host.split(/[/?#]/, 1)[0] ?? '';
  if (!host) return { problem: 'empty' };
  if (host.includes('@')) return { problem: 'invalid' };
  if (host.includes(':')) return { problem: 'has_port' };
  host = host.replace(/\.+$/, '');
  const ascii = domainToASCII(host);
  if (!ascii || ascii.length > 253 || !DOMAIN_PATTERN.test(ascii))
    return { problem: 'invalid' };
  return isReservedDomain(ascii, rootDomain)
    ? { problem: 'reserved' }
    : { domain: ascii };
}

export function isReservedDomain(domain: string, rootDomain?: string) {
  const roots = [...ALWAYS_RESERVED];
  // The configured root may carry a port locally ("lvh.me:3000").
  const root = rootDomain?.split(':', 1)[0]?.replace(/^\.+/, '');
  if (root) roots.push(root);
  return roots.some((r) => domain === r || domain.endsWith(`.${r}`));
}

/** An address a customer's domain must never make the server connect to (loopback, private, link-local, ...). IPv4 only. */
export function isPublicIPv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return false;
  const [a, b] = p;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}
