import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const alias = {
  '@ph/contracts': path.resolve(here, 'libs/contracts/src/index.ts'),
  '@ph/kernel': path.resolve(here, 'libs/kernel/src/index.ts'),
  '@ph/domain': path.resolve(here, 'libs/domain/src/index.ts'),
};

// Four projects so that fast pure tests never wait on infrastructure:
//  unit        - pure logic, no network
//  property    - fast-check generated action sequences (pure + DB-backed where noted)
//  integration - needs Postgres/Redis/RabbitMQ/S3 (docker compose network)
//  scenarios   - the 18 brief scenarios, driven through the public HTTP API of a running stack
export default defineConfig({
  resolve: { alias },
  test: {
    pool: 'forks',
    maxWorkers: 2,
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['tests/unit/**/*.test.ts', 'libs/**/*.test.ts'], testTimeout: 20_000 },
      },
      {
        extends: true,
        test: { name: 'property', include: ['tests/property/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 60_000 },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          globalSetup: ['tests/integration/global-setup.ts'],
          testTimeout: 120_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'scenarios',
          include: ['tests/scenarios/**/*.test.ts'],
          testTimeout: 900_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
