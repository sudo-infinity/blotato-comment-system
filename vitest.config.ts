import { defineConfig } from 'vitest/config';

// Two tiers, deliberately separated:
//   test/unit        - pure functions, no Postgres, no Docker. Runs anywhere in seconds.
//   test/integration - requires the compose Postgres. Proof, not signal.
// Nothing important is tested ONLY in the integration tier.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 10_000,
  },
});
