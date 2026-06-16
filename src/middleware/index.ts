/**
 * Framework middleware (adapters at the HTTP edge).
 *
 * Express integration using structural request/response types — no `express`
 * import, so the package never forces the dependency.
 */
export { createExpressMiddleware } from './express-middleware';
export type {
    ExpressRequest,
    ExpressResponse,
    NextFunction,
    ExpressMiddleware,
    ExpressMiddlewareOptions,
    IdempotencyKeyMode,
    DuplicateBehavior,
    IdempotencyExecutor,
    IdempotencyExecutorSource,
} from './express-middleware';
