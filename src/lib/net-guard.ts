/**
 * Network egress guard — shared SSRF helper.
 *
 * Two SSRF surfaces in this codebase build their own private-host check:
 *   - `validateSearxngUrl` (src/modules/search/engines.ts) — fetches an
 *     arbitrary, user/tenant-supplied SearXNG base URL. No allowlist, so a
 *     bypass here is a *reachable* SSRF (probe internal services, hit cloud
 *     metadata at 169.254.169.254).
 *   - `validateDownloadUrl` (src/modules/image/index.ts) — has a CDN
 *     allowlist on top, but still runs the private-host check as a layer.
 *
 * Both previously matched a regex against `url.hostname`. That misses the
 * IPv6-mapped-IPv4 form: `https://[::ffff:169.254.169.254]/…` normalises to
 * hostname `[::ffff:a9fe:a9fe]`, which `/^169\.254\./` never matches — a
 * textbook SSRF-to-metadata bypass. Decimal / octal / hex IPv4 (`2130706433`,
 * `0x7f000001`, `0177.0.0.1`, `127.1`) are *not* a problem because the WHATWG
 * URL parser normalises those to dotted-quad before we see `hostname`, but the
 * v6-mapped form is left untouched.
 *
 * This module centralises the check so both surfaces share one correct,
 * tested implementation. `src/lib/public-fetch.ts` applies the same address
 * check to the resolved addresses of an arbitrary public host.
 */

import { BlockList, isIP } from 'node:net';

/** Strip the surrounding brackets the URL parser keeps on IPv6 hostnames. */
function unwrapIpv6(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

/**
 * If `host` is (or embeds) an IPv4 address, return it in dotted-quad form.
 * Handles the plain dotted form and the IPv6-mapped/compat forms
 * (`::ffff:a.b.c.d`, `::ffff:7f00:1`, `::a.b.c.d`). Returns undefined when the
 * host is not an IPv4 / v4-mapped address (e.g. a real DNS name or a genuine
 * global IPv6 address).
 */
export function extractIpv4(rawHost: string): string | undefined {
  const host = unwrapIpv6(rawHost.toLowerCase());

  // Already dotted-quad (URL parser normalises decimal/hex/octal to this).
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host;

  // IPv6-mapped/compat IPv4 with the embedded address in dotted form:
  //   ::ffff:127.0.0.1   /   ::127.0.0.1
  const dotted = host.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];

  // IPv6-mapped IPv4 with the address as two hex groups:
  //   ::ffff:7f00:1  ->  127.0.0.1
  //   ::ffff:a9fe:a9fe -> 169.254.169.254
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }

  return undefined;
}

/** True when a dotted-quad IPv4 string falls in a private / reserved range. */
export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    // Not a parseable IPv4 — caller decides; treat as "not provably private".
    return false;
  }
  const [a, b, c] = parts;
  return (
    a === 0 ||                                   // 0.0.0.0/8 ("this host")
    a === 10 ||                                  // 10.0.0.0/8
    a === 127 ||                                 // 127.0.0.0/8 loopback
    (a === 169 && b === 254) ||                  // 169.254.0.0/16 link-local + cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||         // 172.16.0.0/12
    (a === 192 && b === 168) ||                  // 192.168.0.0/16
    (a === 192 && b === 0 && c === 0) ||         // 192.0.0.0/24, Oracle Cloud metadata is 192.0.0.192
    (a === 100 && b >= 64 && b <= 127) ||        // 100.64.0.0/10 CGNAT
    a >= 224                                      // 224.0.0.0/4 multicast + 240/4 reserved
  );
}

const RESERVED_IPV6 = new BlockList();
for (const [net, prefix] of [
  ['::', 96],           // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT)
  ['100::', 64],        // discard-only
  ['2001::', 23],       // IETF protocol assignments, includes Teredo
  ['2001:db8::', 32],   // documentation
  ['2002::', 16],       // 6to4
  ['fc00::', 7],        // ULA
  ['fe80::', 10],       // link-local
  ['fec0::', 10],       // former site-local
  ['ff00::', 8],        // multicast
] as const) {
  RESERVED_IPV6.addSubnet(net, prefix, 'ipv6');
}

/**
 * True when an IP address literal must not be contacted: private or reserved,
 * including when it is wrapped in an IPv6 form. Anything that is not an IP
 * address counts as private.
 */
export function isPrivateAddress(rawAddress: string): boolean {
  const literal = unwrapIpv6(rawAddress.toLowerCase()).split('%')[0];
  const family = isIP(literal);
  if (family === 4) return isPrivateIpv4(literal);
  if (family !== 6) return true;
  // The URL parser gives every spelling of an address the same compressed form.
  const address = unwrapIpv6(new URL(`http://[${literal}]/`).hostname);
  // Behind DNS64 every IPv4-only site resolves into 64:ff9b::/96, so there the
  // embedded address decides. Mapped addresses (::ffff:0:0/96) work the same way.
  const embedded = extractIpv4(address.replace(/^64:ff9b::(?=[0-9a-f]+:[0-9a-f]+$)/, '::ffff:'));
  if (embedded) return isPrivateIpv4(embedded);
  return address.startsWith('64:ff9b:') || RESERVED_IPV6.check(address, 'ipv6');
}

/**
 * Decide whether a URL hostname points at a private / internal / loopback
 * destination that must never be fetched server-side.
 *
 * Covers: literal loopback names, `.localhost` / `.local` / `.internal`
 * suffixes, all private + reserved IPv4 ranges (including via decimal/hex/octal
 * normalisation done by the URL parser), IPv6 loopback / ULA / link-local, and
 * — the gap this module exists to close — IPv6-mapped IPv4 addresses.
 */
export function isPrivateHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase();
  const bare = unwrapIpv6(hostname);

  // Hostname-based loopback / internal suffixes.
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return true;
  }

  // IPv6 literals: loopback, ULA, link-local and the ranges that embed IPv4.
  if (isIP(bare) === 6) return isPrivateAddress(bare);

  // IPv4, including decimal/hex/octal (already normalised).
  const ipv4 = extractIpv4(hostname);
  if (ipv4) return isPrivateIpv4(ipv4);

  return false;
}
