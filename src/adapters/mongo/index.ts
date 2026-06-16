/**
 * MongoDB adapters (backed by an injected official-driver `Db`).
 */
export { MongoStorageProvider } from './mongo-storage-provider';
export type {
    MongoDatabase,
    MongoRecordCollection,
    MongoRecordDocument,
    MongoDeleteResult,
    MongoCreateIndexOptions,
    MongoStorageProviderOptions,
} from './mongo-storage-provider';
export { MongoLockProvider } from './mongo-lock-provider';
export type {
    MongoLockDatabase,
    MongoLockCollection,
    MongoLockDocument,
    MongoLockDeleteResult,
    MongoLockCreateIndexOptions,
    MongoLockProviderOptions,
} from './mongo-lock-provider';
