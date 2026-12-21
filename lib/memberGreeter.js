export const DEFAULT_MEMBER_MIN_STAY_SEC = 10;
export const MEMBER_COOLDOWN_MS = 10 * 60 * 1000;
export const MEMBER_PENDING_TTL_MS = 2 * 60 * 1000;
export const MEMBER_SWEEP_INTERVAL_MS = 2000;
export const MEMBER_BATCH_MIN_INTERVAL_MS = 10000;
export const MAX_PENDING_MEMBERS = 300;
export const MAX_READY_MEMBERS = 50;
export const MAX_COOLDOWN_MEMBERS = 2000;
export const MAX_MEMBERS_PER_BATCH = 5;

/**
 * Clamp user-configured minimum stay time (in seconds).
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeMemberMinStaySec(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MEMBER_MIN_STAY_SEC;
  return Math.max(5, Math.min(120, Math.round(num)));
}

/**
 * Tracks joining TikTok LIVE viewers and only promotes them into the greeting
 * batch after they remain active/present past `minStayMs`.
 *
 * TikTok Webcast does not emit an individual "leave room" event, so drive-by
 * visitors during viral/trending spikes are never blindly greeted on a timer.
 * Instead, viewers must emit a follow-up presence signal (like, share, or
 * appearing in ROOM_USER ranks/seats) at or after `minStayMs` since joining.
 * Viewers who chat/gift/follow are marked suppressed so they are not greeted
 * twice right next to their chat/gift/follow alert.
 */
export class MemberStayTracker {
  /**
   * @param {{
   *   minStayMs?: number,
   *   cooldownMs?: number,
   *   ttlMs?: number,
   *   batchMinIntervalMs?: number,
   *   maxPending?: number,
   *   maxReady?: number,
   *   maxCooldownEntries?: number,
   *   maxPerBatch?: number,
   * }} [opts]
   */
  constructor({
    minStayMs = DEFAULT_MEMBER_MIN_STAY_SEC * 1000,
    cooldownMs = MEMBER_COOLDOWN_MS,
    ttlMs = MEMBER_PENDING_TTL_MS,
    batchMinIntervalMs = MEMBER_BATCH_MIN_INTERVAL_MS,
    maxPending = MAX_PENDING_MEMBERS,
    maxReady = MAX_READY_MEMBERS,
    maxCooldownEntries = MAX_COOLDOWN_MEMBERS,
    maxPerBatch = MAX_MEMBERS_PER_BATCH,
  } = {}) {
    this.minStayMs = Math.max(1000, Math.round(Number(minStayMs) || DEFAULT_MEMBER_MIN_STAY_SEC * 1000));
    this.cooldownMs = Math.max(1000, Math.round(Number(cooldownMs) || MEMBER_COOLDOWN_MS));
    this.ttlMs = Math.max(this.minStayMs + 5000, Math.round(Number(ttlMs) || MEMBER_PENDING_TTL_MS));
    this.batchMinIntervalMs = Math.max(0, Math.round(Number(batchMinIntervalMs) ?? MEMBER_BATCH_MIN_INTERVAL_MS));
    this.maxPending = Math.max(10, Math.round(Number(maxPending) || MAX_PENDING_MEMBERS));
    this.maxReady = Math.max(5, Math.round(Number(maxReady) || MAX_READY_MEMBERS));
    this.maxCooldownEntries = Math.max(50, Math.round(Number(maxCooldownEntries) || MAX_COOLDOWN_MEMBERS));
    this.maxPerBatch = Math.max(1, Math.round(Number(maxPerBatch) || MAX_MEMBERS_PER_BATCH));

    /** @type {Map<string, { key: string, name: string, joinedAt: number, lastSeenAt: number }>} */
    this.pending = new Map();
    /** @type {Map<string, number>} */
    this.cooldowns = new Map();
    /** @type {Array<{ key: string, name: string, confirmedAt: number }>} */
    this.ready = [];
    this.lastFlushAt = 0;
    this.stats = {
      confirmed: 0,
      skipped: 0,
      evicted: 0,
      suppressed: 0,
    };
  }

  /**
   * @param {number} sec
   */
  setMinStaySec(sec) {
    const cleanSec = normalizeMemberMinStaySec(sec);
    this.minStayMs = cleanSec * 1000;
    if (this.ttlMs < this.minStayMs + 5000) {
      this.ttlMs = this.minStayMs + 5000;
    }
    return cleanSec;
  }

  /**
   * @param {string} key
   * @param {number} now
   */
  isOnCooldown(key, now) {
    const prev = this.cooldowns.get(key);
    if (prev === undefined) return false;
    if (now - prev < this.cooldownMs) return true;
    this.cooldowns.delete(key);
    return false;
  }

