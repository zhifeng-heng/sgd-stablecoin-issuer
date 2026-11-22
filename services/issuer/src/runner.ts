import { errorMessage } from "./errors.ts";

/**
 * Runs flow steps in the background, never two at once for the same flow, and backs off
 * when a step fails for a reason that may pass (bank or node unreachable). The periodic sweep
 * calls `kick` again for every flow still in an intermediate state, which is also how flows
 * are resumed after a restart.
 */
export class FlowRunner {
  private running = new Set<string>();
  private backoff = new Map<string, { attempts: number; notBefore: number }>();

  constructor(private readonly warn: (message: string) => void) {}

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  /**
   * Starts `task` for `key` unless it is already running.
   * With `fromSweep`, a recent failure's backoff is respected; a direct kick runs at once.
   */
  kick(key: string, task: () => Promise<void>, fromSweep = false): void {
    if (this.running.has(key)) return;
    const waiting = this.backoff.get(key);
    if (fromSweep && waiting && Date.now() < waiting.notBefore) return;

    this.running.add(key);
    task()
      .then(() => {
        this.backoff.delete(key);
      })
      .catch((error) => {
        const attempts = (this.backoff.get(key)?.attempts ?? 0) + 1;
        const delayMs = Math.min(30_000, 2_000 * 2 ** (attempts - 1));
        this.backoff.set(key, { attempts, notBefore: Date.now() + delayMs });
        this.warn(`${key}: ${errorMessage(error)} (attempt ${attempts}, retrying in ${delayMs / 1000}s)`);
      })
      .finally(() => {
        this.running.delete(key);
      });
  }

  /** Runs `task` for `key` and waits for it; throws if the flow is already being worked on. */
  async exclusive<T>(key: string, task: () => Promise<T>, busy: () => Error): Promise<T> {
    if (this.running.has(key)) throw busy();
    this.running.add(key);
    try {
      return await task();
    } finally {
      this.running.delete(key);
    }
  }
}
