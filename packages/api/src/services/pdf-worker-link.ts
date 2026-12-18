// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

/**
 * PDF rendering for the API by the worker container, over Redis (server only).
 *
 * The API gathers the data and builds the HTML as the signed-in user; only
 * the printing moves. It is a request with a reply someone is waiting for,
 * not a background job (nothing to retry or keep), so it does not use the
 * JobQueue:
 *
 *   mybooks:pdf:worker     present while a worker offers rendering (10 s TTL)
 *   mybooks:pdf:requests   list of request ids
 *   mybooks:pdf:in:<id>    the request  } encrypted, deleted when taken,
 *   mybooks:pdf:out:<id>   the reply    } and expiring in any case
 *
 * Redis may write its contents to disk, so documents are encrypted with a key
 * derived from PLAID_ENCRYPTION_KEY, which both containers have.
 *
 * Whenever this can't work (no worker offering it, Redis down or full, a very
 * large document, the worker stops or takes too long) renderInWorker returns
 * null and the API prints the document itself, as it always did.
 */

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import RedisPkg, { type RedisOptions } from 'ioredis';
import { redisEnabled } from '../desktop/profile.js';
import { log } from '../utils/logger.js';
import { closeSharedBrowser } from './pdf-browser.js';
import type { PdfRenderSpec } from './pdf-render.js';

const Redis = (RedisPkg as unknown as { default?: typeof import('ioredis').default }).default
  ?? (RedisPkg as unknown as typeof import('ioredis').default);
type RedisClient = InstanceType<typeof Redis>;

const OFFER_KEY = 'mybooks:pdf:worker';
const REQUESTS_KEY = 'mybooks:pdf:requests';
const inKey = (id: string) => `mybooks:pdf:in:${id}`;
const outKey = (id: string) => `mybooks:pdf:out:${id}`;

/** Both sides must speak the same format; a different value means "don't". */
const PROTOCOL = '1';
const OFFER_TTL_SECONDS = 10;
const OFFER_EVERY_MS = 3_000;
const MAX_WAIT_MS = 90_000;
const REQUEST_TTL_SECONDS = 120;
const REPLY_TTL_SECONDS = 60;
// Redis is small (256 MB by default) and shared with the job queues.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_OUTSTANDING = 4;
// Measured with ledgers of a few thousand lines: up to this much HTML prints
// in a 768 MB worker; more needs about the API's 1 GB, so the API does it.
const MAX_HTML_CHARS = 1_500_000;
// In a 512 MB worker Chromium starves: documents over about a thousand lines
// took 5 to 10 times as long or failed. Such a worker does not offer.
const MIN_WORKER_BYTES = 700 * 1024 * 1024;

/** Whether this container's memory limit leaves room for Chromium. 0: no limit known. */
export function enoughMemoryToPrint(limitBytes: number = process.constrainedMemory()): boolean {
  return limitBytes === 0 || limitBytes >= MIN_WORKER_BYTES;
}

// ── sealing ───────────────────────────────────────────────────────

let sealKey: Buffer | null = null;
function key(): Buffer {
  const secret = process.env['PLAID_ENCRYPTION_KEY'];
  if (!secret) throw new Error('PLAID_ENCRYPTION_KEY is not set');
  sealKey ??= Buffer.from(crypto.hkdfSync('sha256', secret, '', 'mybooks-pdf-link-v1', 32));
  return sealKey;
}

/** [IV(12)][tag(16)][ciphertext]; `label` ties it to one request and direction. */
function seal(plain: Buffer, label: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(label));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function unseal(sealed: Buffer, label: string): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(label));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function connect(options: RedisOptions): RedisClient {
  const client = new Redis(process.env['REDIS_URL'] || 'redis://redis:6379', options);
  // Every failure is handled where the command is awaited.
  client.on('error', () => undefined);
  return client;
}

// ── the API side ──────────────────────────────────────────────────

/** True in the process that renders for others: it never asks itself. */
let offering = false;

let asking: RedisClient | null = null;
async function askingClient(): Promise<RedisClient | null> {
  if (!asking) {
    // Fail at once when Redis is away; the document is then printed here.
    asking = connect({ maxRetriesPerRequest: 0, enableOfflineQueue: false, commandTimeout: 5_000, connectTimeout: 2_000, lazyConnect: true });
    await asking.connect().catch(() => undefined);
  }
  return asking?.status === 'ready' ? asking : null;
}

let outstanding = 0;
const waiting: Array<() => void> = [];

