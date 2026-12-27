export const DEFAULT_RECONNECT_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];

export class ReconnectController {
  /**
   * @param {{
   *   delaysMs?: number[],
   *   maxRetries?: number,
   *   scheduleFn?: (fn: () => void, ms: number) => any,
   *   cancelFn?: (handle: any) => void,
   * }} [opts]
   */
  constructor({
    delaysMs = DEFAULT_RECONNECT_DELAYS_MS,
    maxRetries = 5,
    scheduleFn = (fn, ms) => setTimeout(fn, ms),
    cancelFn = (handle) => clearTimeout(handle),
  } = {}) {
    this.delaysMs = Array.isArray(delaysMs) && delaysMs.length > 0
      ? delaysMs.map((d) => Math.max(1000, Number(d) || 5000))
      : [...DEFAULT_RECONNECT_DELAYS_MS];
    this.maxRetries = Math.max(0, Math.floor(Number(maxRetries) || 0));
    this.scheduleFn = scheduleFn;
    this.cancelFn = cancelFn;
    this.attempts = 0;
    this.manualDisconnect = false;
    this.nextRetryAt = 0;
    /** @type {any} */
    this.timer = null;
  }

  /**
   * Mark intentional stop (manual disconnect or STREAM_END) so auto-reconnect stays off.
   */
  stop() {
    this.manualDisconnect = true;
    this.cancelPending();
    this.attempts = 0;
  }

  /**
   * Prepare for a fresh manual connect attempt.
   */
  resetForConnect() {
    this.manualDisconnect = false;
    this.cancelPending();
    this.attempts = 0;
  }

  /**
   * Mark a live connection as healthy so retry count resets.
   */
  onConnected() {
    this.cancelPending();
    this.attempts = 0;
  }

  cancelPending() {
    if (this.timer !== null) {
      this.cancelFn(this.timer);
      this.timer = null;
    }
    this.nextRetryAt = 0;
  }

  /**
   * Schedule next reconnect attempt with capped exponential backoff.
   * @param {(attempt: number) => void} callback
   * @returns {{ scheduled: boolean, attempt: number, delayMs: number, reason?: string }}
   */
  schedule(callback) {
    if (this.manualDisconnect) {
      return { scheduled: false, attempt: this.attempts, delayMs: 0, reason: 'manual_stop' };
    }
    if (this.timer !== null) {
      return { scheduled: false, attempt: this.attempts, delayMs: 0, reason: 'already_scheduled' };
    }
    if (this.attempts >= this.maxRetries) {
      return { scheduled: false, attempt: this.attempts, delayMs: 0, reason: 'max_retries_reached' };
    }

    const delayMs = this.delaysMs[Math.min(this.attempts, this.delaysMs.length - 1)];
    this.attempts += 1;
    const currentAttempt = this.attempts;
    this.nextRetryAt = Date.now() + delayMs;

    this.timer = this.scheduleFn(() => {
      this.timer = null;
      this.nextRetryAt = 0;
      if (this.manualDisconnect) return;
      callback(currentAttempt);
    }, delayMs);

    return { scheduled: true, attempt: currentAttempt, delayMs };
  }

  getStatus() {
    const remainingSec = this.nextRetryAt > 0
      ? Math.max(0, Math.ceil((this.nextRetryAt - Date.now()) / 1000))
      : 0;
    return {
      attempts: this.attempts,
      maxRetries: this.maxRetries,
      scheduled: this.timer !== null,
      nextRetryInSec: remainingSec,
    };
  }
}
