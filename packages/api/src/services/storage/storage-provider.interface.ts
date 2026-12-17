// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import type { Readable } from 'stream';

export interface FileMetadata {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface StorageResult {
  key: string;
  providerFileId?: string;
  sizeBytes: number;
  url?: string;
}

export interface HealthResult {
  status: 'healthy' | 'degraded' | 'error';
  latencyMs: number;
  error?: string;
}

export interface StorageProvider {
  readonly name: string;
  readonly requiresOAuth: boolean;

  upload(key: string, data: Buffer, metadata: FileMetadata): Promise<StorageResult>;
  download(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getTemporaryUrl(key: string, expiresInSeconds: number): Promise<string | null>;
  checkHealth(): Promise<HealthResult>;
  getUsage(): Promise<{ usedBytes: number; totalBytes: number | null }>;
  /** Upload a file from disk without holding it in memory. Providers without it take a Buffer. */
  uploadFile?(key: string, filePath: string, metadata: FileMetadata): Promise<StorageResult>;
  /** Download to a file without holding it in memory; refuses more than maxBytes. */
  downloadToFile?(key: string, destPath: string, maxBytes: number): Promise<number>;
  /** The stored size, or null when there is no such object. Throws when the store cannot be asked. */
  statObject?(key: string): Promise<{ sizeBytes: number } | null>;
}
