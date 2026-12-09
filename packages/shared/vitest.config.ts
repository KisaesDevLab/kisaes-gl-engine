// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest 4 no longer excludes `dist` by default. CI builds this package
    // before testing it, and the compiled copies of the tests can't find
    // their JSON fixtures (tsc doesn't copy them), so run the sources only.
    exclude: [...configDefaults.exclude, '**/dist/**'],
  },
});
