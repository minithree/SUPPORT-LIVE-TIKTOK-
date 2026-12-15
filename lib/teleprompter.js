import crypto from 'node:crypto';

export const DEFAULT_WATCHDOG_MS = 20000;
export const DEFAULT_RECENT_CHAT_LIMIT = 8;
export const MIN_OVERLAY_MESSAGE_LENGTH = 2;

/**
 * @param {unknown} providedKey
 * @param {unknown} expectedKey
 */
export function verifyTeleprompterKey(providedKey, expectedKey) {
  const expected = String(expectedKey || '').trim();
  if (!expected) {
    return {
      authorized: false,
      reason: 'not_configured',
      message: 'Biến môi trường TELEPROMPTER_KEY chưa được cấu hình trên máy chủ.',
    };
  }

  const provided = String(providedKey || '').trim();
  if (!provided) {
    return {
      authorized: false,
      reason: 'missing_key',
      message: 'Thiếu tham số ?key=... để mở khóa Teleprompter.',
    };
  }

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return {
      authorized: false,
      reason: 'invalid_key',
      message: 'Mã xác thực ?key=... không khớp với TELEPROMPTER_KEY.',
    };
  }

  return {
    authorized: true,
    reason: 'ok',
    message: 'Đã xác thực Teleprompter.',
  };
}

/**
 * @param {Array<{ id?: string, user?: string, text?: string, timestamp?: string }>} history
 * @param {{ id?: string, user?: string, text?: string, timestamp?: string }} entry
 * @param {number} [limit]
 */
export function pushRecentChat(history = [], entry = {}, limit = DEFAULT_RECENT_CHAT_LIMIT) {
  const cleanText = String(entry?.text || '').replace(/\s+/g, ' ').trim();
  if (!cleanText) return Array.isArray(history) ? [...history] : [];

  const nextItem = {
    id: entry?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    user: String(entry?.user || 'Khán giả').trim() || 'Khán giả',
    text: cleanText.slice(0, 200),
    timestamp: entry?.timestamp || new Date().toISOString(),
  };

  const base = Array.isArray(history) ? history : [];
  const next = [...base, nextItem];
  if (next.length > limit) {
    return next.slice(next.length - limit);
  }
  return next;
}

/**
 * @param {unknown} text
 * @param {number} [minLength]
 */
export function isOverlayMessageValid(text, minLength = MIN_OVERLAY_MESSAGE_LENGTH) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).length >= minLength;
}

/**
 * @param {{ enabled?: boolean }} [opts]
 */
export function canTriggerTeleprompterAi({ enabled = false } = {}) {
  if (!enabled) {
    return {
      allowed: false,
      error: 'Teleprompter AI đang tắt để tiết kiệm token. Hãy bật lại trước khi gọi AI.',
    };
  }
  return { allowed: true, error: '' };
}

/**
 * @param {{
 *   enabled?: boolean,
 *   paused?: boolean,
 *   authedClients?: number,
 *   tiktokStatus?: string,
 * }} [opts]
 */
export function shouldArmTeleprompterWatchdog({
  enabled = false,
  paused = false,
  authedClients = 0,
  tiktokStatus = 'disconnected',
} = {}) {
  if (!enabled || paused) return false;
  return Number(authedClients) > 0 || tiktokStatus === 'connected';
}

export class SilenceWatchdog {
  /**
   * @param {{
   *   timeoutMs?: number,
   *   onSilence?: (() => void | Promise<void>) | undefined,
   *   setTimeoutFn?: typeof setTimeout,
   *   clearTimeoutFn?: typeof clearTimeout,
   *   nowFn?: () => number,
   * }} [opts]
   */
  constructor({
    timeoutMs = DEFAULT_WATCHDOG_MS,
    onSilence = undefined,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    nowFn = () => Date.now(),
  } = {}) {
    this.timeoutMs = Math.max(3000, Number(timeoutMs) || DEFAULT_WATCHDOG_MS);
    this.onSilence = onSilence;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.nowFn = nowFn;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.timer = null;
    this.armed = false;
    this.paused = false;
    /** @type {number | null} */
    this.deadlineAt = null;
    /** @type {number | null} */
    this.lastActivityAt = null;
    /** @type {number | null} */
    this.lastTriggeredAt = null;
  }

  /** @param {boolean} paused */
  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      this.disarm();
    }
  }

  disarm() {
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.armed = false;
    this.deadlineAt = null;
  }

  reset({ arm = true } = {}) {
    this.lastActivityAt = this.nowFn();
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    if (this.paused || !arm) {
      this.armed = false;
      this.deadlineAt = null;
      return;
    }
    this.armed = true;
    this.deadlineAt = this.nowFn() + this.timeoutMs;
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.armed = false;
      this.deadlineAt = null;
      this.lastTriggeredAt = this.nowFn();
      if (typeof this.onSilence === 'function') {
        void this.onSilence();
      }
    }, this.timeoutMs);
  }

  getSnapshot() {
    const now = this.nowFn();
    const remainingMs = this.armed && this.deadlineAt
      ? Math.max(0, this.deadlineAt - now)
      : 0;
    return {
      timeoutMs: this.timeoutMs,
      armed: this.armed,
      paused: this.paused,
      remainingMs,
      deadlineAt: this.deadlineAt,
      lastActivityAt: this.lastActivityAt,
      lastTriggeredAt: this.lastTriggeredAt,
    };
  }
}
