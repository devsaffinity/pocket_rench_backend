import { rmSync } from 'node:fs';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

let mongo: MongoMemoryServer | undefined;

/**
 * Uses TEST_MONGODB_URI when set (e.g. a Docker MongoDB), otherwise starts an in-memory MongoDB.
 * Each test file creates its own database, so a shared server is fine.
 */
export async function setup(project: TestProject) {
  let uri = process.env.TEST_MONGODB_URI;
  if (!uri) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongo = await MongoMemoryServer.create();
    uri = mongo.getUri();
  }
  project.provide('mongoUri', uri);
}

export async function teardown() {
  await mongo?.stop();
  rmSync('.test-uploads', { recursive: true, force: true });
}

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}
