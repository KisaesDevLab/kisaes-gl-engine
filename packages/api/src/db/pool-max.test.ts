// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { describe, it, expect } from 'vitest';
import { env } from '../config/env.js';
import { pool } from './index.js';

describe('main database pool (U-343)', () => {
  it('opens at most DB_POOL_MAX connections', () => {
    expect(pool.options.max).toBe(env.DB_POOL_MAX);
  });
});
