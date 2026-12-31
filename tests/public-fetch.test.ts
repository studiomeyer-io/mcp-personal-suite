import { createServer, request as httpRequest, type RequestListener } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import type { lookup as dnsLookup, LookupAddress } from 'node:dns';
import type { request as httpsRequest } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPrivateAddress } from '../src/lib/net-guard.js';
import { createGuardedLookup, fetchPublicHttps } from '../src/lib/public-fetch.js';

const servers: Array<() => void> = [];
afterEach(() => servers.splice(0).forEach((close) => close()));

/** A local HTTP server stands in for the public host; the lookup points every name at it. */
async function serve(handler: RequestListener) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.headers.host} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(() => server.close());
  const { port } = server.address() as AddressInfo;
  const toServer: LookupFunction = (_host, options, callback) =>
    options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
  const seams = { request: httpRequest as unknown as typeof httpsRequest, lookup: toServer };
  return { origin: `https://images.example:${port}`, port, requests, seams };
}

function resolverFor(addresses: string[]): typeof dnsLookup {
  const list: LookupAddress[] = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  return ((_host: string, _options: unknown, callback: (err: null, list: LookupAddress[]) => void) =>
    callback(null, list)) as unknown as typeof dnsLookup;
}

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '169.254.169.254', '192.0.0.192',
    '::1', '::', '::7f00:1', '0:0:0:0:0:0:0:1', 'fd00:ec2::254', 'fe80::1%eth0', 'febf::1', 'ff02::1',
    '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:0:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '64:ff9b:1::a9fe:a9fe', '2002:a9fe:a9fe::1',
    'not-an-ip', '',
  ])('refuses %s', (address) => expect(isPrivateAddress(address)).toBe(true));

  // Some VPN and proxy clients hand out addresses from 198.18.0.0/15 for every name.
  it.each(['1.1.1.1', '192.0.1.1', '198.18.0.5', '2606:4700:4700::1111', '::ffff:1.1.1.1', '64:ff9b::101:101'])(
    'accepts %s',
    (address) => expect(isPrivateAddress(address)).toBe(false),
  );
});

describe('createGuardedLookup', () => {
  const run = (addresses: string[], all: boolean) =>
    new Promise<unknown[]>((resolve) =>
      createGuardedLookup(resolverFor(addresses))('images.example', { all }, (...args) => resolve(args)),
    );

  it('passes public addresses on in both callback shapes', async () => {
    expect(await run(['1.1.1.1'], true)).toEqual([null, [{ address: '1.1.1.1', family: 4 }]]);
    expect(await run(['1.1.1.1'], false)).toEqual([null, '1.1.1.1', 4]);
  });

  it.each([[['127.0.0.1']], [['1.1.1.1', '169.254.169.254']], [['64:ff9b::a9fe:a9fe']], [[]]])(
    'fails for %j',
    async (addresses) => expect((await run(addresses, true))[0]).toBeInstanceOf(Error),
  );
});

describe('fetchPublicHttps', () => {
  it('returns the body and follows a relative redirect', async () => {
    const { origin, requests, seams } = await serve((req, res) => {
      if (req.url === '/a') res.writeHead(302, { location: '/b?c=1' }).end();
      else res.end('image');
    });
    expect((await fetchPublicHttps(`${origin}/a`, { maxBytes: 100, ...seams })).toString()).toBe('image');
    expect(requests.map((r) => r.split(' ')[1])).toEqual(['/a', '/b?c=1']);
  });

  it('reads a UTF-8 path in a redirect and identifies itself', async () => {
    const headers: Array<string | undefined> = [];
    const { origin, requests, seams } = await serve((req, res) => {
      headers.push(req.headers['user-agent'], req.headers['accept-encoding'] as string);
      if (req.url === '/a') {
        res.writeHead(302, { location: Buffer.from('/bäh.png').toString('latin1') }).end();
      } else res.end('image');
    });
    await fetchPublicHttps(`${origin}/a`, { maxBytes: 100, ...seams });
    expect(requests[1]).toContain(' /b%C3%A4h.png');
    expect(headers.slice(0, 2)).toEqual(['mcp-personal-suite', 'identity']);
  });

  it('fails on a protocol switch and on a closed connection instead of hanging', async () => {
    const { origin, seams } = await serve((req) => {
      if (req.url === '/101') {
        req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      } else req.socket.destroy();
    });
    await expect(fetchPublicHttps(`${origin}/101`, { maxBytes: 100, ...seams })).rejects.toThrow('HTTP 101');
    await expect(fetchPublicHttps(`${origin}/gone`, { maxBytes: 100, ...seams })).rejects.toThrow();
  });

  it('does not connect when the name resolves to a private address', async () => {
    const { origin, requests, seams } = await serve((_req, res) => res.end('secret'));
    const lookup = createGuardedLookup(resolverFor(['127.0.0.1']));
    await expect(fetchPublicHttps(origin, { maxBytes: 100, ...seams, lookup })).rejects.toThrow('private/internal');
    expect(requests).toEqual([]);
  });

  it.each([
    'http://images.example/a.png', 'file:///etc/passwd', 'https://user:pw@images.example/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://localhost/', 'https://[::1]/',
    'https://[::ffff:169.254.169.254]/', 'https://metadata.google.internal/', 'nonsense',
  ])('refuses %s before any request', async (url) => {
    const request = vi.fn();
    await expect(
      fetchPublicHttps(url, { maxBytes: 100, request: request as unknown as typeof httpsRequest }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['https://127.0.0.1/latest/meta-data/', 'http://images.example/', 'https://[::1]/'])(
    'refuses a redirect to %s',
    async (location) => {
      const { origin, requests, seams } = await serve((_req, res) => res.writeHead(302, { location }).end());
      await expect(fetchPublicHttps(origin, { maxBytes: 100, ...seams })).rejects.toThrow();
      expect(requests).toHaveLength(1);
    },
  );

  it('stops on endless redirects, error statuses, oversized bodies and stalled servers', async () => {
    const { origin, requests, seams } = await serve((req, res) => {
      if (req.url === '/loop') res.writeHead(302, { location: '/loop' }).end();
      else if (req.url === '/403') res.writeHead(403).end();
      else if (req.url === '/big') res.end('x'.repeat(101));
      else res.write('x');
    });
    const get = (path: string) => fetchPublicHttps(origin + path, { maxBytes: 100, timeoutMs: 500, ...seams });
    await expect(get('/loop')).rejects.toThrow('Too many redirects');
    expect(requests).toHaveLength(4);
    await expect(get('/403')).rejects.toThrow('HTTP 403');
    await expect(get('/big')).rejects.toThrow('larger than 100 bytes');
    await expect(get('/stall')).rejects.toThrow();
  });
});