/** The printed PDF, or null when this process should print it itself. Never throws. */
export async function renderInWorker(spec: PdfRenderSpec): Promise<Buffer | null> {
  if (offering || !redisEnabled() || spec.html.length > MAX_HTML_CHARS) return null;
  try {
    const redis = await askingClient();
    if (!redis || (await redis.get(OFFER_KEY)) !== PROTOCOL) return null;
    // The worker prints two at a time; keep the rest here, not in Redis.
    if (outstanding >= MAX_OUTSTANDING) await new Promise<void>((r) => waiting.push(r));
    else outstanding += 1;
    try {
      return await ask(redis, spec);
    } finally {
      const next = waiting.shift(); // hands the place over
      if (next) next();
      else outstanding -= 1;
    }
  } catch (err) {
    log.warn({ component: 'pdf', event: 'worker_render_unavailable', message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

async function ask(redis: RedisClient, spec: PdfRenderSpec): Promise<Buffer | null> {
  const id = crypto.randomUUID();
  const request = seal(await promisify(gzip)(JSON.stringify(spec)), `in:${id}`);
  if (request.length > MAX_REQUEST_BYTES) return null;
  try {
    await redis.set(inKey(id), request, 'EX', REQUEST_TTL_SECONDS);
    await redis.lpush(REQUESTS_KEY, id);
    const started = Date.now();
    let checkedOffer = started;
    while (Date.now() - started < MAX_WAIT_MS) {
      const reply = await redis.getBuffer(outKey(id));
      if (reply) {
        const plain = unseal(reply, `out:${id}`);
        // First byte: 1 = a PDF follows, 0 = the worker could not print it.
        if (plain[0] === 1) return plain.subarray(1);
        log.warn({ component: 'pdf', event: 'worker_render_failed', message: plain.subarray(1).toString('utf8') });
        return null;
      }
      if (Date.now() - checkedOffer > 1_000) {
        checkedOffer = Date.now();
        if (!(await redis.exists(OFFER_KEY))) return null; // the worker went away
      }
      await pause(Date.now() - started < 2_000 ? 25 : 100);
    }
    log.warn({ component: 'pdf', event: 'worker_render_timeout' });
    return null;
  } finally {
    // Also withdraws a request nobody has taken yet.
    await redis.del(inKey(id), outKey(id)).catch(() => undefined);
  }
}

// ── the worker side ───────────────────────────────────────────────

export interface PdfRenderWorkerHandle {
  /** Stop offering, finish what was taken, close the browser and connections. */
  close(): Promise<void>;
}

/**
 * Offer PDF rendering to the API processes on this Redis. Called by the
 * worker container. PDF_RENDER_IN_WORKER=0, or a container with under 700 MB,
 * leaves printing to the API (returns null).
 * `render` prints one document in this process.
 */
export async function startPdfRenderWorker(
  render: (spec: PdfRenderSpec) => Promise<Buffer>,
): Promise<PdfRenderWorkerHandle | null> {
  offering = true;
  if (!redisEnabled() || process.env['PDF_RENDER_IN_WORKER'] === '0' || !enoughMemoryToPrint()) return null;
  const commands = connect({ maxRetriesPerRequest: 1 });
  const taking = connect({ maxRetriesPerRequest: null }); // blocks in BRPOP
  let stopped = false;
  const running = new Set<Promise<void>>();

  const offer = () => commands.set(OFFER_KEY, PROTOCOL, 'EX', OFFER_TTL_SECONDS).catch(() => undefined);
  await offer();
  const timer = setInterval(() => { void offer(); }, OFFER_EVERY_MS);

  const handle = async (id: string): Promise<void> => {
    const sealed = await commands.getdelBuffer(inKey(id));
    if (!sealed) return; // withdrawn or expired
    let reply: Buffer;
    try {
      const spec = JSON.parse((await promisify(gunzip)(unseal(sealed, `in:${id}`))).toString('utf8')) as PdfRenderSpec;
      const pdf = await render(spec);
      if (pdf.length > MAX_REPLY_BYTES) throw new Error('PDF too large to send back');
      reply = Buffer.concat([Buffer.from([1]), pdf]);
    } catch (err) {
      reply = Buffer.concat([Buffer.from([0]), Buffer.from(err instanceof Error ? err.message : String(err))]);
    }
    await commands.set(outKey(id), seal(reply, `out:${id}`), 'EX', REPLY_TTL_SECONDS);
  };

  const loop = (async () => {
    while (!stopped) {
      if (running.size >= MAX_OUTSTANDING) {
        await Promise.race(running);
        continue;
      }
      const taken = await taking.brpop(REQUESTS_KEY, 2).catch(() => pause(1_000).then(() => null));
      if (!taken) continue;
      const work: Promise<void> = handle(taken[1])
        .catch((err: unknown) => log.warn({ component: 'pdf', event: 'worker_reply_failed', message: err instanceof Error ? err.message : String(err) }))
        .finally(() => running.delete(work));
      running.add(work);
    }
  })();

  return {
    close: async () => {
      stopped = true;
      clearInterval(timer);
      await commands.del(OFFER_KEY).catch(() => undefined);
      taking.disconnect();
      await loop.catch(() => undefined);
      await Promise.all(running);
      await closeSharedBrowser();
      commands.disconnect();
    },
  };
}

/** Test teardown: forget the connection and the role of this process. */
export function _resetPdfWorkerLinkForTests(): void {
  asking?.disconnect();
  asking = null;
  offering = false;
}
