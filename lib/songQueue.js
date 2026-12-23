export const MAX_SONG_QUEUE = 3;
export const SONG_FOCUS_TIMEOUT_MS = 90_000;
export const ZYPAGE_MIN_SONG_VND = 15_000;

export const SONG_STATUS_WAITING_TITLE = 'Đang chờ ghi tên bài...';
export const SONG_STATUS_MISSING_TITLE = 'Chưa ghi tên bài';

export const SONG_GIFTS = [
  {
    id: 'cap',
    name: 'Mũ lưỡi trai',
    englishName: 'Cap',
    coins: 99,
    icon: '🧢',
    reward: 'Hát 1 đoạn VN (15–30s)',
    shortReward: '1 đoạn VN',
    aliases: ['mu luoi trai', 'cap', 'baseball cap', 'sun hat'],
  },
  {
    id: 'sushi',
    name: 'Sushi ca hát',
    englishName: 'Singing Sushi',
    coins: 299,
    icon: '🍣',
    reward: 'Hát 1 bài VN / 1 đoạn ngoại',
    shortReward: '1 bài VN / 1 đoạn ngoại',
    aliases: ['sushi ca hat', 'singing sushi', 'music sushi'],
  },
  {
    id: 'crown',
    name: 'Vương miện rồng',
    englishName: 'Dragon Crown',
    coins: 500,
    icon: '🐉',
    reward: 'Cả bài ngoại / Thử thách VIP',
    shortReward: 'Cả bài ngoại VIP',
    aliases: ['vuong mien rong', 'dragon crown', 'dragon tiara'],
  },
];

const WHEEL_COUNT_GIFT_ALIASES = new Set([
  'rose',
  'hoa hong',
  'tiktok',
  'logo tiktok',
  'tiktok logo',
]);

/**
 * Strip Vietnamese diacritics, punctuation, and extra spaces for strict normalized matching.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeGiftKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strict match against the 3 official singing gifts.
 * @param {{ giftName?: unknown, diamondCount?: unknown }} input
 */
export function matchSongGift({ giftName = '' } = {}) {
  const key = normalizeGiftKey(giftName);
  if (!key) return null;

  for (const gift of SONG_GIFTS) {
    if (normalizeGiftKey(gift.name) === key || normalizeGiftKey(gift.englishName) === key) {
      return gift;
    }
    if (gift.aliases.includes(key)) {
      return gift;
    }
  }
  return null;
}

/**
 * Strict match for Rose (Hoa hồng) or TikTok (Logo TikTok) wheel progress gifts.
 * @param {unknown} giftName
 * @returns {boolean}
 */
export function isWheelProgressGift(giftName) {
  const key = normalizeGiftKey(giftName);
  if (!key) return false;
  return WHEEL_COUNT_GIFT_ALIASES.has(key);
}

/**
 * Map a Zypage VND donation (>= 15k) to the matching singing tier.
 * @param {unknown} amountVnd
 */
export function resolveSongTierFromVnd(amountVnd) {
  const amount = Number(amountVnd) || 0;
  if (amount >= 150_000) return SONG_GIFTS[2];
  if (amount >= 50_000) return SONG_GIFTS[1];
  return SONG_GIFTS[0];
}

/**
 * Normalize user keys so userId and uniqueId can both locate the active focus lock.
 * @param {{ userId?: unknown, uniqueId?: unknown, user?: unknown }} input
 * @returns {string[]}
 */
function buildIdentityKeys({ userId = '', uniqueId = '', user = '' } = {}) {
  const keys = [];
  const raw = [userId, uniqueId].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
  for (const k of raw) {
    if (!keys.includes(k)) keys.push(k);
  }
  if (keys.length === 0) {
    const fallback = normalizeGiftKey(user);
    if (fallback) keys.push(fallback);
  }
  return keys;
}

