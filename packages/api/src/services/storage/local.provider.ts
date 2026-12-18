// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import fs from 'fs';
import path from 'path';
import { keyBelongsToTenant } from '../../utils/contained-path.js';
import type { StorageProvider, FileMetadata, StorageResult, HealthResult } from './storage-provider.interface.js';

export class LocalProvider implements StorageProvider {
  readonly name = 'local';
  readonly requiresOAuth = false;
  private basePath: string;
  private readonly tenantScope: string | null;

  /**
   * `tenantScope`: when set (the factory sets it for a tenant's own local
   * provider), every key must belong to that tenant's folder as well
   * (utils/contained-path.ts keyBelongsToTenant).
   */
  constructor(basePath: string = '/data/uploads', tenantScope: string | null = null) {
    this.basePath = process.env['UPLOAD_DIR'] || basePath;
    this.tenantScope = tenantScope;
  }

  private resolvePath(key: string): string {
    // Universal traversal guard: every read/write/delete on the local
    // provider goes through here, so a key from ANY caller (attachments,
    // DR restore bundles, exports) is confined to basePath. Absolute keys,
    // NUL bytes, backslashes and any `.` / `..` segment are refused, and
    // the resolved path must stay inside the root. A tenant-scoped
    // provider additionally refuses another tenant's folder.
    if (typeof key !== 'string' || key.length === 0 || key.includes('\0') || key.includes('\\')) {
      throw new Error('Invalid storage key');
    }
    for (const seg of key.split('/')) {
      if (seg === '.' || seg === '..') throw new Error('Invalid storage key');
    }
    if (this.tenantScope && !keyBelongsToTenant(key, this.tenantScope)) throw new Error('Storage key is outside the tenant scope');
    const root = path.resolve(this.basePath);
    const full = path.resolve(root, key.replace(/^\/+/, ''));
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Invalid storage key');
    return full;
  }

  private ensureDir(filePath: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  // Uploads, downloads and deletes use non-blocking file I/O (scaling
  // review): the synchronous calls stopped every other request on the
  // process while a large attachment or backup part was read or written.

  async upload(key: string, data: Buffer, metadata: FileMetadata): Promise<StorageResult> {
    const filePath = this.resolvePath(key);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, data);
    return { key, sizeBytes: data.length };
  }

  async download(key: string): Promise<Buffer> {
    const filePath = this.resolvePath(key);
    try {
      return await fs.promises.readFile(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`File not found: ${key}`);
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const filePath = this.resolvePath(key);
    try {
      await fs.promises.unlink(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const filePath = this.resolvePath(key);
    try {
      await fs.promises.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async getTemporaryUrl(_key: string, _expiresInSeconds: number): Promise<string | null> {
    return null; // Local files are served through the API, not via direct URLs
  }

  async checkHealth(): Promise<HealthResult> {
    const start = Date.now();
    try {
      const testFile = path.join(this.basePath, '.health', 'test');
      // ensureDir creates dirname(arg) — pass the file path so the
      // .health directory itself gets created (previously the arg was
      // the .health dir, so only basePath was created and the write
      // below failed with ENOENT on any fresh basePath).
      this.ensureDir(testFile);
      fs.writeFileSync(testFile, 'ok');
      fs.unlinkSync(testFile);
      return { status: 'healthy', latencyMs: Date.now() - start };
    } catch (err: any) {
      return { status: 'error', latencyMs: Date.now() - start, error: err.message };
    }
  }

  async getUsage(): Promise<{ usedBytes: number; totalBytes: number | null }> {
    // Simple recursive size calculation
    let total = 0;
    const walk = (dir: string) => {
      try {
        for (const entry of fs.readdirSync(dir)) {
          const fullPath = path.join(dir, entry);
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) walk(fullPath);
          else total += stat.size;
        }
      } catch { /* ignore access errors */ }
    };
    walk(this.basePath);
    return { usedBytes: total, totalBytes: null };
  }
}
