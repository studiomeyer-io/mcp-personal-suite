/**
 * HTTPS GET for a caller-supplied URL that must point at the public internet.
 *
 * `fetch()` cannot be used for this: it resolves the name again after any check
 * we make, so a name can pass the check and then connect to 127.0.0.1 (DNS
 * rebinding), and it follows redirects to hosts nobody checked. Here the address
 * is checked inside the lookup of the connection itself, and every redirect goes
 * through the same checks as the first URL.
 */

import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { isPrivateAddress, isPrivateHostname } from './net-guard.js';

const PRIVATE_TARGET = 'Download from private/internal addresses is not allowed';

export interface PublicFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Test seams. Production callers leave both unset. */
  lookup?: LookupFunction;
  request?: typeof httpsRequest;
}

/** DNS lookup that fails when any returned address is private or reserved. */
export function createGuardedLookup(resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
        callback(new Error(PRIVATE_TARGET), '', 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function parsePublicHttpsUrl(rawUrl: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(rawUrl, base);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (url.protocol !== 'https:') throw new Error('Only HTTPS URLs are allowed');
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  if (isPrivateHostname(url.hostname)) throw new Error(PRIVATE_TARGET);
  return url;
}

async function readCapped(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) {
      response.destroy();
      throw new Error(`Response is larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Fetch a public HTTPS URL. Throws on a private target, a non-2xx status or an oversized body. */
export async function fetchPublicHttps(rawUrl: string, options: PublicFetchOptions): Promise<Buffer> {
  const {
    maxBytes,
    timeoutMs = 30_000,
    maxRedirects = 3,
    lookup = createGuardedLookup(),
    request = httpsRequest,
  } = options;
  const signal = AbortSignal.timeout(timeoutMs);
  let url = parsePublicHttpsUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = url;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          hostname: target.hostname.replace(/^\[|\]$/g, ''),
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          // Many hosts refuse a request without a user agent. Nothing here decompresses a body.
          headers: { accept: 'image/*', 'accept-encoding': 'identity', 'user-agent': 'mcp-personal-suite' },
          agent: false,
          lookup,
          signal,
        },
        resolve,
      );
      req.on('error', reject);
      // A 101 answer hands over the bare socket, which the timeout no longer covers.
      req.on('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new Error('HTTP 101'));
      });
      req.on('close', () => reject(new Error('Connection closed without a response')));
      req.end();
    });

    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.destroy();
      // Node reads header bytes as latin1, servers send UTF-8 paths.
      url = parsePublicHttpsUrl(Buffer.from(location, 'latin1').toString('utf8'), target);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`HTTP ${status}`);
    }
    return readCapped(response, maxBytes);
  }
  throw new Error('Too many redirects');
}