export class SongQueueManager {
  /**
   * @param {{
   *   enabled?: boolean,
   *   maxQueue?: number,
   *   focusTimeoutMs?: number,
   *   nowFn?: () => number,
   * }} [opts]
   */
  constructor({
    enabled = true,
    maxQueue = MAX_SONG_QUEUE,
    focusTimeoutMs = SONG_FOCUS_TIMEOUT_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.enabled = Boolean(enabled);
    this.maxQueue = Math.max(1, Math.min(10, Math.round(Number(maxQueue) || MAX_SONG_QUEUE)));
    this.focusTimeoutMs = Math.max(5_000, Math.round(Number(focusTimeoutMs) || SONG_FOCUS_TIMEOUT_MS));
    this.nowFn = nowFn;

    /** @type {Array<any>} */
    this.queue = [];
    /** @type {Map<string, { queueId: string, expireAt: number, keys: string[], user: string }>} */
    this.activeSingers = new Map();
    /** @type {Array<any>} */
    this.history = [];
    this.seq = 0;
  }

  /** @param {boolean} enabled */
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    return this.enabled;
  }

  /** @param {string} queueId */
  _clearFocusByQueueId(queueId) {
    for (const [k, entry] of this.activeSingers.entries()) {
      if (entry.queueId === queueId) {
        this.activeSingers.delete(k);
      }
    }
  }

  /**
   * Expire any active 90s focus locks whose timer elapsed.
   * Slots stay in the queue and display "Chưa ghi tên bài".
   * @param {{ now?: number }} [opts]
   */
  pruneExpiredFocus({ now = this.nowFn() } = {}) {
    /** @type {Array<any>} */
    const expiredSlots = [];
    const seenIds = new Set();

    for (const [k, entry] of this.activeSingers.entries()) {
      if (now >= entry.expireAt) {
        this.activeSingers.delete(k);
        if (!seenIds.has(entry.queueId)) {
          seenIds.add(entry.queueId);
          const slot = this.queue.find((item) => item.id === entry.queueId);
          if (slot && slot.focusActive) {
            slot.focusActive = false;
            slot.focusExpired = true;
            slot.expireAt = null;
            if (slot.songName === SONG_STATUS_WAITING_TITLE) {
              slot.songName = SONG_STATUS_MISSING_TITLE;
            }
            expiredSlots.push({ ...slot });
          }
        }
      }
    }

    return {
      changed: expiredSlots.length > 0,
      expiredSlots,
    };
  }

  /**
   * Register a TikTok singing gift and lock the sender in activeSingers for 90s.
   * @param {{
   *   userId?: string,
   *   uniqueId?: string,
   *   user?: string,
   *   giftName?: string,
   *   repeatCount?: number,
   *   diamondCount?: number,
   *   now?: number,
   * }} input
   */
  registerGiftRequest({
    userId = '',
    uniqueId = '',
    user = 'Khán giả',
    giftName = '',
    repeatCount = 1,
    diamondCount = 0,
    now = this.nowFn(),
  } = {}) {
    this.pruneExpiredFocus({ now });

    const matchedGift = matchSongGift({ giftName, diamondCount });
    if (!matchedGift) {
      return { ok: false, matched: false, reason: 'not_song_gift' };
    }
    if (!this.enabled) {
      return { ok: false, matched: true, reason: 'feature_disabled', gift: matchedGift };
    }
    if (this.queue.length >= this.maxQueue) {
      return {
        ok: false,
        matched: true,
        reason: 'queue_full',
        gift: matchedGift,
        maxQueue: this.maxQueue,
      };
    }

    const cleanUser = String(user || uniqueId || 'Khán giả').trim().slice(0, 60) || 'Khán giả';
    const keys = buildIdentityKeys({ userId, uniqueId, user: cleanUser });
    this.seq += 1;
    const queueId = `song-${now}-${this.seq}`;
    const expireAt = now + this.focusTimeoutMs;

    const slot = {
      id: queueId,
      userId: String(userId || '').trim(),
      uniqueId: String(uniqueId || '').trim(),
      user: cleanUser,
      giftId: matchedGift.id,
      giftName: matchedGift.name,
      giftIcon: matchedGift.icon,
      coins: matchedGift.coins,
      repeatCount: Math.max(1, Number(repeatCount) || 1),
      tierLabel: matchedGift.shortReward,
      tierDetail: matchedGift.reward,
      songName: SONG_STATUS_WAITING_TITLE,
      source: 'tiktok_gift',
      amountVnd: 0,
      focusActive: true,
      focusExpired: false,
      expireAt,
      createdAt: new Date(now).toISOString(),
      confirmedAt: null,
    };

    this.queue.push(slot);

    const lockEntry = { queueId, expireAt, keys, user: cleanUser };
    for (const k of keys) {
      this.activeSingers.set(k, lockEntry);
    }

    const focusSec = Math.round(this.focusTimeoutMs / 1000);
    return {
      ok: true,
      matched: true,
      slot: { ...slot },
      position: this.queue.length,
      queue: this.getQueueSnapshot(),
      ttsText: `${cleanUser} ơi, hãy comment tên bài hát muốn đặt trong ${focusSec} giây nhé!`,
    };
  }

