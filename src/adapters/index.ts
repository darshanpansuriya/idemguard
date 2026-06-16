/**
 * Storage & lock adapters.
 *
 * Concrete implementations of the provider ports for specific backends. The
 * core never imports these directly — they are wired in by the consumer. Both
 * Redis and MongoDB ship a storage *and* a lock adapter, so any lock × storage
 * combination is supported.
 */
export { RedisLockProvider, RedisStorageProvider } from './redis/index';
export type {
    RedisLockClient,
    RedisLockProviderOptions,
    RedisStorageClient,
    RedisStorageProviderOptions,
} from './redis/index';
export { MongoStorageProvider, MongoLockProvider } from './mongo/index';
export type {
    MongoDatabase,
    MongoRecordCollection,
    MongoRecordDocument,
    MongoDeleteResult,
    MongoCreateIndexOptions,
    MongoStorageProviderOptions,
    MongoLockDatabase,
    MongoLockCollection,
    MongoLockDocument,
    MongoLockDeleteResult,
    MongoLockCreateIndexOptions,
    MongoLockProviderOptions,
} from './mongo/index';
