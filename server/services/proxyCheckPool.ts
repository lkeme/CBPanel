// Each running check can own an Xray process. Share the limit across requests and give
// waiting batches a turn before a worker takes another node from its own batch.
const PROXY_BATCH_CHECK_CONCURRENCY = 10;

export class ProxyCheckPool {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  async run<T>(ids: string[], signal: AbortSignal, check: (id: string) => Promise<T>): Promise<T[]> {
    const results = new Array<T>(ids.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const index = cursor++;
        await this.acquire(signal);
        try {
          signal.throwIfAborted();
          results[index] = await check(ids[index]);
        } finally {
          this.release();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROXY_BATCH_CHECK_CONCURRENCY, ids.length) }, worker));
    return results;
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.active < PROXY_BATCH_CHECK_CONCURRENCY) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.waiting.delete(grant);
        reject(signal.reason);
      };
      this.waiting.add(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private release(): void {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next();
    } else {
      this.active--;
    }
  }
}
