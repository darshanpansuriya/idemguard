/**
 * Redis adapters (backed by an injected `ioredis` client).
 */
export { RedisLockProvider } from './redis-lock-provider';
export type { RedisLockClient, RedisLockProviderOptions } from './redis-lock-provider';
export { RedisStorageProvider } from './redis-storage-provider';
export type { RedisStorageClient, RedisStorageProviderOptions } from './redis-storage-provider';
