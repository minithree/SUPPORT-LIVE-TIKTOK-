import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { encodeTtsAudioPayload } from './lib/wav.js';
import { DEFAULT_BANNED_WORDS, filterChatText, sanitizeForSpeech } from './lib/textFilter.js';
import {
  CooldownTracker,
  PRIORITY_LABELS,
  PrioritySpeechQueue,
  WelcomeBatcher,
  formatSpeechForEvent,
  formatVnd,
  translateGiftName,
} from './lib/priorityQueue.js';
import { maskSecret, verifyWebhookRequest } from './lib/auth.js';
import {
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './lib/tiktokPayload.js';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  VIETNAMESE_TTS_MODELS,
  findVietnameseTtsModel,
  isAllowedVietnameseTtsVoice,
  synthesizeVieNeuSpeech,
} from './lib/ttsModels.js';
import { synthesizeTextRead } from './lib/textreadTts.js';
import { synthesizeOpenAiCompatible } from './lib/openaiTts.js';
import { synthesizeGoogleTts } from './lib/googleTts.js';
import { synthesizeSoundOfText } from './lib/soundOfTextTts.js';
import {
  DEFAULT_PIPER_VOICE,
  PIPER_VOICES,
  isPiperAvailable,
  synthesizePiperLocal,
} from './lib/piperTts.js';
import { DEFAULT_EDGE_VOICE, synthesizeEdgeNeural } from './lib/msedgeTts.js';
import {
  describeTtsFallbackChain,
  normalizeTtsProvider,
  synthesizeWithFallback,
} from './lib/ttsRouter.js';
import {
  MAX_SFX_BYTES,
  MAX_SFX_ITEMS,
  clampSfxVolume,
  deleteUploadedSfxFile,
  fetchMyInstantsAudio,
  formatBytes,
  getServerStorageInfo,
  loadSoundEffectsStore,
  resolveMyInstantsSound,
  saveSoundEffectsStore,
  saveUploadedSfxFile,
  toPublicSoundEffect,
} from './lib/myinstants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const GIFTS_FILE = path.resolve(__dirname, 'gifts_vi.json');
const SOUND_EFFECTS_FILE = path.resolve(__dirname, 'sound_effects.json');
const SFX_UPLOADS_DIR = path.resolve(__dirname, 'sfx_uploads');
const ENV_FILE = path.resolve(__dirname, '.env');

function loadOptionalDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error('[env] Không thể đọc tệp .env:', err.message);
  }
}

loadOptionalDotEnv(ENV_FILE);

const PORT = Number(process.env.PORT) || 3667;
const HOST = '0.0.0.0';

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

function loadGiftsDictionary() {
  try {
    const raw = fs.readFileSync(GIFTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      byId: parsed?.byId && typeof parsed.byId === 'object' ? parsed.byId : {},
      byName: parsed?.byName && typeof parsed.byName === 'object' ? parsed.byName : {},
    };
  } catch {
    return { byId: {}, byName: {} };
  }
}

function saveGiftsDictionary(dict) {
  const sanitized = {
    byId: dict?.byId && typeof dict.byId === 'object' ? dict.byId : {},
    byName: dict?.byName && typeof dict.byName === 'object' ? dict.byName : {},
  };
  fs.writeFileSync(GIFTS_FILE, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  return sanitized;
}

let giftsDict = loadGiftsDictionary();
let soundEffects = loadSoundEffectsStore(SOUND_EFFECTS_FILE);
const sfxAudioCache = new Map();
try {
  fs.mkdirSync(SFX_UPLOADS_DIR, { recursive: true });
} catch (err) {
  console.error('[sfx] Không thể tạo thư mục sfx_uploads:', err?.message || err);
}

const config = {
  enabledEvents: {
    donate: true,
    gift: true,
    chat: true,
    follow: true,
    member: true,
    reminder: process.env.LIVE_REMINDER_ENABLED !== 'false',
  },
  chatFilterMode: process.env.CHAT_FILTER_MODE === 'mask' ? 'mask' : 'skip',
  welcomeBatchMs: Math.max(500, Number(process.env.WELCOME_BATCH_MS) || 3000),
  welcomeCooldownMin: Math.max(0, Number(process.env.WELCOME_COOLDOWN_MIN) || 10),
  followCooldownMin: Math.max(0, Number(process.env.FOLLOW_COOLDOWN_MIN) || 5),
  liveReminderIntervalMin: Math.max(5, Math.min(120, Number(process.env.LIVE_REMINDER_INTERVAL_MIN) || 10)),
  liveReminderText: String(process.env.LIVE_REMINDER_TEXT || 'Nhắc mọi người thả tim và chia sẻ live nhé. Hãy ủng hộ bằng cách follow kênh!')
    .trim().slice(0, 500),
  ttsModel: findVietnameseTtsModel(process.env.TTS_MODEL)?.id || DEFAULT_TTS_MODEL,
  voiceId: isAllowedVietnameseTtsVoice(DEFAULT_TTS_MODEL, process.env.VOICE_ID)
    ? process.env.VOICE_ID.trim()
    : DEFAULT_TTS_VOICE,
  ttsEndpoint: String(process.env.TTS_ENDPOINT || '').trim(),
  ttsProvider: normalizeTtsProvider(process.env.TTS_PROVIDER || 'google'),
  ttsApiKey: String(process.env.TTS_API_KEY || '').trim(),
  ttsVoice: String(process.env.TTS_VOICE || process.env.VOICE_ID || DEFAULT_EDGE_VOICE).trim(),
  ttsSpeed: Math.max(0.25, Math.min(4, Number(process.env.TTS_SPEED) || 1)),
  ttsTimeoutMs: Math.max(1000, Math.min(30000, Number(process.env.TTS_TIMEOUT_MS) || 5000)),
  maxCommentLength: Math.max(40, Math.min(500, Number(process.env.MAX_COMMENT_LENGTH) || 240)),
  ttsSpeaker: ['speaker1', 'speaker2'].includes(process.env.TEXTREAD_TTS_SPEAKER)
    ? process.env.TEXTREAD_TTS_SPEAKER
    : 'speaker2',
  piperVoice: PIPER_VOICES.some((v) => v.id === process.env.PIPER_VOICE)
    ? process.env.PIPER_VOICE
    : DEFAULT_PIPER_VOICE,
  readUsername: true,
  bannedWords: process.env.BANNED_WORDS
    ? process.env.BANNED_WORDS.split(',').map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_BANNED_WORDS],
};

const speechQueue = new PrioritySpeechQueue();
const followCooldown = new CooldownTracker();
const welcomeCooldown = new CooldownTracker();
const pendingGiftCombos = new Map();

// Map<ServerResponse, { clientType: 'player' | 'setup' }>
const sseClients = new Map();
const logs = [];
const MAX_LOGS = 120;