  /**
   * @param {string} key
   * @param {number} now
   */
  setCooldown(key, now) {
    if (this.cooldowns.size >= this.maxCooldownEntries) {
      for (const [k, ts] of this.cooldowns.entries()) {
        if (now - ts >= this.cooldownMs) this.cooldowns.delete(k);
      }
      if (this.cooldowns.size >= this.maxCooldownEntries) {
        const oldestKey = this.cooldowns.keys().next().value;
        if (oldestKey !== undefined) this.cooldowns.delete(oldestKey);
      }
    }
    this.cooldowns.set(key, now);
  }

  /**
   * Record a `MEMBER` join event. Does NOT greet or queue TTS.
   * @param {{ key: string, name: string, now?: number }} input
   */
  recordJoin({ key, name, now = Date.now() }) {
    const cleanKey = String(key || '').trim();
    const cleanName = String(name || '').trim();
    if (!cleanKey || !cleanName) return { tracked: false, reason: 'invalid' };
    if (this.isOnCooldown(cleanKey, now)) return { tracked: false, reason: 'cooldown' };

    const existing = this.pending.get(cleanKey);
    if (existing) {
      existing.name = cleanName;
      existing.lastSeenAt = now;
      return { tracked: true, duplicate: true, pendingCount: this.pending.size };
    }

    if (this.pending.size >= this.maxPending) {
      this.pruneExpired({ now });
    }
    while (this.pending.size >= this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
      this.stats.evicted += 1;
      this.stats.skipped += 1;
    }

    this.pending.set(cleanKey, {
      key: cleanKey,
      name: cleanName,
      joinedAt: now,
      lastSeenAt: now,
    });
    return { tracked: true, duplicate: false, pendingCount: this.pending.size };
  }

  /**
   * Record a follow-up presence signal (`LIKE`, `SHARE`, `ROOM_USER`, or `CHAT`/`GIFT`/`FOLLOW`).
   * Only promotes the viewer to the greeting queue when `now - joinedAt >= minStayMs`.
   *
   * @param {{ key: string, name?: string, suppressGreeting?: boolean, now?: number }} input
   */
  recordPresence({ key, name = '', suppressGreeting = false, now = Date.now() }) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { confirmed: false, reason: 'invalid' };

    const entry = this.pending.get(cleanKey);
    if (!entry) {
      if (suppressGreeting) {
        this.setCooldown(cleanKey, now);
      }
      return { confirmed: false, reason: 'not_pending' };
    }

    const cleanName = String(name || entry.name).trim() || entry.name;
    entry.name = cleanName;
    entry.lastSeenAt = now;

    if (suppressGreeting) {
      this.pending.delete(cleanKey);
      this.setCooldown(cleanKey, now);
      this.stats.suppressed += 1;
      return { confirmed: false, reason: 'suppressed' };
    }

    const stayedMs = now - entry.joinedAt;
    if (stayedMs < this.minStayMs) {
      return {
        confirmed: false,
        reason: 'too_soon',
        remainingMs: this.minStayMs - stayedMs,
      };
    }

    this.pending.delete(cleanKey);
    this.setCooldown(cleanKey, now);

    if (this.ready.length >= this.maxReady) {
      this.stats.skipped += 1;
      return { confirmed: false, reason: 'ready_queue_full' };
    }

    this.ready.push({ key: cleanKey, name: cleanName, confirmedAt: now });
    this.stats.confirmed += 1;
    return { confirmed: true, name: cleanName, stayedMs, readyCount: this.ready.length };
  }

  /**
   * Drop expired unconfirmed drive-by viewers and expired cooldown entries.
   * @param {{ now?: number }} [opts]
   */
  pruneExpired({ now = Date.now() } = {}) {
    let expiredCount = 0;
    for (const [k, entry] of this.pending.entries()) {
      if (now - entry.joinedAt >= this.ttlMs) {
        this.pending.delete(k);
        expiredCount += 1;
      }
    }
    this.stats.skipped += expiredCount;

    for (const [k, ts] of this.cooldowns.entries()) {
      if (now - ts >= this.cooldownMs) {
        this.cooldowns.delete(k);
      }
    }
    return expiredCount;
  }

  /**
   * Flush up to `maxPerBatch` confirmed viewer names if `batchMinIntervalMs` has elapsed.
   * @param {{ now?: number, force?: boolean }} [opts]
   * @returns {string[]}
   */
  flushReady({ now = Date.now(), force = false } = {}) {
    this.pruneExpired({ now });
    if (this.ready.length === 0) return [];
    if (!force && this.lastFlushAt > 0 && now - this.lastFlushAt < this.batchMinIntervalMs) {
      return [];
    }
    const batch = this.ready.splice(0, this.maxPerBatch);
    this.lastFlushAt = now;
    return batch.map((item) => item.name);
  }

  getStats() {
    return {
      minStaySec: Math.round(this.minStayMs / 1000),
      pendingCount: this.pending.size,
      readyCount: this.ready.length,
      confirmedCount: this.stats.confirmed,
      skippedCount: this.stats.skipped,
      evictedCount: this.stats.evicted,
      suppressedCount: this.stats.suppressed,
    };
  }

  reset() {
    this.pending.clear();
    this.ready = [];
    this.lastFlushAt = 0;
  }
}
