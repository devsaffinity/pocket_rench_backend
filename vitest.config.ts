import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['tests/globalSetup.ts'],
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      PAYMENTS_DRIVER: 'mock',
      STORAGE_DRIVER: 'local',
      LOCAL_UPLOAD_DIR: '.test-uploads',
      EMAIL_DRIVER: 'console',
      SMS_DRIVER: 'console',
      PUSH_DRIVER: 'console',
      REDIS_URL: '',
      API_PUBLIC_URL: 'http://localhost:4000',
    },
  },
});