const state = {
  tiktokStatus: 'disconnected', // disconnected | connecting | connected | error
  tiktokUsername: '',
  roomId: '',
  viewerCount: 0,
  lastError: '',
  stats: {
    donate: 0,
    gift: 0,
    chat: 0,
    follow: 0,
    member: 0,
    reminder: 0,
    filtered: 0,
    spoken: 0,
  },
  currentlySpeaking: null,
};

const ttsHealth = {
  status: 'unknown',
  checkedAt: null,
  latencyMs: null,
  error: '',
};

async function probeOpenAiEndpoint() {
  if (!config.ttsEndpoint) {
    return { status: 'degraded', error: 'TTS_ENDPOINT chưa được cấu hình.' };
  }

  const started = Date.now();
  try {
    const headers = {};
    if (config.ttsApiKey) headers.Authorization = `Bearer ${config.ttsApiKey}`;
    const response = await fetch(config.ttsEndpoint, {
      method: 'HEAD',
      headers,
      signal: AbortSignal.timeout(config.ttsTimeoutMs),
    });
    if ([200, 401, 403, 405].includes(response.status)) {
      return { status: 'ok', latencyMs: Date.now() - started, error: '' };
    }
    return {
      status: 'degraded',
      latencyMs: Date.now() - started,
      error: `TTS_ENDPOINT phản hồi HTTP ${response.status}.`,
    };
  } catch (err) {
    return {
      status: 'degraded',
      latencyMs: Date.now() - started,
      error: err?.message || 'Không thể kết nối TTS_ENDPOINT.',
    };
  }
}

let tiktokConnection = null;
let isProcessingQueue = false;
let liveReminderTimer = null;

function hasValidWebhookSecret() {
  const secret = String(process.env.WEBHOOK_SECRET || '').trim();
  return secret.length > 0;
}

function countConnectedPlayers() {
  let players = 0;
  for (const meta of sseClients.values()) {
    if (meta.clientType === 'player') players += 1;
  }
  return players;
}

function broadcastSse(eventName, data, targetClientType = 'all') {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  let delivered = 0;
  for (const [res, meta] of sseClients.entries()) {
    if (targetClientType !== 'all' && meta.clientType !== targetClientType) {
      continue;
    }
    try {
      res.write(payload);
      delivered += 1;
    } catch {
      sseClients.delete(res);
    }
  }
  return delivered;
}

function addLog(entry) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    type: entry.type || 'system',
    label: PRIORITY_LABELS[entry.type] || entry.label || 'Hệ thống',
    user: entry.user || '',
    text: entry.text || '',
    status: entry.status || 'queued', // queued | spoken | filtered | error | info
    meta: entry.meta || {},
  };
  logs.unshift(item);
  if (logs.length > MAX_LOGS) {
    logs.length = MAX_LOGS;
  }
  broadcastSse('log', item, 'all');
  return item;
}

function broadcastStatus() {
  broadcastSse('status', getPublicSnapshot(), 'all');
}

function getStorageSnapshot() {
  return getServerStorageInfo(SFX_UPLOADS_DIR);
}

function broadcastSfxList() {
  broadcastSse(
    'sfx_list',
    {
      items: soundEffects.map(toPublicSoundEffect),
      storage: getStorageSnapshot(),
    },
    'all'
  );
}

function getPublicSnapshot() {
  return {
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    roomId: state.roomId,
    viewerCount: state.viewerCount,
    lastError: state.lastError,
    stats: { ...state.stats },
    queueSize: speechQueue.size(),
    queuePreview: speechQueue.snapshot(12),
    currentlySpeaking: state.currentlySpeaking,
    enabledEvents: { ...config.enabledEvents },
    webhookConfigured: hasValidWebhookSecret(),
    ttsModel: config.ttsModel,
    voiceId: config.voiceId,
    ttsEndpoint: config.ttsEndpoint,
    ttsProvider: config.ttsProvider,
    ttsFallbackChain: describeTtsFallbackChain(config.ttsProvider),
    ttsSpeaker: config.ttsSpeaker,
    piperVoice: config.piperVoice,
    piperAvailable: isPiperAvailable(config.piperVoice),
    ttsVoice: config.ttsVoice,
    ttsSpeed: config.ttsSpeed,
    ttsTimeoutMs: config.ttsTimeoutMs,
    maxCommentLength: config.maxCommentLength,
    liveReminderEnabled: config.enabledEvents.reminder,
    liveReminderIntervalMin: config.liveReminderIntervalMin,
    liveReminderText: config.liveReminderText,
    ttsHealth: { ...ttsHealth },
    playerClients: countConnectedPlayers(),
    soundEffects: soundEffects.map(toPublicSoundEffect),
    sfxStorage: getStorageSnapshot(),
  };
}

function enqueueSpeech({ type, user, text, meta = {} }) {
  if (!config.enabledEvents[type]) {
    return null;
  }
  const cleanText = sanitizeForSpeech(formatSpeechForEvent(type, text), config.maxCommentLength);
  if (!cleanText) return null;

  const result = speechQueue.enqueue({
    type,
    user,
    text: cleanText,
    meta,
  });

  if (result.enqueued) {
    state.stats[type] = (state.stats[type] || 0) + 1;
    addLog({
      type,
      user,
      text: cleanText,
      status: 'queued',
      meta,
    });
    broadcastStatus();
    void processSpeechQueue();
  }
  return result.item;
}

const welcomeBatcher = new WelcomeBatcher({
  batchMs: config.welcomeBatchMs,
  maxBatch: 5,
  onFlush: ({ names, text }) => {
    if (!config.enabledEvents.member) return;
    enqueueSpeech({
      type: 'member',
      user: names.join(', '),
      text,
      meta: { count: names.length, names },
    });
  },
});

function stopLiveReminder() {
  if (liveReminderTimer) {
    clearInterval(liveReminderTimer);
    liveReminderTimer = null;
  }
}

function startLiveReminder() {
  stopLiveReminder();
  if (!config.enabledEvents.reminder) return;

  const intervalMs = config.liveReminderIntervalMin * 60 * 1000;
  liveReminderTimer = setInterval(() => {
    if (state.tiktokStatus !== 'connected' || !config.enabledEvents.reminder) return;
    enqueueSpeech({
      type: 'reminder',
      user: '',
      text: config.liveReminderText,
      meta: { simulated: false, liveReminder: true },
    });
  }, intervalMs);
}

