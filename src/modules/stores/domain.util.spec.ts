import { describe, expect, it } from 'vitest';
import {
  isPublicIPv4,
  normalizeDomain,
  verificationHost,
  verificationValue,
} from './domain.util.js';

describe('normalizeDomain', () => {
  it.each([
    ['www.electronics.com', 'www.electronics.com'],
    ['  WWW.Electronics.COM  ', 'www.electronics.com'],
    ['https://www.electronics.com/shop?x=1#top', 'www.electronics.com'],
    ['HTTP://electronics.com', 'electronics.com'],
    ['electronics.com.', 'electronics.com'],
    ['shop.example.co.uk', 'shop.example.co.uk'],
    ['bücher.example.com', 'xn--bcher-kva.example.com'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeDomain(input)).toEqual({ domain: expected });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['shop.com:8080', 'has_port'],
    ['user@shop.com', 'invalid'],
    ['localhost', 'invalid'],
    ['192.168.0.1', 'invalid'],
    ['no spaces.com', 'invalid'],
    ['-bad.example.com', 'invalid'],
    ['a..b.com', 'invalid'],
    [`${'a'.repeat(64)}.com`, 'invalid'],
  ])('refuses %j', (input, problem) => {
    expect(normalizeDomain(input)).toEqual({ problem });
  });

  it('refuses the platform domain, its subdomains and local names', () => {
    expect(normalizeDomain('store-forge.com', 'store-forge.com')).toEqual({
      problem: 'reserved',
    });
    expect(
      normalizeDomain('shop-abc123.store-forge.com', 'store-forge.com'),
    ).toEqual({
      problem: 'reserved',
    });
    // a configured root with a port still blocks the host
    expect(normalizeDomain('x.lvh.me', 'lvh.me:3000')).toEqual({
      problem: 'reserved',
    });
    expect(normalizeDomain('anything.vercel.app')).toEqual({
      problem: 'reserved',
    });
  });

  it('does not treat a lookalike as the platform domain', () => {
    expect(normalizeDomain('notstore-forge.com', 'store-forge.com')).toEqual({
      domain: 'notstore-forge.com',
    });
  });
});

describe('verification record', () => {
  it('is published under a dedicated label, not the apex', () => {
    expect(verificationHost('www.electronics.com')).toBe(
      '_storeforge-verify.www.electronics.com',
    );
    expect(verificationValue('abc')).toBe('storeforge-verify=abc');
  });
});

describe('isPublicIPv4', () => {
  it.each(['8.8.8.8', '76.76.21.21', '1.1.1.1', '172.15.0.1', '172.32.0.1'])(
    'accepts %s',
    (ip) => expect(isPublicIPv4(ip)).toBe(true),
  );

  it.each([
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    'not-an-ip',
    '1.2.3',
    '256.1.1.1',
  ])('refuses %s', (ip) => expect(isPublicIPv4(ip)).toBe(false));
});
