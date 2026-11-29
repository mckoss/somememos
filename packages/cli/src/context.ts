import process from 'node:process';

/** Exit codes used by every command (PLAN.md section 6). */
export const EXIT_OK = 0;
/** The command failed at runtime. */
export const EXIT_FAILURE = 1;
/** Bad usage: unknown command, unknown option or a missing argument. */
export const EXIT_USAGE = 2;

/**
 * What a command may touch from the outside world. Tests pass a fake one, so
 * commands never write to `process.stdout` directly.
 */
export interface Context {
  /** Write to standard output. Include the trailing newline. */
  stdout(text: string): void;
  /** Write to standard error. Include the trailing newline. */
  stderr(text: string): void;
  /** The directory the command runs in. */
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /**
   * The clock, in whole Unix seconds. Optional so tests can omit it; use
   * `clockOf(ctx)` to read it (defaults to the system clock).
   */
  now?: () => number;
  /**
   * Waits `ms` milliseconds, rejecting when `signal` aborts. Optional so
   * tests can skip real waits (`somememos login` polling); use
   * `sleepOf(ctx)`.
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Aborts a waiting command, as Ctrl-C does (tests). */
  signal?: AbortSignal;
}

/** The context's sleep, or a real timer that an abort signal cuts short. */
export function sleepOf(ctx: Context): (ms: number, signal?: AbortSignal) => Promise<void> {
  if (ctx.sleep) return ctx.sleep;
  return (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export function processContext(): Context {
  return {
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    cwd: process.cwd(),
    env: process.env,
  };
}

/** The context's clock, or the system clock: whole Unix seconds. */
export function clockOf(ctx: Context): () => number {
  return ctx.now ?? (() => Math.floor(Date.now() / 1000));
}

/** Raised by a command to report bad usage; `run` prints it and exits 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}
