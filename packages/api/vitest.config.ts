// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // globalSetup runs ONCE before the suite boots — the right place for
    // schema migrations so every DB-touching test observes the same
    // schema. setupFiles runs per-file and is reserved for per-test env
    // vars and module-reset hooks.
    globalSetup: ['./src/test-global-setup.ts'],
    setupFiles: ['./src/test-setup.ts'],
    // One file at a time: the DB-backed suites share one test database.
    // Vitest 4 removed `poolOptions.forks.singleFork`; `maxWorkers: 1` keeps
    // the files sequential. `isolate` stays on (the default) so every file
    // still gets a fresh module graph and mock registry, as it did under
    // singleFork; in Vitest 4 that means a fresh fork per file. Do not pass
    // `--maxWorkers` > 1 on the command line, it overrides this.
    pool: 'forks',
    maxWorkers: 1,
    isolate: true,
    sequence: {
      concurrent: false,
    },
    // Bumped from vitest's 5s default. A handful of tests bcrypt-hash
    // ~10 recovery codes at cost 12; on slower CI runners that legit
    // takes 6–8s. Setting this globally is simpler than sprinkling
    // per-test `timeout:` overrides and matches the cost-12 policy.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
