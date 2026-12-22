import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resolver } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';
import { request } from 'node:https';
import type { AppConfig } from '../../config/configuration.js';
import {
  isPublicIPv4,
  verificationHost,
  verificationValue,
} from './domain.util.js';

/** `lookup_failed` = DNS could not answer (timeout, SERVFAIL): nothing is concluded from it. `not_found` = DNS answered, no matching record. */
export type OwnershipResult = 'verified' | 'not_found' | 'lookup_failed';
/** Where the domain's routing stands. `active` = HTTPS on the domain answers as StoreForge. */
export type RoutingResult = 'pending' | 'dns_detected' | 'active';

/** Path the frontend serves on every host; the routing probe asks for it over HTTPS. */
export const PROBE_PATH = '/.well-known/storeforge-domain';

/**
 * A `lookup` that always answers with the given IPv4 address, so the connection is pinned to it. Node calls `lookup` with
 * `{ all: true }` (autoSelectFamily, the default since Node 20) and then expects an array of `{ address, family }`; without
 * `all` it expects `(address, family)`. Answering in the wrong shape fails the request with ERR_INVALID_IP_ADDRESS.
 */
export function pinnedLookup(ip: string): LookupFunction {
  return (_host, options, callback) => {
    if (options.all)
      (callback as unknown as LookupAllCallback)(null, [
        { address: ip, family: 4 },
      ]);
    else callback(null, ip, 4);
  };
}

type LookupAllCallback = (
  err: NodeJS.ErrnoException | null,
  addresses: { address: string; family: number }[],
) => void;

const DNS_TIMEOUT_MS = 3000;
const PROBE_TIMEOUT_MS = 5000;
const NOT_FOUND_CODES = new Set(['ENOTFOUND', 'ENODATA']);

/**
 * The two network checks behind a custom domain. They are SEPARATE questions:
 *  - ownership: does the domain's DNS contain the TXT record only its owner could add?
 *  - routing: is the domain really served by our host (DNS points at it AND HTTPS answers)? Adding a domain to the database
 *    does not do that: it needs the domain added to the Vercel project (certificate included) and DNS records at the registrar.
 * Kept in one injectable so tests replace it and never touch the network.
 */
@Injectable()
export class DomainVerificationService {
  private readonly logger = new Logger(DomainVerificationService.name);

  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  private resolver() {
    return new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 });
  }

  async checkOwnership(
    domain: string,
    token: string,
  ): Promise<OwnershipResult> {
    try {
      const records = await this.resolver().resolveTxt(
        verificationHost(domain),
      );
      const wanted = verificationValue(token);
      // One TXT record may be split into several strings: they are joined before comparing.
      return records.some((chunks) => chunks.join('').trim() === wanted)
        ? 'verified'
        : 'not_found';
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      return NOT_FOUND_CODES.has(code) ? 'not_found' : 'lookup_failed';
    }
  }

  /** Does DNS send the domain to our host (the configured A record, or a CNAME to the configured target)? Returns the address to probe. */
  private async dnsTarget(domain: string): Promise<string | null> {
    const { aRecord, cname } = this.config.get('customDomains', {
      infer: true,
    });
    const resolver = this.resolver();
    let addresses: string[] = [];
    try {
      addresses = await resolver.resolve4(domain);
    } catch {
      return null;
    }
    const direct = addresses.includes(aRecord);
    let viaCname = false;
    if (!direct) {
      try {
        // resolve4 follows CNAMEs, so the chain is read separately to see where it points.
        viaCname = (await resolver.resolveCname(domain)).some(
          (c) => c.replace(/\.$/, '').toLowerCase() === cname,
        );
      } catch {
        viaCname = false;
      }
    }
    if (!direct && !viaCname) return null;
    return addresses.find(isPublicIPv4) ?? null;
  }

  async checkRouting(domain: string): Promise<RoutingResult> {
    const ip = await this.dnsTarget(domain);
    if (!ip) return 'pending';
    return (await this.probe(domain, ip)) ? 'active' : 'dns_detected';
  }

  /**
   * HTTPS GET of the probe path with the certificate validated for the domain. The connection is pinned to the address DNS
   * just returned (already checked to be public), so the customer's DNS cannot point this server at an internal address,
   * and redirects are never followed.
   */
  private probe(domain: string, ip: string): Promise<boolean> {
    return new Promise((resolve) => {
      const req = request(
        {
          host: domain,
          servername: domain,
          path: PROBE_PATH,
          method: 'GET',
          headers: {
            accept: 'application/json',
            'user-agent': 'StoreForge-DomainCheck',
          },
          timeout: PROBE_TIMEOUT_MS,
          lookup: pinnedLookup(ip),
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            body += c;
            if (body.length > 2048) res.destroy();
          });
          res.on('end', () => {
            try {
              const json = JSON.parse(body) as { service?: string };
              resolve(res.statusCode === 200 && json.service === 'storeforge');
            } catch {
              resolve(false);
            }
          });
          res.on('error', () => resolve(false));
        },
      );
      req.on('timeout', () => req.destroy());
      req.on('error', (error) => {
        this.logger.debug(`routing probe for ${domain}: ${error.message}`);
        resolve(false);
      });
      req.end();
    });
  }
}
