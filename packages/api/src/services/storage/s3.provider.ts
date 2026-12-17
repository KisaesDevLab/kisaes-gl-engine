// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { makeSafeAgents, withHttps } from '../../utils/url-safety.js';
import type { StorageProvider, FileMetadata, StorageResult, HealthResult } from './storage-provider.interface.js';

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

/**
 * The region requests are signed for. A host like s3.us-west-004.backblazeb2.com
 * names it. 'us-east-1' is what forms and older versions filled in by
 * themselves, so it does not outweigh the host name.
 */
export function signingRegion(endpoint?: string, region?: string): string {
  const named = /(?:^|\/\/|\.)s3[.-]([a-z]+(?:-[a-z]+)+-\d+)\./i.exec(endpoint ?? '')?.[1]?.toLowerCase();
  const given = region?.trim();
  return (given && given !== 'us-east-1' ? given : named) || 'us-east-1';
}

export class S3Provider implements StorageProvider {
  readonly name = 's3';
  readonly requiresOAuth = false;
  private client: S3Client;
  private bucket: string;
  private prefix: string;

  constructor(config: { bucket: string; region?: string; endpoint?: string; accessKeyId: string; secretAccessKey: string; prefix?: string }) {
    this.bucket = config.bucket;
    this.prefix = config.prefix || '';
    this.client = new S3Client({
      region: signingRegion(config.endpoint, config.region),
      endpoint: config.endpoint ? withHttps(config.endpoint.trim()) : undefined,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: !!config.endpoint, // needed for MinIO/non-AWS
      // The endpoint is tenant-configurable: pin DNS at connect time so a
      // hostname resolving/rebinding to loopback/RFC-1918 is refused (the
      // route-level string check can't see what a public name resolves to).
      requestHandler: new NodeHttpHandler(makeSafeAgents()),
      // Since 2025 the SDK adds its own checksum header to every upload, which
      // S3-compatible services (Backblaze B2 among them) have refused. The
      // signature already covers the content's SHA-256, so nothing is lost.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private fullKey(key: string): string {
    const p = this.prefix.replace(/\/+$/, '');
    return p ? `${p}/${key}` : key;
  }

  /**
   * Objects were once stored under a double slash when the prefix ended in one
   * ('backups/' gave 'backups//…'). They are still found there.
   */
  private async read<T>(key: string, get: (fullKey: string) => Promise<T>): Promise<T> {
    try { return await get(this.fullKey(key)); } catch (err) {
      const old = this.oldKey(key);
      if (!old || !isNotFound(err)) throw err;
      return get(old);
    }
  }
  private oldKey(key: string): string | null {
    const old = `${this.prefix}/${key}`;
    return this.prefix && old !== this.fullKey(key) ? old : null;
  }

  async upload(key: string, data: Buffer, metadata: FileMetadata): Promise<StorageResult> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: this.fullKey(key),
      Body: data,
      ContentType: metadata.mimeType,
    }));
    return { key, sizeBytes: data.length };
  }

  /**
   * Upload from disk. The request is the same as for a Buffer: the length and
   * the SHA-256 of the whole content are sent and signed, so the service
   * refuses a body that changed on the way.
   */
  async uploadFile(key: string, filePath: string, metadata: FileMetadata): Promise<StorageResult> {
    const { size } = await fs.promises.stat(filePath);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
    const digest = hash.digest('hex');
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: this.fullKey(key),
      Body: fs.createReadStream(filePath),
      ContentLength: size,
      ContentType: metadata.mimeType,
    });
    command.middlewareStack.add((next) => (args) => {
      (args.request as { headers: Record<string, string> }).headers['x-amz-content-sha256'] = digest;
      return next(args);
    }, { step: 'build', name: 'fileSha256' });
    await this.client.send(command);
    return { key, sizeBytes: size };
  }

  async statObject(key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const res = await this.read(key, (Key) => this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key })));
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async download(key: string): Promise<Buffer> {
    const res = await this.read(key, (Key) => this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key })));
    const body = res.Body;
    if (!body) throw new Error('Empty response from S3');
    return Buffer.from(await body.transformToByteArray());
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }));
    const old = this.oldKey(key);
    if (old) await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: old }));
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await this.statObject(key)) !== null;
    } catch { return false; }
  }

  async getTemporaryUrl(key: string, expiresInSeconds: number): Promise<string | null> {
    try {
      // A link cannot fall back by itself, so look first where the object is.
      const Key = this.oldKey(key) ? await this.read(key, async (k) => { await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: k })); return k; }) : this.fullKey(key);
      return await getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key }), { expiresIn: expiresInSeconds });
    } catch { return null; }
  }

  async checkHealth(): Promise<HealthResult> {
    const start = Date.now();
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { status: 'healthy', latencyMs: Date.now() - start };
    } catch (err: any) {
      return { status: 'error', latencyMs: Date.now() - start, error: err.message };
    }
  }

  async getUsage(): Promise<{ usedBytes: number; totalBytes: number | null }> {
    // S3 doesn't have a native usage API — return 0 (could use ListObjects to calculate but expensive)
    return { usedBytes: 0, totalBytes: null };
  }

  /**
   * List objects under `subPrefix`, relative to this provider's configured
   * prefix. Returns keys RELATIVE to the provider prefix so they round-trip
   * back through download(). Trailing slashes are normalized so a prefix of
   * 'backups/' does not produce a no-match 'backups//' query. Paginates fully
   * up to `maxKeys`.
   */
  async listObjects(subPrefix = '', maxKeys = 1000): Promise<Array<{ key: string; size: number; lastModified: string | null }>> {
    const p = this.prefix.replace(/\/+$/, ''); // provider prefix, no trailing slash
    const sub = subPrefix.replace(/^\/+|\/+$/g, '');
    const base = [p, sub].filter(Boolean).join('/');
    // Keep the trailing-slash FOLDER boundary so 'tenant1' doesn't also match
    // 'tenant10/…'; but never emit the no-match double slash 'tenant1//'.
    const listPrefix = base ? `${base}/` : '';
    const out: Array<{ key: string; size: number; lastModified: string | null }> = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: listPrefix,
        ContinuationToken: token,
        MaxKeys: Math.min(1000, maxKeys - out.length),
      }));
      for (const o of res.Contents ?? []) {
        if (!o.Key) continue;
        // Strip the provider prefix so the returned key is what download() expects.
        const rel = p && o.Key.startsWith(`${p}/`) ? o.Key.slice(p.length + 1).replace(/^\/+/, '') : o.Key;
        out.push({ key: rel, size: o.Size ?? 0, lastModified: o.LastModified ? o.LastModified.toISOString() : null });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token && out.length < maxKeys);
    return out;
  }

  /**
   * STREAM an object to a local file, aborting if it exceeds `maxBytes`.
   * Unlike download() this never buffers the whole object in the heap — a
   * multi-GB restore object can't OOM the process.
   */
  async downloadToFile(key: string, destPath: string, maxBytes: number): Promise<number> {
    const { createWriteStream } = await import('node:fs');
    const { pipeline } = await import('node:stream/promises');
    const { Transform } = await import('node:stream');
    const res = await this.read(key, (Key) => this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key })));
    const body = res.Body as unknown as NodeJS.ReadableStream | undefined;
    if (!body) throw new Error('Empty response from S3');
    let total = 0;
    const cap = new Transform({
      transform(chunk, _enc, cb) {
        total += chunk.length;
        if (total > maxBytes) { cb(new Error(`Object ${key} exceeds the ${maxBytes}-byte restore limit`)); return; }
        cb(null, chunk);
      },
    });
    await pipeline(body, cap, createWriteStream(destPath));
    if (res.ContentLength !== undefined && res.ContentLength !== total) throw new Error(`Only ${total} of ${res.ContentLength} bytes of ${key} arrived`);
    return total;
  }
}
