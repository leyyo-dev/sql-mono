/** A transaction that waits for its turn. */
interface Waiting {
  readonly start: () => void;
}

/**
 * How many transactions of one connection are open at once. A transaction holds its connection
 * until it ends, and work beside it (`outsideTransaction`, `requires-new`) needs another one: when
 * open transactions hold the whole pool, each waits for the others. So they leave one connection of
 * the pool free, and the next transaction waits here, not in the queue of the pool, where it would
 * stand in front of the work the open ones wait for.
 */
export class TransactionSlots {
  private _open = 0;
  private readonly _waiting: Waiting[] = [];
  private readonly _poolMax: () => number | undefined;

  /** `poolMax` gives the most connections of the pool now; `undefined` limits nothing. */
  constructor(poolMax: () => number | undefined) {
    this._poolMax = poolMax;
  }

  /**
   * Waits for a turn, in the order of the calls, and returns what gives it back (once; a second
   * call does nothing).
   * @throws {Error} what `late` makes when no turn came within `timeoutMs`; `0` waits as long as it takes.
   */
  async take(timeoutMs: number, late: () => Error): Promise<() => void> {
    if (this._waiting.length > 0 || !this._hasRoom()) {
      await this._turn(timeoutMs, late);
    } else {
      this._open += 1;
    }
    let isHeld = true;
    return () => {
      if (isHeld) {
        isHeld = false;
        this._open -= 1;
        this._next();
      }
    };
  }

  /** Whether one more transaction leaves a connection free; a pool of one has none to leave. */
  private _hasRoom(): boolean {
    const max = this._poolMax();
    return max === undefined || max < 2 || this._open < max - 1;
  }

  private _turn(timeoutMs: number, late: () => Error): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const waiting: Waiting = {
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this._waiting.push(waiting);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this._waiting.splice(this._waiting.indexOf(waiting), 1);
          reject(late());
        }, timeoutMs);
      }
    });
  }

  private _next(): void {
    while (this._waiting.length > 0 && this._hasRoom()) {
      // Counted before it runs on, so nobody takes its turn meanwhile.
      this._open += 1;
      this._waiting.shift()?.start();
    }
  }
}
