// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect, afterEach } from 'vitest';
import { MYBOOKS_SIMPLE_MODE_POLICY, SIMPLE_MODE_DEFAULT_POLICY, type SimpleModePolicy } from '@kis-books/shared';
import {
  applySimpleModePolicyFromEnv,
  parseSimpleModePolicyEnv,
  SIMPLE_MODE_POLICY_INVALID,
} from './simple-mode-policy-env.js';
import { DesktopConfigError } from './profile.js';
import { DESKTOP_CAPABILITIES } from './capabilities.js';
import {
  getSimpleModePolicy,
  registerSimpleModePolicy,
  _resetSimpleModePolicyForTests,
} from '../services/simple-mode/policy.js';

const VALID: SimpleModePolicy = {
  exempt: ['owner', 'api_key'],
  blocked: ['invoice', 'bill', 'journal_entry'],
  edits: 'allow',
  reports: ['profit-loss', 'balance-sheet'],
};

function expectInvalid(raw: string, detail?: RegExp): void {
  let caught: unknown;
  try {
    parseSimpleModePolicyEnv(raw);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DesktopConfigError);
  const e = caught as DesktopConfigError;
  expect(e.code).toBe(SIMPLE_MODE_POLICY_INVALID);
  expect(e.message).toMatch(/^SIMPLE_MODE_POLICY is invalid: /);
  if (detail) expect(e.message).toMatch(detail);
}

afterEach(() => {
  _resetSimpleModePolicyForTests();
});

describe('parseSimpleModePolicyEnv (U-349)', () => {
  it('unset or blank is no policy', () => {
    expect(parseSimpleModePolicyEnv(undefined)).toBeNull();
    expect(parseSimpleModePolicyEnv('')).toBeNull();
    expect(parseSimpleModePolicyEnv('  \n')).toBeNull();
  });

  it('parses a valid policy, reports null included', () => {
    expect(parseSimpleModePolicyEnv(JSON.stringify(VALID))).toEqual(VALID);
    expect(parseSimpleModePolicyEnv(JSON.stringify({ ...VALID, reports: null }))).toEqual({ ...VALID, reports: null });
    expect(parseSimpleModePolicyEnv(JSON.stringify(MYBOOKS_SIMPLE_MODE_POLICY))).toEqual(MYBOOKS_SIMPLE_MODE_POLICY);
    expect(parseSimpleModePolicyEnv(JSON.stringify({ exempt: [], blocked: [], edits: 'block', reports: [] }))).toEqual({
      exempt: [],
      blocked: [],
      edits: 'block',
      reports: [],
    });
  });

  it('refuses invalid JSON', () => {
    expectInvalid('{exempt: []', /not valid JSON/);
  });

  it('refuses a root that is not an object', () => {
    for (const raw of ['null', '[]', '"invoice"', '42']) expectInvalid(raw, /\(root\)/);
  });

  it('refuses an unknown blocked kind', () => {
    expectInvalid(JSON.stringify({ ...VALID, blocked: ['invoice', 'payslip'] }), /blocked\.1/);
  });

  it('refuses an unknown exempt kind', () => {
    expectInvalid(JSON.stringify({ ...VALID, exempt: ['owner', 'everyone'] }), /exempt\.1/);
  });

  it('refuses a missing key, an extra key and a bad edits value', () => {
    const { reports: _r, ...noReports } = VALID;
    expectInvalid(JSON.stringify(noReports), /reports/);
    expectInvalid(JSON.stringify({ ...VALID, report: ['profit-loss'] }), /report/);
    expectInvalid(JSON.stringify({ ...VALID, edits: 'readonly' }), /edits/);
    expectInvalid(JSON.stringify({ ...VALID, reports: [''] }), /reports\.0/);
    expectInvalid(JSON.stringify({ ...VALID, blocked: 'invoice' }), /blocked/);
  });
});

describe('U-349: simple-mode-policy-env-v1', () => {
  it('is advertised', () => {
    expect(DESKTOP_CAPABILITIES).toContain('simple-mode-policy-env-v1');
  });
});

describe('applySimpleModePolicyFromEnv (U-349)', () => {
  it('desktop with the variable set registers the policy', () => {
    expect(applySimpleModePolicyFromEnv({ SIMPLE_MODE_POLICY: JSON.stringify(VALID) }, true)).toBe(true);
    expect(getSimpleModePolicy()).toEqual(VALID);
  });

  it('desktop with the variable unset leaves the default', () => {
    expect(applySimpleModePolicyFromEnv({}, true)).toBe(false);
    expect(getSimpleModePolicy()).toEqual(SIMPLE_MODE_DEFAULT_POLICY);
  });

  it('a policy registered beforehand survives desktop startup with the variable unset', () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const before = getSimpleModePolicy();
    expect(applySimpleModePolicyFromEnv({}, true)).toBe(false);
    expect(applySimpleModePolicyFromEnv({ SIMPLE_MODE_POLICY: '' }, true)).toBe(false);
    expect(getSimpleModePolicy()).toBe(before);
  });

  it('a policy registered beforehand survives non-desktop startup with the variable set', () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const before = getSimpleModePolicy();
    expect(applySimpleModePolicyFromEnv({ SIMPLE_MODE_POLICY: JSON.stringify(VALID) }, false)).toBe(false);
    // Not even read in server mode: an invalid value does not throw there.
    expect(applySimpleModePolicyFromEnv({ SIMPLE_MODE_POLICY: '{not json' }, false)).toBe(false);
    expect(getSimpleModePolicy()).toBe(before);
  });

  it('an invalid value throws and registers nothing', () => {
    registerSimpleModePolicy(MYBOOKS_SIMPLE_MODE_POLICY);
    const before = getSimpleModePolicy();
    expect(() => applySimpleModePolicyFromEnv({ SIMPLE_MODE_POLICY: '{"exempt":[]}' }, true)).toThrow(DesktopConfigError);
    expect(getSimpleModePolicy()).toBe(before);
  });
});
