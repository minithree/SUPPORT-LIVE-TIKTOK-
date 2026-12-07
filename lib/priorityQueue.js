export const EVENT_PRIORITY = {
  donate: 1,
  gift: 2,
  chat: 3,
  follow: 4,
  member: 5,
  reminder: 6,
};

export const PRIORITY_LABELS = {
  donate: 'Donate',
  gift: 'Quà tặng',
  chat: 'Bình luận',
  follow: 'Follow mới',
  member: 'Chào mới',
  reminder: 'Nhắc live',
};

const EVENT_EMOTION_CUES = {
  gift: '[cười]',
  follow: '[cười]',
  member: '[cười]',
};

export function formatSpeechForEvent(type, text, maxLength = 240) {
  const cue = EVENT_EMOTION_CUES[type];
  if (!cue) return String(text || '').trim().slice(0, maxLength);
  if (String(text || '').includes(cue)) return String(text).trim().slice(0, maxLength);

  const cleanText = String(text || '').trim().slice(0, Math.max(0, maxLength - cue.length - 1));
  return cleanText ? `${cleanText} ${cue}` : '';
}

/**
 * Priority queue enforcing strict broadcast order:
 * Donate (1) -> Gift (2) -> Chat (3) -> Follow (4) -> Member (5).
 * Within the same priority, older items (FIFO by seq) play first.
 * Chat queue is capped at maxChatQueue (drops oldest chat items when exceeded).
 */
export class PrioritySpeechQueue {
  constructor(maxChatQueue = 15) {
    this.maxChatQueue = Math.max(1, Number(maxChatQueue) || 15);
    this.items = [];
    this.seqCounter = 0;
  }

  setMaxChatQueue(limit) {
    this.maxChatQueue = Math.max(1, Number(limit) || 15);
    this.#trimChatOverflow();
  }

  enqueue(item) {
    const priority = EVENT_PRIORITY[item.type] ?? 99;
    const entry = {
      id: item.id || `${item.type}-${Date.now()}-${this.seqCounter + 1}`,
      seq: ++this.seqCounter,
      priority,
      type: item.type,
      text: String(item.text || '').trim(),
      user: item.user || '',
      meta: item.meta || {},
      createdAt: item.createdAt || new Date().toISOString(),
    };

    if (!entry.text) {
      return { enqueued: false, droppedChatCount: 0, item: null };
    }

    this.items.push(entry);
    this.items.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.seq - b.seq;
    });

    const droppedChatCount = this.#trimChatOverflow();
    return { enqueued: true, droppedChatCount, item: entry };
  }

  #trimChatOverflow() {
    let dropped = 0;
    const chatIndices = [];
    for (let i = 0; i < this.items.length; i += 1) {
      if (this.items[i].type === 'chat') {
        chatIndices.push(i);
      }
    }
    while (chatIndices.length > this.maxChatQueue) {
      const oldestChatIdx = chatIndices.shift();
      this.items.splice(oldestChatIdx, 1);
      dropped += 1;
      // Shift remaining recorded indices down by 1
      for (let j = 0; j < chatIndices.length; j += 1) {
        chatIndices[j] -= 1;
      }
    }
    return dropped;
  }

  dequeue() {
    return this.items.shift() || null;
  }

  clear() {
    const count = this.items.length;
    this.items = [];
    return count;
  }

  size() {
    return this.items.length;
  }

  snapshot(limit = 20) {
    return this.items.slice(0, limit).map((item) => ({
      id: item.id,
      type: item.type,
      priority: item.priority,
      user: item.user,
      text: item.text,
      createdAt: item.createdAt,
    }));
  }
}

/**
 * Per-user cooldown tracker (used for Follow 5m and Welcome 10m).
 */
export class CooldownTracker {
  constructor() {
    this.lastSeen = new Map();
  }

  canTrigger(key, cooldownMs, now = Date.now()) {
    if (!key) return false;
    const normalizedKey = String(key).trim().toLowerCase();
    const prev = this.lastSeen.get(normalizedKey);
    if (prev !== undefined && now - prev < cooldownMs) {
      return false;
    }
    this.lastSeen.set(normalizedKey, now);
    // Keep memory bounded
    if (this.lastSeen.size > 5000) {
      const cutoff = now - Math.max(cooldownMs, 600_000);
      for (const [k, ts] of this.lastSeen.entries()) {
        if (ts < cutoff) this.lastSeen.delete(k);
      }
    }
    return true;
  }

  clear() {
    this.lastSeen.clear();
  }
}

/**
 * Batches newcomer names for `batchMs` (default 3000ms) up to `maxBatch` (default 5)
 * into a single Vietnamese greeting sentence.
 */
export class WelcomeBatcher {
  constructor({ batchMs = 3000, maxBatch = 5, onFlush }) {
    this.batchMs = Math.max(300, Number(batchMs) || 3000);
    this.maxBatch = Math.max(1, Number(maxBatch) || 5);
    this.onFlush = onFlush;
    this.buffer = [];
    this.timer = null;
  }

  setBatchMs(ms) {
    this.batchMs = Math.max(300, Number(ms) || 3000);
  }

  add(displayName) {
    const name = String(displayName || '').trim();
    if (!name) return;
    if (!this.buffer.includes(name)) {
      this.buffer.push(name);
    }

    if (this.buffer.length >= this.maxBatch) {
      this.flush();
      return;
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.flush();
      }, this.batchMs);
    }
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return null;

    const names = this.buffer.splice(0, this.maxBatch);
    const text = formatWelcomeMessage(names);
    if (typeof this.onFlush === 'function') {
      this.onFlush({ names, text });
    }
    return { names, text };
  }

  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = [];
  }
}

export function formatWelcomeMessage(names) {
  if (!Array.isArray(names) || names.length === 0) return '';
  if (names.length === 1) {
    return `Chào mừng ${names[0]} đã vào phòng live nhé!`;
  }
  const last = names[names.length - 1];
  const rest = names.slice(0, -1).join(', ');
  return `Chào mừng ${rest} và ${last} vừa tham gia phòng live!`;
}

export function formatVnd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    return 'một khoản ủng hộ';
  }
  return `${Math.round(num).toLocaleString('vi-VN')} đồng`;
}

export function translateGiftName(giftsDict, giftId, giftName) {
  const dict = giftsDict || { byId: {}, byName: {} };
  const idKey = giftId !== undefined && giftId !== null ? String(giftId) : '';
  if (idKey && dict.byId && dict.byId[idKey]) {
    return dict.byId[idKey];
  }

  const rawName = String(giftName || '').trim();
  if (rawName && dict.byName) {
    if (dict.byName[rawName]) return dict.byName[rawName];
    const lowerTarget = rawName.toLowerCase();
    for (const [eng, vi] of Object.entries(dict.byName)) {
      if (eng.toLowerCase() === lowerTarget) {
        return vi;
      }
    }
  }

  return rawName || 'quà tặng';
}