async function callVieNeuSpeechOnce(requestBody) {
  try {
    const response = await fetch(config.ttsEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(120000),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      return {
        ok: false,
        status: response.status,
        error: `VieNeu TTS HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 240)}` : ''}`,
      };
    }

    const arrayBuf = await response.arrayBuffer();
    const audioBuffer = Buffer.from(arrayBuf);
    if (audioBuffer.length === 0) {
      return {
        ok: false,
        status: 502,
        error: 'VieNeu TTS trả về dữ liệu âm thanh rỗng.',
      };
    }

    return {
      ok: true,
      status: response.status,
      buffer: audioBuffer,
      contentType: response.headers.get('content-type') || '',
    };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: `Không kết nối được VieNeu TTS tại ${config.ttsEndpoint}: ${err?.message || 'lỗi kết nối.'}`,
    };
  }
}

async function synthesizeVieNeuAudio(text) {
  const cleanText = String(text || '').replace(/\s*\[cười\]/gi, '').trim();
  const started = Date.now();

  const result = await synthesizeWithFallback({
    provider: config.ttsProvider,
    text: cleanText,
    handlers: {
      openai: async (inputText) => {
        if (!config.ttsEndpoint) {
          throw new Error('TTS_ENDPOINT chưa được cấu hình.');
        }
        return synthesizeOpenAiCompatible({
          endpoint: config.ttsEndpoint,
          apiKey: config.ttsApiKey,
          voice: config.ttsVoice,
          speed: config.ttsSpeed,
          model: config.ttsModel,
          text: inputText,
          timeoutMs: config.ttsTimeoutMs,
        });
      },
      google: async (inputText) =>
        synthesizeGoogleTts(inputText, {
          timeoutMs: Math.max(5000, config.ttsTimeoutMs),
        }),
      soundoftext: async (inputText) =>
        synthesizeSoundOfText(inputText, {
          timeoutMs: Math.max(6000, config.ttsTimeoutMs),
        }),
      piper: async (inputText) =>
        synthesizePiperLocal({
          text: inputText,
          voice: config.piperVoice,
          speed: config.ttsSpeed,
          timeoutMs: Math.max(8000, config.ttsTimeoutMs),
        }),
      edge: async (inputText) =>
        synthesizeEdgeNeural({
          text: inputText,
          voice: config.ttsVoice,
          speed: config.ttsSpeed,
          timeoutMs: Math.max(6000, config.ttsTimeoutMs),
        }),
      textread: async (inputText) =>
        synthesizeTextRead(inputText, {
          speaker: config.ttsSpeaker,
          timeoutMs: Math.max(6000, config.ttsTimeoutMs),
        }),
    },
  });

  ttsHealth.checkedAt = new Date().toISOString();
  ttsHealth.latencyMs = Date.now() - started;
  if (result.audioParts && result.audioParts.length > 0) {
    ttsHealth.status = result.primaryError ? 'degraded' : 'ok';
    ttsHealth.error = result.primaryError || '';
  } else {
    ttsHealth.status = 'degraded';
    ttsHealth.error = result.errorReason || 'TTS máy chủ lỗi.';
  }

  return {
    ...result,
    ttsSpeed: config.ttsSpeed,
  };
}

async function processSpeechQueue() {
  if (isProcessingQueue || countConnectedPlayers() === 0) return;
  isProcessingQueue = true;

  try {
    while (speechQueue.size() > 0) {
      if (countConnectedPlayers() === 0) break;
      const item = speechQueue.dequeue();
      if (!item) break;

      state.currentlySpeaking = {
        id: item.id,
        type: item.type,
        user: item.user,
        text: item.text,
      };
      broadcastStatus();

      const synth = await synthesizeVieNeuAudio(item.text);

      // Only Link Đọc (`client=player`) receives `audio` packets
      const delivered = broadcastSse(
        'audio',
        {
          id: item.id,
          type: item.type,
          label: PRIORITY_LABELS[item.type] || item.type,
          user: item.user,
          text: item.text,
          audioBase64: synth.audioBase64,
          audioParts: synth.audioParts,
          audioMime: synth.audioMime,
          wavBase64: synth.wavBase64,
          ttsMode: synth.ttsMode,
          ttsSpeed: synth.ttsSpeed,
          errorReason: synth.errorReason,
          createdAt: item.createdAt,
        },
        'player'
      );

      if (delivered === 0) {
        speechQueue.enqueue(item);
        break;
      }
      state.stats.spoken += 1;

      if (synth.errorReason) {
        addLog({
          type: 'system',
          label: 'TTS',
          text: `Fallback giọng trình duyệt: ${synth.errorReason}`,
          status: 'error',
        });
      }
    }
  } finally {
    state.currentlySpeaking = null;
    isProcessingQueue = false;
    broadcastStatus();
  }
}

// Payload extractors imported from ./lib/tiktokPayload.js

function dispatchGiftSpeech({ userId, nickname, giftId, giftName, repeatCount }) {
  if (!config.enabledEvents.gift) return;
  const viName = translateGiftName(giftsDict, giftId, giftName);
  const countPhrase = repeatCount > 1 ? `${repeatCount} ${viName}` : viName;
  const text = `Cảm ơn ${nickname} đã tặng ${countPhrase}!`;
  enqueueSpeech({
    type: 'gift',
    user: nickname,
    text,
    meta: { userId, giftId, giftName, viName, repeatCount },
  });
}

function clearPendingCombos() {
  for (const entry of pendingGiftCombos.values()) {
    clearTimeout(entry.timer);
  }
  pendingGiftCombos.clear();
}

async function disconnectTikTok(reasonText = 'Đã ngắt kết nối kênh TikTok.') {
  clearPendingCombos();
  welcomeBatcher.clear();
  stopLiveReminder();

  if (tiktokConnection) {
    try {
      tiktokConnection.removeAllListeners();
      await tiktokConnection.disconnect();
    } catch {
      // ignore disconnect errors
    }
    tiktokConnection = null;
  }

  state.tiktokStatus = 'disconnected';
  state.roomId = '';
  state.viewerCount = 0;
  addLog({
    type: 'system',
    label: 'Kết nối',
    text: reasonText,
    status: 'info',
  });
  broadcastStatus();
}

async function connectTikTok(rawUsername) {
  const cleanUser = String(rawUsername || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/(www\.)?tiktok\.com\/@/i, '')
    .split(/[/?#]/)[0];

  if (!cleanUser) {
    throw new Error('Vui lòng nhập TikTok Username hợp lệ.');
  }

  await disconnectTikTok(`Đang chuyển sang kênh @${cleanUser}...`);

  state.tiktokStatus = 'connecting';
  state.tiktokUsername = cleanUser;
  state.lastError = '';
  broadcastStatus();

  const connOptions = {
    processInitialData: false,
    enableExtendedGiftInfo: false,
    fetchRoomInfoOnConnect: true,
  };
  const signApiKey = String(process.env.TIKTOK_SIGN_API_KEY || '').trim();
  if (signApiKey) {
    connOptions.signApiKey = signApiKey;
  }

  const conn = new TikTokLiveConnection(cleanUser, connOptions);
  tiktokConnection = conn;

  conn.on(ControlEvent.CONNECTED, (connState) => {
    if (tiktokConnection !== conn) return;
    state.tiktokStatus = 'connected';
    state.roomId = String(connState?.roomId || '');
    state.lastError = '';
    startLiveReminder();
    addLog({
      type: 'system',
      label: 'Kết nối',
      text: `Đã kết nối phòng LIVE @${cleanUser}${state.roomId ? ` (Room ${state.roomId})` : ''}.`,
      status: 'info',
    });
    broadcastStatus();
  });

  conn.on(ControlEvent.DISCONNECTED, (ev) => {
    if (tiktokConnection !== conn) return;
    state.tiktokStatus = 'disconnected';
    state.viewerCount = 0;
    stopLiveReminder();
    addLog({
      type: 'system',
      label: 'Ngắt kết nối',
      text: `Phòng LIVE @${cleanUser} đã ngắt kết nối${ev?.reason ? ` (${ev.reason})` : ''}.`,
      status: 'info',
    });
    broadcastStatus();
  });

  conn.on(ControlEvent.ERROR, (err) => {
    if (tiktokConnection !== conn) return;
    const msg = err?.info || err?.message || 'Lỗi kết nối TikTok LIVE.';
    state.lastError = msg;
    addLog({
      type: 'system',
      label: 'Lỗi TikTok',
      text: msg,
      status: 'error',
    });
    broadcastStatus();
  });

  conn.on(WebcastEvent.STREAM_END, () => {
    if (tiktokConnection !== conn) return;
    void disconnectTikTok(`Phiên LIVE của @${cleanUser} đã kết thúc.`);
  });

  conn.on(WebcastEvent.ROOM_USER, (data) => {
    if (tiktokConnection !== conn) return;
    state.viewerCount = extractViewerCount(data);
    broadcastStatus();
  });

  conn.on(WebcastEvent.CHAT, (data) => {
    if (!config.enabledEvents.chat) return;
    const { nickname, uniqueId } = extractTikTokUser(data);
    const rawComment = extractTikTokComment(data);
    if (!rawComment) return;

    const filtered = filterChatText(rawComment, config.bannedWords, config.chatFilterMode);
    if (!filtered.allowed) {
      state.stats.filtered += 1;
      addLog({
        type: 'chat',
        user: nickname || uniqueId,
        text: `Đã chặn bình luận nhạy cảm: "${rawComment.slice(0, 80)}"`,
        status: 'filtered',
      });
      broadcastStatus();
      return;
    }

    const spokenText = config.readUsername
      ? `${nickname || uniqueId} nói: ${filtered.filteredText}`
      : filtered.filteredText;

    enqueueSpeech({
      type: 'chat',
      user: nickname || uniqueId,
      text: spokenText,
    });
  });

  conn.on(WebcastEvent.GIFT, (data) => {
    if (!config.enabledEvents.gift) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const { giftId, giftName, giftType, repeatCount, repeatEnd } = extractTikTokGift(data);
    const displayUser = nickname || uniqueId;
    const comboKey = `${userId}:${giftId || giftName}`;

    if (giftType === 1 && !repeatEnd) {
      const existing = pendingGiftCombos.get(comboKey);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pendingGiftCombos.delete(comboKey);
        dispatchGiftSpeech({
          userId,
          nickname: displayUser,
          giftId,
          giftName,
          repeatCount,
        });
      }, 12000);
      pendingGiftCombos.set(comboKey, { timer, repeatCount });
      return;
    }

    const existing = pendingGiftCombos.get(comboKey);
    if (existing) {
      clearTimeout(existing.timer);
      pendingGiftCombos.delete(comboKey);
    }

    dispatchGiftSpeech({
      userId,
      nickname: displayUser,
      giftId,
      giftName,
      repeatCount,
    });
  });

  conn.on(WebcastEvent.FOLLOW, (data) => {
    if (!config.enabledEvents.follow) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const cooldownMs = config.followCooldownMin * 60 * 1000;
    if (!followCooldown.canTrigger(userId, cooldownMs)) return;

    const displayUser = nickname || uniqueId;
    enqueueSpeech({
      type: 'follow',
      user: displayUser,
      text: `Cảm ơn ${displayUser} đã theo dõi kênh!`,
    });
  });

  conn.on(WebcastEvent.MEMBER, (data) => {
    if (!config.enabledEvents.member) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const cooldownMs = config.welcomeCooldownMin * 60 * 1000;
    if (!welcomeCooldown.canTrigger(userId, cooldownMs)) return;

    welcomeBatcher.add(nickname || uniqueId);
  });

  try {
    await conn.connect();
    return getPublicSnapshot();
  } catch (err) {
    if (tiktokConnection === conn) {
      tiktokConnection = null;
    }
    const rawMsg = String(err?.message || err?.info || '');
    let friendlyMsg = rawMsg || `Không thể kết nối phòng LIVE @${cleanUser}.`;
    if (rawMsg.includes("isn't online")) {
      friendlyMsg = `Kênh @${cleanUser} hiện chưa phát LIVE (hoặc đã kết thúc phiên).`;
    } else if (rawMsg.includes('Too many connections') || rawMsg.includes('429')) {
      friendlyMsg = 'Kết nối miễn phí tạm thời bị giới hạn lượt, hãy thử lại sau ít phút hoặc thêm TIKTOK_SIGN_API_KEY.';
    }
    state.tiktokStatus = 'error';
    state.lastError = friendlyMsg;
    addLog({
      type: 'system',
      label: 'Lỗi kết nối',
      text: state.lastError,
      status: 'error',
    });
    broadcastStatus();
    throw new Error(friendlyMsg);
  }
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Dữ liệu gửi lên vượt quá giới hạn cho phép.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('JSON không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

function readBinaryBody(req, maxBytes = MAX_SFX_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      reject(new Error(`File vượt quá giới hạn tối đa ${formatBytes(maxBytes)}.`));
      req.resume();
      return;
    }

    let size = 0;
    const chunks = [];
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new Error(`File vượt quá giới hạn tối đa ${formatBytes(maxBytes)}.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function safeDecodeHeaderValue(rawVal) {
  const val = String(rawVal || '').trim();
  if (!val) return '';
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function serveHtmlPage(res, fileName) {
  const target = path.resolve(PUBLIC_DIR, fileName);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'Truy cập bị từ chối.' });
    return;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    sendJson(res, 404, { error: 'Không tìm thấy trang.' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(target).pipe(res);
}

function serveStaticFile(res, urlPathname) {
  if (urlPathname === '/' || urlPathname === '/player' || urlPathname === '/player.html') {
    serveHtmlPage(res, 'player.html');
    return;
  }
  if (urlPathname === '/setup' || urlPathname === '/setup.html') {
    serveHtmlPage(res, 'setup.html');
    return;
  }

  const cleanRel = urlPathname.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, cleanRel);

  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'Truy cập bị từ chối.' });
    return;
  }

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    sendJson(res, 404, { error: 'Không tìm thấy tài nguyên.' });
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  };

  res.writeHead(200, {
    'Content-Type': mimeTypes[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(resolved).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Health check for Railway
    if (method === 'GET' && pathname === '/api/health') {
      const ttsConfigured = config.ttsProvider === 'openai'
        ? Boolean(config.ttsEndpoint)
        : true;
      let ttsStatus = 'Unknown';
      if (!ttsConfigured) {
        ttsStatus = 'Degraded';
      } else if (config.ttsProvider !== 'openai') {
        ttsStatus = 'OK';
      } else {
        const probe = await probeOpenAiEndpoint();
        ttsHealth.status = probe.status;
        ttsHealth.checkedAt = new Date().toISOString();
        ttsHealth.latencyMs = probe.latencyMs;
        ttsHealth.error = probe.error;
        ttsStatus = probe.status === 'ok' ? 'OK' : 'Degraded';
      }
      sendJson(res, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        tiktokStatus: state.tiktokStatus,
        ttsProvider: config.ttsProvider,
        ttsStatus,
        ttsConfigured,
        ttsEndpoint: config.ttsEndpoint,
        ttsHealth: { ...ttsHealth },
      });
      return;
    }

    // Public snapshot
    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, {
        ...getPublicSnapshot(),
        logs: logs.slice(0, 60),
      });
      return;
    }

    // Server-Sent Events (SSE): `?client=player` receives audio; `?client=setup` skips audio
    if (method === 'GET' && pathname === '/api/events') {
      const clientParam = reqUrl.searchParams.get('client');
      const clientType = clientParam === 'setup' ? 'setup' : 'player';

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      sseClients.set(res, { clientType });
      broadcastStatus();

      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          ...getPublicSnapshot(),
          clientType,
          logs: logs.slice(0, 60),
        })}\n\n`
      );
      if (clientType === 'player') void processSpeechQueue();

      const heartbeat = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(res);
        }
      }, 20000);

      req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
        broadcastStatus();
      });
      return;
    }

    // External Donate Webhook (checks x-webhook-secret ONLY when WEBHOOK_SECRET env var is set)
    if (method === 'POST' && pathname === '/webhook/donate') {
      const expectedSecret = process.env.WEBHOOK_SECRET || '';
      const provided = req.headers['x-webhook-secret'];
      if (!verifyWebhookRequest(provided, expectedSecret)) {
        sendJson(res, 401, { error: 'Sai x-webhook-secret.' });
        return;
      }

      const body = await readJsonBody(req);
      const donor = String(body?.donor || body?.username || body?.sender || body?.name || 'Mạnh thường quân').trim();
      const amount = Number(body?.amount ?? body?.value ?? 0);
      const rawNote = String(body?.message || body?.note || body?.comment || '').trim();
      const filteredNote = rawNote
        ? filterChatText(rawNote, config.bannedWords, config.chatFilterMode)
        : { allowed: true, filteredText: '' };

      const amountText = formatVnd(amount);
      const noteSentence =
        filteredNote.allowed && filteredNote.filteredText
          ? ` với lời nhắn: ${filteredNote.filteredText}`
          : '';

      const spokenText = `Cảm ơn ${donor} vừa ủng hộ ${amountText}${noteSentence}!`;
      const enqueued = enqueueSpeech({
        type: 'donate',
        user: donor,
        text: spokenText,
        meta: { amount, note: filteredNote.filteredText || '' },
      });

      sendJson(res, 200, { ok: true, queued: Boolean(enqueued), text: spokenText });
      return;
    }

    // Control APIs (open directly without password)
    if (method === 'POST' && pathname === '/api/connect') {
      const body = await readJsonBody(req);
      try {
        const snapshot = await connectTikTok(body?.username);
        sendJson(res, 200, { ok: true, state: snapshot });
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'Không thể kết nối phòng LIVE.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/disconnect') {
      await disconnectTikTok('Đã ngắt kết nối TikTok LIVE.');
      sendJson(res, 200, { ok: true, state: getPublicSnapshot() });
      return;
    }

    if (method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, {
        ok: true,
        config: {
          ...config,
          ttsFallbackChain: describeTtsFallbackChain(config.ttsProvider),
          piperAvailable: isPiperAvailable(config.piperVoice),
          piperVoices: PIPER_VOICES,
          ttsApiKey: '',
          ttsApiKeyConfigured: Boolean(config.ttsApiKey),
          ttsApiKeyMasked: maskSecret(config.ttsApiKey),
        },
        ttsModels: VIETNAMESE_TTS_MODELS,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);

      if (
        body?.ttsProvider !== undefined &&
        !['google', 'soundoftext', 'sot', 'piper', 'piper-local', 'local', 'edge', 'edge-neural', 'msedge', 'textread', 'openai', 'openai-compatible', 'textreadtts-free', 'vieneu'].includes(
          String(body.ttsProvider).trim().toLowerCase()
        )
      ) {
        sendJson(res, 400, { error: 'Provider TTS không hợp lệ.' });
        return;
      }
      if (
        body?.piperVoice !== undefined &&
        !PIPER_VOICES.some((v) => v.id === String(body.piperVoice).trim())
      ) {
        sendJson(res, 400, { error: 'Giọng Piper Local không hợp lệ.' });
        return;
      }
      if (body?.ttsModel !== undefined && (
        typeof body.ttsModel !== 'string' ||
        !findVietnameseTtsModel(body.ttsModel)
      )) {
        sendJson(res, 400, { error: 'Chỉ được chọn model VieNeu TTS tiếng Việt được hỗ trợ.' });
        return;
      }
      const modelForVoice = typeof body?.ttsModel === 'string'
        ? body.ttsModel.trim()
        : config.ttsModel;
      if (body?.voiceId !== undefined && (
        typeof body.voiceId !== 'string' ||
        !isAllowedVietnameseTtsVoice(modelForVoice, body.voiceId)
      )) {
        sendJson(res, 400, { error: 'Chỉ được chọn voice VieNeu có trong danh sách hỗ trợ.' });
        return;
      }
      if (body?.ttsSpeaker !== undefined && !['speaker1', 'speaker2'].includes(body.ttsSpeaker)) {
        sendJson(res, 400, { error: 'Giọng TextReadTTS không hợp lệ.' });
        return;
      }

      if (body?.enabledEvents && typeof body.enabledEvents === 'object') {
        for (const key of ['donate', 'gift', 'chat', 'follow', 'member', 'reminder']) {
          if (typeof body.enabledEvents[key] === 'boolean') {
            config.enabledEvents[key] = body.enabledEvents[key];
          }
        }
        stopLiveReminder();
        if (state.tiktokStatus === 'connected') startLiveReminder();
      }
      if (body?.chatFilterMode === 'skip' || body?.chatFilterMode === 'mask') {
        config.chatFilterMode = body.chatFilterMode;
      }
      if (body?.welcomeBatchMs !== undefined) {
        const ms = Number(body.welcomeBatchMs);
        if (Number.isFinite(ms) && ms >= 500 && ms <= 15000) {
          config.welcomeBatchMs = Math.round(ms);
          welcomeBatcher.setBatchMs(config.welcomeBatchMs);
        }
      }
      if (body?.welcomeCooldownMin !== undefined) {
        const mins = Number(body.welcomeCooldownMin);
        if (Number.isFinite(mins) && mins >= 0 && mins <= 120) {
          config.welcomeCooldownMin = mins;
        }
      }
      if (body?.followCooldownMin !== undefined) {
        const mins = Number(body.followCooldownMin);
        if (Number.isFinite(mins) && mins >= 0 && mins <= 120) {
          config.followCooldownMin = mins;
        }
      }
      if (body?.liveReminderIntervalMin !== undefined) {
        const mins = Number(body.liveReminderIntervalMin);
        if (Number.isFinite(mins) && mins >= 5 && mins <= 120) {
          config.liveReminderIntervalMin = Math.round(mins);
        }
      }
      if (typeof body?.liveReminderText === 'string') {
        config.liveReminderText = body.liveReminderText.trim().slice(0, 500)
          || 'Nhắc mọi người thả tim và chia sẻ live nhé. Hãy ủng hộ bằng cách follow kênh!';
      }
      if (typeof body?.ttsModel === 'string') {
        config.ttsModel = body.ttsModel.trim();
      }
      if (typeof body?.ttsSpeaker === 'string') {
        config.ttsSpeaker = body.ttsSpeaker;
      }
      if (typeof body?.piperVoice === 'string') {
        config.piperVoice = body.piperVoice.trim();
      }
      if (typeof body?.ttsProvider === 'string') {
        config.ttsProvider = normalizeTtsProvider(body.ttsProvider);
      }
      if (typeof body?.ttsEndpoint === 'string') {
        config.ttsEndpoint = body.ttsEndpoint.trim().slice(0, 500);
      }
      if (typeof body?.ttsApiKey === 'string' && body.ttsApiKey.trim()) {
        config.ttsApiKey = body.ttsApiKey.trim().slice(0, 500);
      }
      if (typeof body?.ttsVoice === 'string') {
        config.ttsVoice = body.ttsVoice.trim().slice(0, 120) || 'vi-VN-HoaiMyNeural';
      }
      if (body?.ttsSpeed !== undefined) {
        const speed = Number(body.ttsSpeed);
        if (Number.isFinite(speed) && speed >= 0.25 && speed <= 4) {
          config.ttsSpeed = speed;
        }
      }
      if (body?.ttsTimeoutMs !== undefined) {
        const timeout = Number(body.ttsTimeoutMs);
        if (Number.isFinite(timeout) && timeout >= 1000 && timeout <= 30000) {
          config.ttsTimeoutMs = Math.round(timeout);
        }
      }
      if (body?.maxCommentLength !== undefined) {
        const length = Number(body.maxCommentLength);
        if (Number.isFinite(length) && length >= 40 && length <= 500) {
          config.maxCommentLength = Math.round(length);
        }
      }
      if (typeof body?.voiceId === 'string') {
        config.voiceId = body.voiceId.trim().slice(0, 120);
      } else if (typeof body?.ttsModel === 'string') {
        const modelSpec = findVietnameseTtsModel(config.ttsModel);
        config.voiceId = modelSpec.defaultVoice;
      }
      if (typeof body?.readUsername === 'boolean') {
        config.readUsername = body.readUsername;
      }
      if (Array.isArray(body?.bannedWords)) {
        config.bannedWords = body.bannedWords
          .map((w) => String(w || '').trim())
          .filter(Boolean)
          .slice(0, 300);
      }
      stopLiveReminder();
      if (state.tiktokStatus === 'connected') startLiveReminder();
      addLog({
        type: 'system',
        label: 'Cấu hình',
        text: 'Đã cập nhật cấu hình sự kiện, giọng đọc và bộ lọc.',
        status: 'info',
      });
      broadcastStatus();
      sendJson(res, 200, {
        ok: true,
        config: {
          ...config,
          ttsFallbackChain: describeTtsFallbackChain(config.ttsProvider),
          piperAvailable: isPiperAvailable(config.piperVoice),
          piperVoices: PIPER_VOICES,
          ttsApiKey: '',
          ttsApiKeyConfigured: Boolean(config.ttsApiKey),
          ttsApiKeyMasked: maskSecret(config.ttsApiKey),
        },
        ttsModels: VIETNAMESE_TTS_MODELS,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/gifts') {
      sendJson(res, 200, { ok: true, gifts: giftsDict });
      return;
    }

    if (method === 'POST' && pathname === '/api/gifts') {
      const body = await readJsonBody(req);
      const nextGifts = body?.gifts || body;
      if (!nextGifts || typeof nextGifts !== 'object') {
        sendJson(res, 400, { error: 'Dữ liệu từ điển quà không hợp lệ.' });
        return;
      }

      const cleanById = {};
      const cleanByName = {};
      if (nextGifts.byId && typeof nextGifts.byId === 'object') {
        for (const [k, v] of Object.entries(nextGifts.byId)) {
          const key = String(k).trim();
          const val = String(v || '').trim();
          if (key && val) cleanById[key] = val;
        }
      }
      if (nextGifts.byName && typeof nextGifts.byName === 'object') {
        for (const [k, v] of Object.entries(nextGifts.byName)) {
          const key = String(k).trim();
          const val = String(v || '').trim();
          if (key && val) cleanByName[key] = val;
        }
      }

      giftsDict = saveGiftsDictionary({ byId: cleanById, byName: cleanByName });
      addLog({
        type: 'system',
        label: 'Từ điển quà',
        text: `Đã lưu ${Object.keys(giftsDict.byName).length} tên quà và ${Object.keys(giftsDict.byId).length} mã quà.`,
        status: 'info',
      });
      sendJson(res, 200, { ok: true, gifts: giftsDict });
      return;
    }

    if (method === 'POST' && pathname === '/api/test') {
      const body = await readJsonBody(req);
      const type = String(body?.type || 'chat').trim();

      async function respondWithTestSpeech({ type: eventType, user, text, meta = {} }) {
        const eventText = formatSpeechForEvent(eventType, text);
        if (body?.preview !== true) {
          enqueueSpeech({ type: eventType, user, text: eventText, meta: { ...meta, simulated: true } });
          sendJson(res, 200, { ok: true, text: eventText });
          return;
        }

        const cleanText = sanitizeForSpeech(eventText, config.maxCommentLength);
        if (!cleanText) {
          sendJson(res, 400, { error: 'Nội dung test không hợp lệ.' });
          return;
        }
        const synth = await synthesizeVieNeuAudio(cleanText);
        addLog({
          type: eventType,
          user,
          text: cleanText,
          status: 'test',
          meta: { ...meta, simulated: true },
        });
        sendJson(res, 200, { ok: true, text: cleanText, ...synth });
      }

      if (type === 'donate') {
        const donor = String(body?.user || 'Minh Anh').trim();
        const amount = Number(body?.amount ?? 50000);
        const note = String(body?.text || 'Chúc streamer buổi tối vui vẻ!').trim();
        const spokenText = `Cảm ơn ${donor} vừa ủng hộ ${formatVnd(amount)} với lời nhắn: ${note}!`;
        await respondWithTestSpeech({ type, user: donor, text: spokenText, meta: { amount } });
        return;
      }

      if (type === 'gift') {
        const user = String(body?.user || 'Hải Đăng').trim();
        const giftId = body?.giftId ?? 5655;
        const giftName = String(body?.giftName || 'Rose').trim();
        const repeatCount = Math.max(1, Number(body?.repeatCount) || 3);
        const viName = translateGiftName(giftsDict, giftId, giftName);
        const spokenText = `Cảm ơn ${user} đã tặng ${repeatCount} ${viName}!`;
        await respondWithTestSpeech({ type, user, text: spokenText, meta: { giftId, giftName, repeatCount } });
        return;
      }

      if (type === 'chat') {
        const user = String(body?.user || 'Bảo Ngọc').trim();
        const rawText = String(body?.text || 'Kênh nay nói chuyện cuốn quá mọi người ơi!').trim();
        const filtered = filterChatText(rawText, config.bannedWords, config.chatFilterMode);
        if (!filtered.allowed) {
          state.stats.filtered += 1;
          addLog({
            type: 'chat',
            user,
            text: `Test lọc thành công (đã chặn): "${rawText}"`,
            status: 'filtered',
          });
          broadcastStatus();
          sendJson(res, 200, { ok: true, filtered: true });
          return;
        }
        const spokenText = config.readUsername ? `${user} nói: ${filtered.filteredText}` : filtered.filteredText;
        await respondWithTestSpeech({ type, user, text: spokenText });
        return;
      }

      if (type === 'follow') {
        const user = String(body?.user || 'Quốc Khánh').trim();
        const spokenText = `Cảm ơn ${user} đã theo dõi kênh!`;
        await respondWithTestSpeech({ type, user, text: spokenText });
        return;
      }

      if (type === 'reminder') {
        const spokenText = String(body?.text || config.liveReminderText).trim();
        await respondWithTestSpeech({
          type,
          user: '',
          text: spokenText,
          meta: { liveReminder: true, simulated: true },
        });
        return;
      }

      if (type === 'member') {
        const names = Array.isArray(body?.names) && body.names.length > 0
          ? body.names
          : ['Tuấn Kiệt', 'Thảo Vy', 'Gia Huy'];
        const spokenText = `Chào mừng ${names.slice(0, -1).join(', ')} và ${names[names.length - 1]} vừa tham gia phòng live!`;
        await respondWithTestSpeech({ type, user: names.join(', '), text: spokenText, meta: { count: names.length } });
        return;
      }

      sendJson(res, 400, { error: 'Loại sự kiện test không hợp lệ.' });
      return;
    }

    if (method === 'POST' && pathname === '/api/clear-queue') {
      const cleared = speechQueue.clear();
      welcomeBatcher.clear();
      addLog({
        type: 'system',
        label: 'Hàng đợi',
        text: `Đã xóa ${cleared} mục đang chờ trong hàng đợi.`,
        status: 'info',
      });
      broadcastStatus();
      sendJson(res, 200, { ok: true, cleared });
      return;
    }

    // Sound Effects (MyInstants + MP3/WAV upload -> plays on Link Đọc `/`)
    if (method === 'GET' && pathname === '/api/sfx') {
      sendJson(res, 200, {
        ok: true,
        items: soundEffects.map(toPublicSoundEffect),
        storage: getStorageSnapshot(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/sfx/storage') {
      sendJson(res, 200, { ok: true, storage: getStorageSnapshot() });
      return;
    }

    if (method === 'POST' && pathname === '/api/sfx/upload') {
      if (soundEffects.length >= MAX_SFX_ITEMS) {
        sendJson(res, 400, { error: `Đã đạt giới hạn tối đa ${MAX_SFX_ITEMS} sound effects.` });
        return;
      }
      const storageBefore = getStorageSnapshot();
      const declaredSize = Number(req.headers['content-length'] || 0);
      if (storageBefore.statError) {
        sendJson(res, 500, {
          error: `Không kiểm tra được dung lượng trống máy chủ: ${storageBefore.statError}`,
          storage: storageBefore,
        });
        return;
      }
      if (!storageBefore.canUpload || (declaredSize > 0 && declaredSize > storageBefore.availableForUploadBytes)) {
        sendJson(res, 507, {
          error: `Dung lượng trống máy chủ không đủ (còn ${formatBytes(storageBefore.freeBytes)}, cần chừa tối thiểu ${formatBytes(storageBefore.minFreeBytes)}).`,
          storage: storageBefore,
        });
        return;
      }
      try {
        const buffer = await readBinaryBody(req, MAX_SFX_BYTES);
        const originalFileName = safeDecodeHeaderValue(req.headers['x-file-name']);
        const customName = safeDecodeHeaderValue(req.headers['x-sfx-name']);
        const volume = req.headers['x-sfx-volume'];
        const mimeType = String(req.headers['content-type'] || '');

        const { item, storage } = saveUploadedSfxFile({
          uploadsDir: SFX_UPLOADS_DIR,
          buffer,
          originalFileName,
          name: customName,
          volume,
          mimeType,
        });

        soundEffects = saveSoundEffectsStore(SOUND_EFFECTS_FILE, [item, ...soundEffects]);
        addLog({
          type: 'sfx',
          label: 'Sound FX',
          user: 'Upload',
          text: `Đã upload file ${item.name} (${formatBytes(item.sizeBytes)})`,
          status: 'info',
        });
        broadcastSfxList();
        broadcastStatus();
        sendJson(res, 201, {
          ok: true,
          item: toPublicSoundEffect(item),
          items: soundEffects.map(toPublicSoundEffect),
          storage,
        });
      } catch (err) {
        sendJson(res, 400, {
          error: err?.message || 'Không thể upload file âm thanh.',
          storage: getStorageSnapshot(),
        });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/sfx') {
      const body = await readJsonBody(req);
      if (soundEffects.length >= MAX_SFX_ITEMS) {
        sendJson(res, 400, { error: `Đã đạt giới hạn tối đa ${MAX_SFX_ITEMS} sound effects.` });
        return;
      }
      try {
        const { item, buffer, contentType } = await resolveMyInstantsSound({
          url: body?.url,
          name: body?.name,
          volume: body?.volume,
        });
        sfxAudioCache.set(item.id, { buffer, contentType });
        soundEffects = saveSoundEffectsStore(SOUND_EFFECTS_FILE, [item, ...soundEffects]);
        addLog({
          type: 'sfx',
          label: 'Sound FX',
          user: 'Setup',
          text: `Đã thêm sound effect: ${item.name}`,
          status: 'info',
        });
        broadcastSfxList();
        broadcastStatus();
        sendJson(res, 201, {
          ok: true,
          item: toPublicSoundEffect(item),
          items: soundEffects.map(toPublicSoundEffect),
          storage: getStorageSnapshot(),
        });
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'Không thể lấy sound effect từ MyInstants.' });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/sfx/stop') {
      const delivered = broadcastSse('sfx_stop', { stoppedAt: new Date().toISOString() }, 'player');
      sendJson(res, 200, { ok: true, delivered, playerClients: countConnectedPlayers() });
      return;
    }

    const sfxAudioMatch = pathname.match(/^\/api\/sfx\/([^/]+)\/audio$/);
    if (method === 'GET' && sfxAudioMatch) {
      const id = decodeURIComponent(sfxAudioMatch[1]);
      const item = soundEffects.find((entry) => entry.id === id);
      if (!item) {
        sendJson(res, 404, { error: 'Không tìm thấy sound effect.' });
        return;
      }
      if (item.sourceType === 'upload' && item.localFile) {
        const target = path.resolve(SFX_UPLOADS_DIR, item.localFile);
        if (!target.startsWith(SFX_UPLOADS_DIR + path.sep) || !fs.existsSync(target)) {
          sendJson(res, 404, { error: 'File âm thanh đã bị xóa khỏi máy chủ.' });
          return;
        }
        const stat = fs.statSync(target);
        res.writeHead(200, {
          'Content-Type': item.contentType || 'audio/mpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(target).pipe(res);
        return;
      }
      try {
        let cached = sfxAudioCache.get(item.id);
        if (!cached) {
          cached = await fetchMyInstantsAudio({ mp3Url: item.mp3Url });
          sfxAudioCache.set(item.id, { buffer: cached.buffer, contentType: cached.contentType });
        }
        res.writeHead(200, {
          'Content-Type': cached.contentType || item.contentType || 'audio/mpeg',
          'Content-Length': cached.buffer.length,
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(cached.buffer);
      } catch (err) {
        sendJson(res, 502, { error: err?.message || 'Không tải được âm thanh từ MyInstants.' });
      }
      return;
    }

    const sfxPlayMatch = pathname.match(/^\/api\/sfx\/([^/]+)\/play$/);
    if (method === 'POST' && sfxPlayMatch) {
      const id = decodeURIComponent(sfxPlayMatch[1]);
      const item = soundEffects.find((entry) => entry.id === id);
      if (!item) {
        sendJson(res, 404, { error: 'Không tìm thấy sound effect.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const effectiveVolume = body?.volume !== undefined
        ? clampSfxVolume(body.volume, item.volume)
        : item.volume;
      const delivered = broadcastSse(
        'sfx',
        {
          id: item.id,
          triggerId: `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: item.name,
          audioUrl: `/api/sfx/${encodeURIComponent(item.id)}/audio`,
          volume: effectiveVolume,
          triggeredAt: new Date().toISOString(),
        },
        'player'
      );
      addLog({
        type: 'sfx',
        label: 'Sound FX',
        user: 'Điều khiển',
        text: `Phát SFX: ${item.name}`,
        status: 'info',
      });
      sendJson(res, 200, {
        ok: true,
        delivered,
        playerClients: countConnectedPlayers(),
        item: toPublicSoundEffect(item),
      });
      return;
    }

    const sfxItemMatch = pathname.match(/^\/api\/sfx\/([^/]+)$/);
    if (sfxItemMatch) {
      const id = decodeURIComponent(sfxItemMatch[1]);
      const idx = soundEffects.findIndex((entry) => entry.id === id);
      if (idx === -1) {
        sendJson(res, 404, { error: 'Không tìm thấy sound effect.' });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const current = soundEffects[idx];
        const nextName = typeof body?.name === 'string' && body.name.trim()
          ? body.name.replace(/\s+/g, ' ').trim().slice(0, 80)
          : current.name;
        const nextVolume = body?.volume !== undefined
          ? clampSfxVolume(body.volume, current.volume)
          : current.volume;
        const nextList = [...soundEffects];
        nextList[idx] = { ...current, name: nextName, volume: nextVolume };
        soundEffects = saveSoundEffectsStore(SOUND_EFFECTS_FILE, nextList);
        broadcastSfxList();
        broadcastStatus();
        sendJson(res, 200, {
          ok: true,
          item: toPublicSoundEffect(soundEffects[idx]),
          items: soundEffects.map(toPublicSoundEffect),
          storage: getStorageSnapshot(),
        });
        return;
      }
      if (method === 'DELETE') {
        const [removed] = soundEffects.splice(idx, 1);
        sfxAudioCache.delete(removed.id);
        deleteUploadedSfxFile(SFX_UPLOADS_DIR, removed);
        soundEffects = saveSoundEffectsStore(SOUND_EFFECTS_FILE, soundEffects);
        addLog({
          type: 'sfx',
          label: 'Sound FX',
          user: 'Setup',
          text: `Đã xóa sound effect: ${removed.name}`,
          status: 'info',
        });
        broadcastSfxList();
        broadcastStatus();
        sendJson(res, 200, {
          ok: true,
          items: soundEffects.map(toPublicSoundEffect),
          storage: getStorageSnapshot(),
        });
        return;
      }
    }

    if (method === 'GET') {
      serveStaticFile(res, pathname);
      return;
    }

    sendJson(res, 404, { error: 'Không tìm thấy đường dẫn.' });
  } catch (err) {
    console.error('[http-error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Lỗi máy chủ nội bộ.' });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`TikTok LIVE Voice Studio đang chạy tại http://${HOST}:${PORT}`);
  const initialUsername = String(process.env.TIKTOK_USERNAME || '').trim();
  if (initialUsername) {
    connectTikTok(initialUsername).catch((err) => {
      console.error(`[startup-connect] Không thể kết nối @${initialUsername}:`, err?.message);
    });
  }
});
