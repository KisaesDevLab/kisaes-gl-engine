// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.
//
// "Trust this device" is removed (0.9.247). Through the real routes:
//   - POST /auth/login with a `deviceFingerprint` that matches a stored,
//     unexpired trusted device still answers tfa_required (the field is
//     accepted from older clients, never a validation error, and ignored);
//   - POST /auth/tfa/verify with `trustDevice` and `deviceFingerprint`
//     signs the person in and stores no device (it used to store one).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'express-async-errors';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { tenants, users, sessions, companies, accounts, auditLog, tfaConfig, tfaCodes, tfaTrustedDevices } from '../db/schema/index.js';
import { authRouter } from './auth.routes.js';
import * as authService from '../services/auth.service.js';
import * as tfaEnrollment from '../services/tfa-enrollment.service.js';
import * as tfaConfigService from '../services/tfa-config.service.js';

let server: Server | null = null;
let port = 0;

const EMAIL = 'login-trust-route-test@example.com';
const FINGERPRINT = 'Mozilla/5.0 Test|1920x1080|America/Chicago';

async function cleanDb() {
  const owned = await db.select({ id: users.tenantId }).from(users).where(inArray(users.email, [EMAIL]));
  const tenantIds = [...new Set(owned.map((r) => r.id))];
  // global table, no tenant column; suites share it by design
  await db.delete(tfaConfig);
  if (tenantIds.length === 0) return;
  const userIds = db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tfaTrustedDevices).where(inArray(tfaTrustedDevices.userId, userIds));
  await db.delete(tfaCodes).where(inArray(tfaCodes.userId, userIds));
  await db.delete(auditLog).where(inArray(auditLog.tenantId, tenantIds));
  await db.delete(accounts).where(inArray(accounts.tenantId, tenantIds));
  await db.delete(companies).where(inArray(companies.tenantId, tenantIds));
  await db.delete(sessions).where(
    inArray(sessions.userId, db.select({ id: users.id }).from(users).where(inArray(users.tenantId, tenantIds))),
  );
  await db.delete(users).where(inArray(users.tenantId, tenantIds));
  await db.delete(tenants).where(inArray(tenants.id, tenantIds));
}

async function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use((err: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // Mirror the real error-handler's ZodError mapping so validate()
    // failures come back as 400s here too.
    const status = err.name === 'ZodError' ? 400 : (err.statusCode ?? 500);
    res.status(status).json({ error: { message: err.message, code: err.code } });
  });
  return new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

function request(method: string, pathname: string, body?: unknown, token?: string): Promise<{ status: number; json: Record<string, any>; setCookie: string[] }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': String(data.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const setCookie = res.headers['set-cookie'] ?? [];
          try { resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {}, setCookie }); }
          catch { resolve({ status: res.statusCode ?? 0, json: { raw }, setCookie }); }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeEach(async () => {
  await cleanDb();
  await startApp();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await cleanDb();
});


/** A person with email 2FA on, and a device stored as an older version stored it. */
async function userWithTrustedDevice() {
  const reg = await authService.register({
    email: EMAIL, password: 'password123', displayName: 'Trust Route', companyName: 'Trust Route Co',
  });
  await tfaConfigService.updateConfig({ isEnabled: true, allowedMethods: ['email', 'totp'], trustDeviceEnabled: true });
  await tfaEnrollment.enableTfa(reg.user.id);
  await tfaEnrollment.addEmailMethod(reg.user.id);
  await db.insert(tfaTrustedDevices).values({
    userId: reg.user.id, deviceName: 'Chrome', ipAddress: '127.0.0.1',
    deviceFingerprintHash: crypto.createHash('sha256').update(FINGERPRINT).digest('hex'),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  return reg;
}

describe('trusted devices are removed', () => {
  it('login with the matching fingerprint of a stored device still needs the second step', async () => {
    await userWithTrustedDevice();
    const res = await request('POST', '/api/auth/login', { email: EMAIL, password: 'password123', deviceFingerprint: FINGERPRINT });
    expect(res.status).toBe(200);
    expect(res.json['tfa_required']).toBe(true);
    expect(res.json['tfa_token']).toBeTruthy();
    expect(res.json['tokens']).toBeUndefined();
    expect(res.setCookie).toHaveLength(0);
  });

  it('the 2FA step accepts trustDevice and deviceFingerprint from an older client and stores nothing', async () => {
    const reg = await userWithTrustedDevice();
    await db.delete(tfaTrustedDevices).where(eq(tfaTrustedDevices.userId, reg.user.id));
    const login = await request('POST', '/api/auth/login', { email: EMAIL, password: 'password123' });
    expect(login.json['tfa_required']).toBe(true);
    await db.insert(tfaCodes).values({
      userId: reg.user.id, method: 'email', destination: EMAIL,
      codeHash: await bcrypt.hash('246810', 4), expiresAt: new Date(Date.now() + 300_000),
    });
    const res = await request('POST', '/api/auth/tfa/verify',
      { code: '246810', method: 'email', trustDevice: true, deviceFingerprint: FINGERPRINT }, String(login.json['tfa_token']));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json['tokens']?.accessToken).toBeTruthy();
    expect(await db.select().from(tfaTrustedDevices).where(eq(tfaTrustedDevices.userId, reg.user.id))).toHaveLength(0);

    // And the next sign-in from that "device" gets the second step again.
    const next = await request('POST', '/api/auth/login', { email: EMAIL, password: 'password123', deviceFingerprint: FINGERPRINT });
    expect(next.json['tfa_required']).toBe(true);
  });
});
