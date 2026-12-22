import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pinnedLookup } from './domain-verification.service.js';

describe('pinnedLookup', () => {
  it('answers with an array of addresses when Node asks for all of them', () => {
    const cb = vi.fn();
    pinnedLookup('203.0.113.7')('example.test', { all: true }, cb);
    expect(cb).toHaveBeenCalledWith(null, [
      { address: '203.0.113.7', family: 4 },
    ]);
  });

  it('answers with a single address and family otherwise', () => {
    const cb = vi.fn();
    pinnedLookup('203.0.113.7')('example.test', {}, cb);
    expect(cb).toHaveBeenCalledWith(null, '203.0.113.7', 4);
  });

  describe('through the real request path', () => {
    let server: Server | undefined;

    afterEach(async () => {
      await new Promise((resolve) => {
        if (!server) return resolve(undefined);
        server.close(resolve);
        server.closeAllConnections();
      });
      server = undefined;
    });

    it('connects to the pinned address for a hostname that does not resolve', async () => {
      server = createServer((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end('{"service":"storeforge"}');
      });
      await new Promise<void>((resolve) =>
        server!.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;

      const body = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            host: 'pinned.invalid',
            port,
            path: '/.well-known/storeforge-domain',
            lookup: pinnedLookup('127.0.0.1'),
          },
          (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (data += c));
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
        req.end();
      });

      expect(JSON.parse(body)).toEqual({ service: 'storeforge' });
    });
  });
});