  /**
   * Register a song request directly from Zypage webhook (>= 15,000 VND).
   * No Focus step required because the donation message already includes the song name.
   * @param {{
   *   user?: string,
   *   amount?: number,
   *   message?: string,
   *   now?: number,
   * }} input
   */
  registerDonateRequest({
    user = 'Mạnh thường quân',
    amount = 0,
    message = '',
    now = this.nowFn(),
  } = {}) {
    this.pruneExpiredFocus({ now });

    const amountVnd = Math.round(Number(amount) || 0);
    if (amountVnd < ZYPAGE_MIN_SONG_VND) {
      return { ok: false, matched: false, reason: 'below_min_amount', minAmount: ZYPAGE_MIN_SONG_VND };
    }
    if (!this.enabled) {
      return { ok: false, matched: true, reason: 'feature_disabled' };
    }
    if (this.queue.length >= this.maxQueue) {
      return { ok: false, matched: true, reason: 'queue_full', maxQueue: this.maxQueue };
    }

    const cleanUser = String(user || 'Mạnh thường quân').trim().slice(0, 60) || 'Mạnh thường quân';
    const cleanSong = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const tier = resolveSongTierFromVnd(amountVnd);

    this.seq += 1;
    const queueId = `song-${now}-${this.seq}`;
    const slot = {
      id: queueId,
      userId: '',
      uniqueId: '',
      user: cleanUser,
      giftId: tier.id,
      giftName: 'Donate Zypage',
      giftIcon: '💸',
      coins: 0,
      repeatCount: 1,
      tierLabel: tier.shortReward,
      tierDetail: tier.reward,
      songName: cleanSong || SONG_STATUS_MISSING_TITLE,
      source: 'zypage_donate',
      amountVnd,
      focusActive: false,
      focusExpired: false,
      expireAt: null,
      createdAt: new Date(now).toISOString(),
      confirmedAt: cleanSong ? new Date(now).toISOString() : null,
    };

    this.queue.push(slot);
    const pos = this.queue.length;
    return {
      ok: true,
      matched: true,
      slot: { ...slot },
      position: pos,
      queue: this.getQueueSnapshot(),
      ttsText: cleanSong
        ? `Đã chốt bài ${cleanSong} của ${cleanUser} vào hàng chờ số ${pos}!`
        : `${cleanUser} đã đặt 1 lượt hát vào hàng chờ số ${pos}!`,
    };
  }

