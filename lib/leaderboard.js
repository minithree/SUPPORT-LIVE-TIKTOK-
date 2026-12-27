export class SessionLeaderboard {
  /**
   * @param {{ maxEntries?: number, vndPerCoin?: number }} [opts]
   */
  constructor({ maxEntries = 100, vndPerCoin = 350 } = {}) {
    this.maxEntries = Math.max(10, Math.floor(Number(maxEntries) || 100));
    this.vndPerCoin = Math.max(1, Math.round(Number(vndPerCoin) || 350));
    /** @type {Map<string, { key: string, user: string, coins: number, vnd: number, giftCount: number, donateCount: number, lastAt: number }>} */
    this.entries = new Map();
  }

  /** @param {number} vndPerCoin */
  setVndPerCoin(vndPerCoin) {
    const n = Number(vndPerCoin);
    if (Number.isFinite(n) && n >= 1 && n <= 100000) {
      this.vndPerCoin = Math.round(n);
    }
  }

  /**
   * @param {{ userId?: string, user?: string, coins?: number, vnd?: number, count?: number, type?: 'gift' | 'donate', now?: number }} payload
   */
  record({ userId = '', user = 'Viewer', coins = 0, vnd = 0, count = 1, type = 'gift', now = Date.now() } = {}) {
    const cleanUser = String(user || 'Viewer').trim().slice(0, 80) || 'Viewer';
    const key = String(userId || cleanUser).trim().toLowerCase();
    if (!key) return null;

    const addVnd = Math.max(0, Number(vnd) || 0);
    const rawCoins = Math.max(0, Number(coins) || 0);
    const addCoins = rawCoins > 0
      ? Math.round(rawCoins)
      : (addVnd > 0 ? Math.floor(addVnd / this.vndPerCoin) : 0);
    const addCount = Math.max(1, Math.floor(Number(count) || 1));

    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        // Evict lowest-score oldest entry
        const sorted = [...this.entries.values()].sort((a, b) => a.coins - b.coins || a.lastAt - b.lastAt);
        if (sorted[0]) this.entries.delete(sorted[0].key);
      }
      entry = {
        key,
        user: cleanUser,
        coins: 0,
        vnd: 0,
        giftCount: 0,
        donateCount: 0,
        lastAt: now,
      };
      this.entries.set(key, entry);
    }

    entry.user = cleanUser;
    entry.coins += addCoins;
    entry.vnd += Math.round(addVnd);
    if (type === 'donate') entry.donateCount += 1;
    else entry.giftCount += addCount;
    entry.lastAt = now;

    return { ...entry };
  }

  /**
   * @param {number} [limit]
   */
  getTop(limit = 3) {
    const cap = Math.max(1, Math.min(20, Math.floor(Number(limit) || 3)));
    return [...this.entries.values()]
      .sort((a, b) => b.coins - a.coins || b.vnd - a.vnd || b.lastAt - a.lastAt)
      .slice(0, cap)
      .map((item, idx) => ({
        rank: idx + 1,
        user: item.user,
        coins: item.coins,
        vnd: item.vnd,
        giftCount: item.giftCount,
        donateCount: item.donateCount,
      }));
  }

  getSummary(limit = 3) {
    let totalCoins = 0;
    let totalVnd = 0;
    for (const e of this.entries.values()) {
      totalCoins += e.coins;
      totalVnd += e.vnd;
    }
    return {
      top: this.getTop(limit),
      uniqueSupporters: this.entries.size,
      totalCoins,
      totalVnd,
    };
  }

  reset() {
    this.entries.clear();
  }
}
