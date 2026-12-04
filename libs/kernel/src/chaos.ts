/**
 * Fault injection for demonstrating (and testing) recovery. Every process exposes these through
 * /_chaos/* when CHAOS_ENABLED=true. "Crash" is a real SIGKILL of the process: no handlers run,
 * unacked messages return to the broker, open transactions roll back - the same as `docker kill`.
 */
export interface ChaosSnapshot {
  paused: boolean;
  crashAfter: number | null;
  crashWhere: 'before-handler' | 'after-handler';
  handled: number;
}

class Chaos {
  paused = false;
  crashAfter: number | null = null;
  crashWhere: 'before-handler' | 'after-handler' = 'after-handler';
  handled = 0;

  arm(messages: number, where: 'before-handler' | 'after-handler' = 'after-handler'): void {
    this.crashAfter = messages;
    this.crashWhere = where;
  }
  disarm(): void {
    this.crashAfter = null;
  }
  /**
   * Called around each message. 'after-handler': die when the n-th handler returns (its effects are
   * committed but the message is not acked yet, so it is redelivered). 'before-handler': handle n
   * messages, then die on the next one before doing any work.
   */
  tick(phase: 'before-handler' | 'after-handler'): void {
    if (this.crashAfter === null || phase !== this.crashWhere) return;
    this.handled++;
    if (phase === 'after-handler' ? this.handled >= this.crashAfter : this.handled > this.crashAfter) this.die();
  }
  die(): never {
    process.kill(process.pid, 'SIGKILL');
    // unreachable, SIGKILL is not catchable; keeps the type checker honest
    throw new Error('killed');
  }
  snapshot(): ChaosSnapshot {
    return { paused: this.paused, crashAfter: this.crashAfter, crashWhere: this.crashWhere, handled: this.handled };
  }
}

export const chaos = new Chaos();
