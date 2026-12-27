/**
 * Batches rapid same-user / same-gift bursts into a single TTS speech alert
 * while still allowing gift counts to pass through immediately to queue/wheel logic.
 */
export class GiftSpeechBatcher {
  /**
   * @param {{
   *   windowMs?: number,
   *   onFlush?: (entry: { user: string, giftName: string, totalCount: number, diamondCount: number, giftId: string }) => void,
   *   scheduleFn?: (fn: () => void, ms: number) => any,
   *   cancelFn?: (handle: any) => void,
   * }} [opts]
   */
  constructor({
    windowMs = 4000,
    onFlush = () => {},
    scheduleFn = (fn, ms) => setTimeout(fn, ms),
    cancelFn = (handle) => clearTimeout(handle),
  } = {}) {
    this.windowMs = Math.max(0, Math.min(15000, Math.round(Number(windowMs) || 0)));
    this.onFlush = onFlush;
    this.scheduleFn = scheduleFn;
    this.cancelFn = cancelFn;
    /** @type {Map<string, { user: string, giftName: string, giftId: string, totalCount: number, diamondCount: number, timer: any }>} */
    this.pending = new Map();
  }

  /** @param {number} windowMs */
  setWindowMs(windowMs) {
    this.windowMs = Math.max(0, Math.min(15000, Math.round(Number(windowMs) || 0)));
  }

  /**
   * @param {{ userId?: string, user: string, giftId?: string, giftName: string, repeatCount?: number, diamondCount?: number }} event
   */
  push({ userId = '', user, giftId = '', giftName, repeatCount = 1, diamondCount = 0 }) {
    const cleanUser = String(user || 'Khán giả').trim();
    const cleanGift = String(giftName || 'Quà tặng').trim();
    const cleanId = String(giftId || '').trim();
    const addCount = Math.max(1, Math.floor(Number(repeatCount) || 1));
    const coins = Math.max(0, Number(diamondCount) || 0);

    if (this.windowMs <= 0) {
      this.onFlush({ user: cleanUser, giftName: cleanGift, giftId: cleanId, totalCount: addCount, diamondCount: coins });
      return { batched: false, totalCount: addCount };
    }

    const key = `${String(userId || cleanUser).toLowerCase()}::${cleanId || cleanGift.toLowerCase()}`;
    const existing = this.pending.get(key);
    if (existing) {
      existing.totalCount += addCount;
      existing.diamondCount = Math.max(existing.diamondCount, coins);
      this.cancelFn(existing.timer);
      existing.timer = this.scheduleFn(() => this.flushKey(key), this.windowMs);
      return { batched: true, totalCount: existing.totalCount };
    }

    const entry = {
      user: cleanUser,
      giftName: cleanGift,
      giftId: cleanId,
      totalCount: addCount,
      diamondCount: coins,
      timer: this.scheduleFn(() => this.flushKey(key), this.windowMs),
    };
    this.pending.set(key, entry);
    return { batched: true, totalCount: entry.totalCount };
  }

  /** @param {string} key */
  flushKey(key) {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    this.onFlush({
      user: entry.user,
      giftName: entry.giftName,
      giftId: entry.giftId,
      totalCount: entry.totalCount,
      diamondCount: entry.diamondCount,
    });
  }

  flushAll() {
    const keys = [...this.pending.keys()];
    for (const key of keys) {
      const entry = this.pending.get(key);
      if (entry) this.cancelFn(entry.timer);
      this.flushKey(key);
    }
  }

  clear() {
    for (const entry of this.pending.values()) {
      this.cancelFn(entry.timer);
    }
    this.pending.clear();
  }
}