  /**
   * Capture a TikTok chat comment from a focused sender and bind it to their queue slot.
   * @param {{
   *   userId?: string,
   *   uniqueId?: string,
   *   user?: string,
   *   comment?: string,
   *   now?: number,
   * }} input
   */
  captureChatComment({
    userId = '',
    uniqueId = '',
    user = '',
    comment = '',
    now = this.nowFn(),
  } = {}) {
    const expired = this.pruneExpiredFocus({ now });
    const cleanComment = String(comment || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!cleanComment || this.activeSingers.size === 0) {
      return { matched: false, expiredChanged: expired.changed, expiredSlots: expired.expiredSlots };
    }

    const keys = buildIdentityKeys({ userId, uniqueId, user });
    /** @type {{ queueId: string, expireAt: number, keys: string[], user: string } | undefined} */
    let lockEntry;
    for (const k of keys) {
      const candidate = this.activeSingers.get(k);
      if (candidate && candidate.expireAt > now) {
        lockEntry = candidate;
        break;
      }
    }

    if (!lockEntry) {
      return { matched: false, expiredChanged: expired.changed, expiredSlots: expired.expiredSlots };
    }

    const idx = this.queue.findIndex((item) => item.id === lockEntry.queueId);
    this._clearFocusByQueueId(lockEntry.queueId);

    if (idx < 0) {
      return { matched: false, expiredChanged: expired.changed, expiredSlots: expired.expiredSlots };
    }

    const slot = this.queue[idx];
    slot.songName = cleanComment;
    slot.focusActive = false;
    slot.focusExpired = false;
    slot.expireAt = null;
    slot.confirmedAt = new Date(now).toISOString();

    const position = idx + 1;
    return {
      matched: true,
      slot: { ...slot },
      position,
      queue: this.getQueueSnapshot(),
      expiredChanged: expired.changed,
      ttsText: `Đã chốt bài ${cleanComment} của ${slot.user} vào hàng chờ số ${position}!`,
    };
  }

  /**
   * Complete the first song in the queue (/song/next).
   */
  completeNext() {
    this.pruneExpiredFocus();
    if (this.queue.length === 0) {
      return { ok: false, reason: 'queue_empty' };
    }
    const done = this.queue.shift();
    this._clearFocusByQueueId(done.id);
    const record = { ...done, focusActive: false, status: 'completed', completedAt: new Date(this.nowFn()).toISOString() };
    this.history.unshift(record);
    if (this.history.length > 20) this.history.length = 20;
    return { ok: true, slot: record, queue: this.getQueueSnapshot() };
  }

  /**
   * Skip a specific song slot or the first slot (/song/skip).
   * @param {string} [queueId]
   */
  skipSlot(queueId) {
    this.pruneExpiredFocus();
    if (this.queue.length === 0) {
      return { ok: false, reason: 'queue_empty' };
    }
    const idx = queueId ? this.queue.findIndex((item) => item.id === queueId) : 0;
    if (idx < 0) {
      return { ok: false, reason: 'not_found' };
    }
    const [removed] = this.queue.splice(idx, 1);
    this._clearFocusByQueueId(removed.id);
    const record = { ...removed, focusActive: false, status: 'skipped', completedAt: new Date(this.nowFn()).toISOString() };
    this.history.unshift(record);
    if (this.history.length > 20) this.history.length = 20;
    return { ok: true, slot: record, queue: this.getQueueSnapshot() };
  }

  /**
   * Manually edit a song title (/song/edit).
   * @param {{ queueId?: string, songName?: string }} input
   */
  editSlotSong({ queueId = '', songName = '' } = {}) {
    this.pruneExpiredFocus();
    const cleanName = String(songName || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!cleanName) {
      return { ok: false, reason: 'empty_song_name' };
    }
    const target = queueId
      ? this.queue.find((item) => item.id === queueId)
      : this.queue[0];
    if (!target) {
      return { ok: false, reason: 'not_found' };
    }
    target.songName = cleanName;
    target.focusActive = false;
    target.focusExpired = false;
    target.expireAt = null;
    target.confirmedAt = new Date(this.nowFn()).toISOString();
    this._clearFocusByQueueId(target.id);
    return { ok: true, slot: { ...target }, queue: this.getQueueSnapshot() };
  }

  getQueueSnapshot() {
    return this.queue.map((item) => ({ ...item }));
  }

  getState() {
    this.pruneExpiredFocus();
    const uniqueFocused = new Set(Array.from(this.activeSingers.values()).map((e) => e.queueId));
    return {
      enabled: this.enabled,
      maxQueue: this.maxQueue,
      count: this.queue.length,
      focusTimeoutSec: Math.round(this.focusTimeoutMs / 1000),
      gifts: SONG_GIFTS.map((g) => ({
        id: g.id,
        name: g.name,
        coins: g.coins,
        icon: g.icon,
        reward: g.reward,
        shortReward: g.shortReward,
      })),
      queue: this.getQueueSnapshot(),
      activeFocusCount: uniqueFocused.size,
      activeFocusIds: Array.from(uniqueFocused),
    };
  }
}
