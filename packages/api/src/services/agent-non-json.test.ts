// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A11 security review 2 (M1): the backstop behind the agent gate. Whatever an
// agent-allowed handler does, an agent never receives a non-JSON body: the
// redaction covers only JSON. Each way a handler can start a body is tried
// (res.send of text, a CSV / PDF header then send, writeHead with headers, a
// piped stream, write without a type); JSON and bodiless answers pass.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Request, type Response } from 'express';
import http from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { redactAgentResponses } from './agent-redact.js';
import { AGENT_FILE_FORMATS, assertAgentFormat } from './agent-gate.js';
import { MCP_AGENT_RULES } from '../desktop/route-classes.js';

let server: http.Server;
let base = '';

const routes: Record<string, (req: Request, res: Response) => void> = {
  'send-text': (_q, r) => { r.send('plain text'); },
  csv: (_q, r) => { r.setHeader('Content-Type', 'text/csv'); r.setHeader('Content-Disposition', 'attachment; filename="x.csv"'); r.send('a,b\n1,2\n'); },
  pdf: (_q, r) => { r.setHeader('Content-Type', 'application/pdf'); r.send(Buffer.from('%PDF-1.7 secret')); },
  'write-head': (_q, r) => { r.writeHead(200, { 'Content-Type': 'application/octet-stream' }); r.write('ssn 123-45-6789'); r.end(); },
  pipe: (_q, r) => { r.setHeader('Content-Type', 'image/png'); Readable.from([Buffer.from('png bytes')]).pipe(r); },
  'untyped-write': (_q, r) => { r.write(Buffer.from('bytes')); r.end(); },
  json: (_q, r) => { r.json({ taxId: '123456789', name: 'Ok' }); },
  'json-text': (_q, r) => { r.setHeader('Content-Type', 'application/problem+json'); r.send('{"ok":true}'); },
  empty: (_q, r) => { r.status(204).end(); },
  status: (_q, r) => { r.sendStatus(204); },
};

beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => { redactAgentResponses(req); next(); });
  for (const [p, h] of Object.entries(routes)) app.get(`/${p}`, h);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

describe('non-JSON answers to an agent (M1 backstop)', () => {
  it.each(['send-text', 'csv', 'pdf', 'write-head', 'pipe', 'untyped-write'])('%s -> 403 MCP_OFF_LIMITS not_json, no file bytes', async (p) => {
    const r = await fetch(`${base}/${p}`);
    expect(r.status).toBe(403);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(r.headers.get('content-disposition')).toBeNull();
    const body = await r.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'MCP_OFF_LIMITS', details: { reason: 'not_json' } } });
    expect(body).not.toMatch(/secret|123-45|bytes|a,b/);
  });

  it('JSON (redacted) and bodiless answers pass', async () => {
    const j = await fetch(`${base}/json`);
    expect(j.status).toBe(200);
    expect(await j.json()).toEqual({ taxIdLast4: '6789', name: 'Ok' });
    expect((await fetch(`${base}/json-text`)).status).toBe(200);
    expect((await fetch(`${base}/empty`)).status).toBe(204);
    expect((await fetch(`${base}/status`)).status).toBe(204);
  });
});

it('full OCR text never reaches an agent (bill capture extraction.rawText)', async () => {
  const { redactForAgent } = await import('./agent-redact.js');
  expect(redactForAgent({ extraction: { status: 'ocr_only', rawText: 'EIN 12-3456789 acct 000123456789', vendor: 'Ace' } }))
    .toEqual({ extraction: { status: 'ocr_only', rawText: null, vendor: 'Ace' } });
});

describe('the gate refuses file formats up front', () => {
  const req = (query: Record<string, unknown>, body?: unknown) => ({ query, body }) as unknown as Request;
  it.each([...AGENT_FILE_FORMATS].map((f) => [f]))('format=%s is MCP_FORMAT', (f) => {
    expect(() => assertAgentFormat(req({ format: f }))).toThrow(expect.objectContaining({ code: 'MCP_FORMAT' }));
    expect(() => assertAgentFormat(req({}, { format: f.toUpperCase() }))).toThrow(expect.objectContaining({ code: 'MCP_FORMAT' }));
  });
  it('JSON layouts pass; repeated or odd values do not', () => {
    for (const f of ['json', 'open_item', 'balance_forward', 'transaction', 'summary']) expect(() => assertAgentFormat(req({ format: f }))).not.toThrow();
    expect(() => assertAgentFormat(req({ format: ['json', 'csv'] }))).toThrow(expect.objectContaining({ code: 'MCP_FORMAT' }));
    expect(() => assertAgentFormat(req({ format: { a: 1 } }))).toThrow(expect.objectContaining({ code: 'MCP_FORMAT' }));
    expect(() => assertAgentFormat(req({ format: 'text/csv' }))).toThrow(expect.objectContaining({ code: 'MCP_FORMAT' }));
  });

  it('no agent rule names a route that answers with a file (download, file, pdf, export, print paths)', () => {
    const fileLike = /\/(download|file|pdf|report\.pdf|export(\.\w+)?|envelope|print|render)(\/|$)|\.(csv|pdf|xlsx|zip)$/i;
    expect(MCP_AGENT_RULES.map(([p]) => p).filter((p) => fileLike.test(p.split(' ')[1]!))).toEqual([]);
  });
});
