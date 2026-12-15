export const EVENT_PRIORITIES = {
  donate: 0,
  gift: 1,
  chat: 2,
  follow: 3,
  member: 4,
  reminder: 5,
};

export const PRIORITY_LABELS = {
  donate: 'DONATE',
  gift: 'QUÀ TẶNG',
  chat: 'BÌNH LUẬN',
  follow: 'FOLLOW',
  member: 'THÀNH VIÊN',
  reminder: 'NHẮC LIVE',
  sfx: 'SOUND FX',
  system: 'HỆ THỐNG',
};

export class PrioritySpeechQueue {
  constructor() {
    /** @type {Array<{ id: string, type: string, priority: number, seq: number, user: string, text: string, meta: Record<string, any>, createdAt: string }>} */
    this.items = [];
    this.seqCounter = 0;
  }

  /**
   * @param {{ id?: string, type?: string, user?: string, text?: string, meta?: Record<string, any> }} entry
   */
  enqueue(entry) {
    const type = String(entry?.type || 'chat').toLowerCase();
    const priority = type in EVENT_PRIORITIES ? EVENT_PRIORITIES[/** @type {keyof typeof EVENT_PRIORITIES} */ (type)] : 9;
    const text = String(entry?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return { enqueued: false, item: null };

    const item = {
      id: entry?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      priority,
      seq: ++this.seqCounter,
      user: String(entry?.user || '').trim(),
      text,
      meta: entry?.meta || {},
      createdAt: new Date().toISOString(),
    };

    this.items.push(item);
    this.items.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
    return { enqueued: true, item };
  }

  dequeue() {
    return this.items.shift() || null;
  }

  size() {
    return this.items.length;
  }

  clear() {
    const count = this.items.length;
    this.items.length = 0;
    return count;
  }
}

/**
 * @param {string} text
 */
export function sanitizeForSpeech(text, maxLength = 240) {
  let clean = String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength).trim();
  }
  return clean;
}
