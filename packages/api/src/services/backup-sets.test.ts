// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { containsOf, groupIntoSets, missingParts, newestSets } from './backup-sets.js';
import { collectServerSettings, settingsToPutBack } from './server-settings-copy.js';

const file = (name: string, at: number) => ({ name, at });
const sets = (files: Array<{ name: string; at: number }>) => groupIntoSets(files, (f) => f.name, (f) => f.at);

describe('backup sets', () => {
  it('the newest COMPLETE set of each kind counts, not a newer incomplete one', () => {
    const all = sets([
      file('b-1.part1of2.vmx', 10), file('b-1.part2of2.vmx', 11),
      file('b-2.part1of2.vmx', 20), // its second part never came
      file('d-1.vmb', 5), file('d-2.vmb', 30),
    ]);
    expect(newestSets(all).map((s) => s.name).sort()).toEqual(['b-1.vmx', 'd-2.vmb']);
    expect(all.find((s) => s.name === 'b-1.vmx')).toMatchObject({ at: 11, complete: true });
  });

  it('names the missing parts and what a backup contains', () => {
    expect(missingParts([1, 3], 4)).toEqual([2, 4]);
    expect(containsOf('backups//_system/backups/x.part1of2.vmx')).toBe('full');
    expect(containsOf('C:\\data\\backups\\_system\\x.vmb')).toBe('database');
    expect(containsOf('11111111-1111-4111-8111-111111111111/backups/x.vmb')).toBe('company');
    expect(containsOf('x.vmx')).toBe('unknown');
  });
});

describe('server settings copy', () => {
  const env = {
    SMTP_HOST: 'mail', SMTP_PASS: 'pw', PLAID_CLIENT_ID: 'c', CLOUDFLARE_TUNNEL_TOKEN: 't', PUBLIC_URL: 'https://a', PATH: '/bin', SMTP_PORT: '',
    ENCRYPTION_KEY: 'x', JWT_SECRET: 'x', PLAID_ENCRYPTION_KEY: 'x', DATABASE_URL: 'x', POSTGRES_PASSWORD: 'x', REDIS_PASSWORD: 'x', REDIS_URL: 'x',
  };
  it('never holds a key that protects stored data, nor a login of one server', () => {
    expect(collectServerSettings(env)).toEqual({ CLOUDFLARE_TUNNEL_TOKEN: 't', PLAID_CLIENT_ID: 'c', PUBLIC_URL: 'https://a', SMTP_HOST: 'mail', SMTP_PASS: 'pw' });
  });

  it('lists what the new server lacks or has otherwise', () => {
    const copied = { ...collectServerSettings(env), ENCRYPTION_KEY: 'smuggled' };
    expect(settingsToPutBack(copied, { SMTP_HOST: 'mail', PUBLIC_URL: 'https://b' })).toEqual([
      { name: 'CLOUDFLARE_TUNNEL_TOKEN', value: 't', secret: true, differs: false },
      { name: 'PLAID_CLIENT_ID', value: 'c', secret: false, differs: false },
      { name: 'PUBLIC_URL', value: 'https://a', secret: false, differs: true },
      { name: 'SMTP_PASS', value: 'pw', secret: true, differs: false },
    ]);
    expect(settingsToPutBack(undefined)).toEqual([]);
  });
});
