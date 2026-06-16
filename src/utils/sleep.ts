/**
 * Resolve after `ms` milliseconds. Used to pace polling while waiting on an
 * in-flight duplicate.
 *
 * @param ms - Delay in milliseconds.
 */
export function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(() => {
            resolve();
        }, ms);
    });
}
