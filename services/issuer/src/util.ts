import crypto from "node:crypto";

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

/** Runs tasks strictly one after another, in the order they were queued. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** A mutex with a non-blocking `tryRun`. */
export class Mutex {
  private queue = new SerialQueue();
  private depth = 0;

  get busy(): boolean {
    return this.depth > 0;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    this.depth++;
    return this.queue.run(task).finally(() => {
      this.depth--;
    });
  }

  /** Runs `task` only if nothing holds or awaits the lock; otherwise returns undefined at once. */
  tryRun<T>(task: () => Promise<T>): Promise<T> | undefined {
    return this.busy ? undefined : this.run(task);
  }
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const left = crypto.createHash("sha256").update(a).digest();
  const right = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

/** Host only: RPC URLs from providers carry an API key in the path or query, which must not reach the logs. */
export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(unparseable RPC URL)";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
