import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { maskSecret } from './lib/auth.js';
import {
  SilenceWatchdog,
  canTriggerTeleprompterAi,
  isOverlayMessageValid,
  pushRecentChat,
  shouldArmTeleprompterWatchdog,
} from './lib/teleprompter.js';
import {
  DEFAULT_GAME_TOPIC,
  DEFAULT_OPENROUTER_MODEL,
  generateFpsTeleprompterLine,
} from './lib/llmPrompt.js';
import { synthesizeGoogleTts } from './lib/googleTts.js';
import { synthesizeSoundOfText } from './lib/soundOfTextTts.js';
import { DEFAULT_PIPER_VOICE, PIPER_VOICES, synthesizePiperLocal } from './lib/piperTts.js';
import { DEFAULT_EDGE_VOICE, synthesizeEdgeNeural } from './lib/msedgeTts.js';
import { synthesizeTextRead } from './lib/textreadTts.js';
import { synthesizeOpenAiCompatible } from './lib/openaiTts.js';
import { describeTtsFallbackChain, normalizeTtsProvider, synthesizeWithFallback } from './lib/ttsRouter.js';
import { PRIORITY_LABELS, PrioritySpeechQueue, sanitizeForSpeech } from './lib/priorityQueue.js';
import { DEFAULT_BANNED_WORDS, filterChatText } from './lib/textFilter.js';
import {
  MAX_SFX_ITEMS,
  clampSfxVolume,
  deleteUploadedSfxFile,
  fetchMyInstantsAudio,
  getServerStorageInfo,
  loadSoundEffectsStore,
  resolveMyInstantsSound,
  saveSoundEffectsStore,
  saveUploadedSfxFile,
  toPublicSoundEffect,
} from './lib/myinstants.js';
import {
  extractRoomUsers,
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './lib/tiktokPayload.js';
import {
  DEFAULT_MEMBER_MIN_STAY_SEC,
  MEMBER_COOLDOWN_MS,
  MEMBER_SWEEP_INTERVAL_MS,
  MemberStayTracker,
  normalizeMemberMinStaySec,
} from './lib/memberGreeter.js';
import {
  DEFAULT_VND_PER_COIN,
  WHEEL_SPIN_DURATION_MS,
  ValorantWheelManager,
  normalizeAgentNames,
  normalizeAgentRoles,
} from './lib/valorantWheel.js';
import {
  MAX_SONG_QUEUE,
  SONG_FOCUS_TIMEOUT_MS,
  ZYPAGE_MIN_SONG_VND,
  SongQueueManager,
  isWheelProgressGift,
} from './lib/songQueue.js';
import { createSongQueueRouter } from './routes/songQueue.js';
import { createValorantWheelRouter } from './routes/valorantWheel.js';
import {
  DEFAULT_GIFTS,
  UnknownGiftTracker,
  isGiftTranslated,
  mergeGiftsWithDefaults,
  parseImportedGiftsJson,
  resolveGiftCoins,
  sanitizeGiftsMap,
  translateGiftName as translateGiftNameFromDict,
} from './lib/giftDictionary.js';
import { ReconnectController } from './lib/reconnect.js';
import { SessionLeaderboard } from './lib/leaderboard.js';
import { GiftSpeechBatcher } from './lib/giftBatcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const DATA_DIR = path.resolve(__dirname, 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const GIFTS_PATH = path.join(DATA_DIR, 'gifts_vi.json');
const SFX_STORE_PATH = path.join(DATA_DIR, 'sfx.json');
const SFX_UPLOADS_DIR = path.join(DATA_DIR, 'sfx_uploads');
const SFX_CACHE_DIR = path.join(DATA_DIR, 'sfx_cache');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const WATCHDOG_TIMEOUT_MS = Math.max(3000, Number(process.env.SILENCE_WATCHDOG_MS) || 20000);
const FOLLOW_COOLDOWN_MS = 5 * 60 * 1000;

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SFX_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(SFX_CACHE_DIR, { recursive: true });

const DEFAULT_CONFIG = {
  enabledEvents: {
    donate: true,
    gift: true,
    chat: true,
    follow: true,
    member: true,
    reminder: true,
  },
  chatFilterMode: 'skip',
  ttsProvider: 'google',
  ttsSpeaker: 'speaker2',
  piperVoice: DEFAULT_PIPER_VOICE,
  ttsEndpoint: String(process.env.TTS_ENDPOINT || '').trim(),
  ttsVoice: String(process.env.TTS_VOICE || DEFAULT_EDGE_VOICE).trim() || DEFAULT_EDGE_VOICE,
  ttsSpeed: 1,
  maxCommentLength: 240,
  readUsername: true,
  memberMinStaySec: DEFAULT_MEMBER_MIN_STAY_SEC,
  liveReminderIntervalMin: 10,
  liveReminderText: 'Nhắc mọi người thả tim và chia sẻ live nhé. Hãy ủng hộ bằng cách follow kênh!',
  bannedWords: [...DEFAULT_BANNED_WORDS],
  teleprompterEnabled: String(process.env.TELEPROMPTER_ENABLED || '').trim().toLowerCase() === 'true',
  teleprompterLlmProvider: ['openrouter', 'gemini', 'auto'].includes(String(process.env.LLM_PROVIDER || 'auto').trim().toLowerCase())
    ? String(process.env.LLM_PROVIDER || 'auto').trim().toLowerCase()
    : 'auto',
  teleprompterOpenRouterModel: String(process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL).trim() || DEFAULT_OPENROUTER_MODEL,
  valorantWheelEnabled: String(process.env.VALORANT_WHEEL_ENABLED || '').trim().toLowerCase() === 'true',
  valorantWheelVndPerCoin: DEFAULT_VND_PER_COIN,
  valorantWheelRoles: [],
  valorantWheelExcluded: [],
  minGiftCoinsForTts: 1,
  giftBatchWindowSec: 3,
};

function loadGiftsStore() {
  try {
    if (fs.existsSync(GIFTS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(GIFTS_PATH, 'utf8'));
      return sanitizeGiftsMap(parsed);
    }
  } catch {
    // fall back to defaults
  }
  const seeded = sanitizeGiftsMap(DEFAULT_GIFTS);
  try {
    fs.writeFileSync(GIFTS_PATH, `${JSON.stringify(seeded, null, 2)}\n`, 'utf8');
  } catch {
    // ignore seed write error
  }
  return seeded;
}

function saveGiftsStore(nextGifts) {
  const clean = sanitizeGiftsMap(nextGifts);
  fs.writeFileSync(GIFTS_PATH, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  return clean;
}

function sanitizeConfig(raw, base = DEFAULT_CONFIG) {
  const ev = raw?.enabledEvents && typeof raw.enabledEvents === 'object' ? raw.enabledEvents : {};
  const piperIds = new Set(PIPER_VOICES.map((v) => v.id));
  const rawPiper = String(raw?.piperVoice ?? base.piperVoice).trim();
  const rawSpeed = Number(raw?.ttsSpeed ?? base.ttsSpeed);
  const rawMaxComment = Number(raw?.maxCommentLength ?? base.maxCommentLength);
  const rawInterval = Number(raw?.liveReminderIntervalMin ?? base.liveReminderIntervalMin);

  const rawBanned = Array.isArray(raw?.bannedWords)
    ? raw.bannedWords
    : typeof raw?.bannedWords === 'string'
      ? raw.bannedWords.split(',')
      : base.bannedWords;

  return {
    enabledEvents: {
      donate: ev.donate !== undefined ? Boolean(ev.donate) : Boolean(base.enabledEvents.donate),
      gift: ev.gift !== undefined ? Boolean(ev.gift) : Boolean(base.enabledEvents.gift),
      chat: ev.chat !== undefined ? Boolean(ev.chat) : Boolean(base.enabledEvents.chat),
      follow: ev.follow !== undefined ? Boolean(ev.follow) : Boolean(base.enabledEvents.follow),
      member: ev.member !== undefined ? Boolean(ev.member) : Boolean(base.enabledEvents.member),
      reminder: ev.reminder !== undefined ? Boolean(ev.reminder) : Boolean(base.enabledEvents.reminder),
    },
    chatFilterMode: raw?.chatFilterMode === 'mask' ? 'mask' : 'skip',
    ttsProvider: normalizeTtsProvider(raw?.ttsProvider ?? base.ttsProvider),
    ttsSpeaker: raw?.ttsSpeaker === 'speaker1' ? 'speaker1' : 'speaker2',
    piperVoice: piperIds.has(rawPiper) ? rawPiper : DEFAULT_PIPER_VOICE,
    ttsEndpoint: String(raw?.ttsEndpoint ?? base.ttsEndpoint ?? '').trim().slice(0, 300),
    ttsVoice: String(raw?.ttsVoice ?? base.ttsVoice ?? DEFAULT_EDGE_VOICE).trim().slice(0, 120) || DEFAULT_EDGE_VOICE,
    ttsSpeed: Number.isFinite(rawSpeed) ? Math.max(0.25, Math.min(2, Math.round(rawSpeed * 100) / 100)) : 1,
    maxCommentLength: Number.isFinite(rawMaxComment) ? Math.max(40, Math.min(500, Math.round(rawMaxComment))) : 240,
    readUsername: raw?.readUsername !== undefined ? Boolean(raw.readUsername) : Boolean(base.readUsername),
    memberMinStaySec: normalizeMemberMinStaySec(raw?.memberMinStaySec ?? base.memberMinStaySec ?? DEFAULT_MEMBER_MIN_STAY_SEC),
    liveReminderIntervalMin: Number.isFinite(rawInterval) ? Math.max(5, Math.min(120, Math.round(rawInterval))) : 10,
    liveReminderText: String(raw?.liveReminderText ?? base.liveReminderText).replace(/\s+/g, ' ').trim().slice(0, 220) || DEFAULT_CONFIG.liveReminderText,
    bannedWords: rawBanned.map((w) => String(w || '').trim()).filter(Boolean).slice(0, 200),
    teleprompterEnabled: raw?.teleprompterEnabled !== undefined
      ? Boolean(raw.teleprompterEnabled)
      : Boolean(base.teleprompterEnabled),
    teleprompterLlmProvider: ['auto', 'openrouter', 'gemini'].includes(
      String(raw?.teleprompterLlmProvider ?? base.teleprompterLlmProvider ?? 'auto').trim().toLowerCase()
    )
      ? String(raw?.teleprompterLlmProvider ?? base.teleprompterLlmProvider ?? 'auto').trim().toLowerCase()
      : 'auto',
    teleprompterOpenRouterModel: String(
      raw?.teleprompterOpenRouterModel ?? base.teleprompterOpenRouterModel ?? DEFAULT_OPENROUTER_MODEL
    ).trim().slice(0, 140) || DEFAULT_OPENROUTER_MODEL,
    valorantWheelEnabled: raw?.valorantWheelEnabled !== undefined
      ? Boolean(raw.valorantWheelEnabled)
      : Boolean(base.valorantWheelEnabled),
    valorantWheelVndPerCoin: (() => {
      const rate = Number(raw?.valorantWheelVndPerCoin ?? base.valorantWheelVndPerCoin ?? DEFAULT_VND_PER_COIN);
      return Number.isFinite(rate) && rate >= 1 && rate <= 100000 ? Math.round(rate) : DEFAULT_VND_PER_COIN;
    })(),
    valorantWheelRoles: raw?.valorantWheelRoles !== undefined
      ? normalizeAgentRoles(raw.valorantWheelRoles)
      : normalizeAgentRoles(base.valorantWheelRoles),
    valorantWheelExcluded: raw?.valorantWheelExcluded !== undefined
      ? normalizeAgentNames(raw.valorantWheelExcluded)
      : normalizeAgentNames(base.valorantWheelExcluded),
    minGiftCoinsForTts: (() => {
      const n = Number(raw?.minGiftCoinsForTts ?? base.minGiftCoinsForTts ?? 1);
      return Number.isFinite(n) && n >= 1 && n <= 10000 ? Math.round(n) : 1;
    })(),
    giftBatchWindowSec: (() => {
      const n = Number(raw?.giftBatchWindowSec ?? base.giftBatchWindowSec ?? 3);
      return Number.isFinite(n) && n >= 0 && n <= 15 ? Math.round(n) : 3;
    })(),
  };
}

function loadConfigStore() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return sanitizeConfig(parsed, DEFAULT_CONFIG);
    }
  } catch {
    // ignore malformed config
  }
  return sanitizeConfig(DEFAULT_CONFIG, DEFAULT_CONFIG);
}

function saveConfigStore(cfg) {
  const clean = sanitizeConfig(cfg, DEFAULT_CONFIG);
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  return clean;
}

let activeConfig = loadConfigStore();
let runtimeTtsApiKey = String(process.env.TTS_API_KEY || '').trim();
let giftsDict = loadGiftsStore();
let soundEffects = loadSoundEffectsStore(SFX_STORE_PATH);
const unknownGiftTracker = new UnknownGiftTracker({ maxItems: 50 });
const reconnectController = new ReconnectController({ maxRetries: 5 });
const sessionLeaderboard = new SessionLeaderboard({
  maxEntries: 100,
  vndPerCoin: activeConfig.valorantWheelVndPerCoin,
});
const queueFullCooldowns = new Map();
const giftSpeechBatcher = new GiftSpeechBatcher({
  windowMs: (activeConfig.giftBatchWindowSec || 0) * 1000,
  onFlush: ({ user, giftName, giftId, totalCount, diamondCount }) => {
    const countPhrase = totalCount > 1 ? `${totalCount} ${giftName}` : giftName;
    const spokenText = `Cảm ơn ${user} đã tặng ${countPhrase}!`;
    pushLog({ type: 'gift', user, text: spokenText });
    if (activeConfig.enabledEvents.gift) {
      enqueueLiveSpeech({ type: 'gift', user, text: spokenText });
    }
    enqueueOverlayAlert({
      type: 'gift',
      user,
      rawText: countPhrase,
      spokenText,
      meta: { giftId, giftName, repeatCount: totalCount, diamondCount },
    });
  },
});

const wheelManager = new ValorantWheelManager({
  enabled: activeConfig.valorantWheelEnabled,
  vndPerCoin: activeConfig.valorantWheelVndPerCoin,
  roles: activeConfig.valorantWheelRoles,
  excludedAgents: activeConfig.valorantWheelExcluded,
});
let wheelSpinTimer = null;

function getEffectiveTtsApiKey() {
  return runtimeTtsApiKey || String(process.env.TTS_API_KEY || '').trim();
}

function toPublicConfig() {
  const key = getEffectiveTtsApiKey();
  return {
    ...activeConfig,
    ttsApiKeyConfigured: Boolean(key),
    ttsApiKeyMasked: maskSecret(key),
    ttsFallbackChain: describeTtsFallbackChain(activeConfig.ttsProvider),
    openrouterConfigured: Boolean(String(process.env.OPENROUTER_API_KEY || '').trim()),
    geminiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
  };
}

const app = express();
app.set('trust proxy', true);

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: true,
    methods: ['GET', 'POST'],
  },
});

const state = {
  tiktokStatus: 'disconnected', // disconnected | connecting | connected | error
  tiktokUsername: '',
  roomId: '',
  viewerCount: 0,
  lastError: '',
};

const stats = {
  donate: 0,
  gift: 0,
  chat: 0,
  follow: 0,
  member: 0,
  spoken: 0,
  filtered: 0,
};

const eventLogs = [];
const MAX_LOGS = 120;

const sseClients = {
  player: new Set(),
  setup: new Set(),
};

let tiktokConnection = null;
let recentChats = [];
let currentAiPrompt = null;
let aiPromptInFlight = false;
let currentGameTopic = String(process.env.GAME_TOPIC || DEFAULT_GAME_TOPIC).trim() || DEFAULT_GAME_TOPIC;

const liveSpeechQueue = new PrioritySpeechQueue();
let isProcessingLiveQueue = false;
let currentlySpeaking = null;

const overlaySpeechQueue = new PrioritySpeechQueue();
let isProcessingOverlayQueue = false;

const pendingGiftCombos = new Map();
const followCooldowns = new Map();
const memberTracker = new MemberStayTracker({
  minStayMs: activeConfig.memberMinStaySec * 1000,
  cooldownMs: MEMBER_COOLDOWN_MS,
});
let memberSweepTimer = null;
let liveReminderTimer = null;
const songManager = new SongQueueManager({
  enabled: true,
  maxQueue: MAX_SONG_QUEUE,
  focusTimeoutMs: SONG_FOCUS_TIMEOUT_MS,
});
let songFocusSweepTimer = null;

function countAuthedTeleprompters() {
  return io.sockets.adapter.rooms.get('teleprompter_authed')?.size || 0;
}

function countOverlayClients() {
  return io.sockets.adapter.rooms.get('overlay_clients')?.size || 0;
}

function countValorantWheelClients() {
  return io.sockets.adapter.rooms.get('valorant_wheel_clients')?.size || 0;
}

function countValorantQueueClients() {
  return io.sockets.adapter.rooms.get('valorant_queue_clients')?.size || 0;
}

function emitSongQueueUpdate() {
  const snapshot = songManager.getState();
  io.emit('song:updateQueue', snapshot);
  broadcastStatus();
  if (songManager.activeSingers.size > 0) {
    ensureSongFocusSweepTimer();
  } else {
    stopSongFocusSweepTimer();
  }
}

function stopSongFocusSweepTimer() {
  if (songFocusSweepTimer) {
    clearInterval(songFocusSweepTimer);
    songFocusSweepTimer = null;
  }
}

function ensureSongFocusSweepTimer() {
  if (songFocusSweepTimer) return;
  songFocusSweepTimer = setInterval(() => {
    const expired = songManager.pruneExpiredFocus();
    if (expired.changed) {
      for (const slot of expired.expiredSlots) {
        pushLog({
          type: 'system',
          label: 'SONG FOCUS',
          user: slot.user,
          text: `Hết 90s chưa nhận tên bài của ${slot.user} — giữ slot "${slot.songName}".`,
        });
      }
      emitSongQueueUpdate();
    } else if (songManager.activeSingers.size === 0) {
      stopSongFocusSweepTimer();
    }
  }, 1000);
}

function speakSystemEvent(text, type = 'gift', user = 'Hệ thống') {
  const clean = sanitizeForSpeech(text, 220);
  if (!clean) return;
  if (activeConfig.enabledEvents.gift || activeConfig.enabledEvents.donate) {
    enqueueLiveSpeech({ type, user, text: clean });
  }
  enqueueOverlayAlert({
    type,
    user,
    rawText: clean,
    spokenText: clean,
    meta: { systemNotice: true },
  });
}

function syncWheelConfigToManager() {
  wheelManager.setEnabled(activeConfig.valorantWheelEnabled);
  wheelManager.updateSettings({
    vndPerCoin: activeConfig.valorantWheelVndPerCoin,
    roles: activeConfig.valorantWheelRoles,
    excludedAgents: activeConfig.valorantWheelExcluded,
  });
}

function getValorantWheelState(overrides = {}) {
  return {
    ...wheelManager.getState(overrides),
    wheelClients: countValorantWheelClients(),
  };
}

function emitValorantWheelState() {
  const snapshot = getValorantWheelState();
  io.to('valorant_wheel_clients').emit('valorant_wheel:state', snapshot);
  io.emit('wheel:updateQueue', {
    enabled: snapshot.enabled,
    progress: snapshot.progress,
    target: snapshot.target,
    wheelQueue: snapshot.wheelQueue,
    queue: snapshot.queue,
    queueLength: snapshot.queueLength,
    currentSpin: snapshot.currentSpin,
    lastResult: snapshot.lastResult,
  });
  broadcastStatus();
}

function handleValorantRoseProgress({ donor, giftName, count = 1, source = 'tiktok_gift', force = false }) {
  const res = wheelManager.addRoseProgress({ donor, giftName, count, source, force });
  if (!res.ok) return res;

  if (res.addedSpins > 0) {
    for (const job of res.jobs) {
      pushLog({
        type: 'system',
        label: 'VALO WHEEL',
        user: job.donor,
        text: `Đủ ${res.target} quà (${giftName})! Đã thêm lượt quay Agent ván sau.`,
      });
      io.to('valorant_wheel_clients').emit('valorant_wheel:queued', {
        job,
        queue: wheelManager.queue,
        queueLength: res.queueLength,
      });
    }
    const ttsMsg = res.addedSpins > 1
      ? `Đủ ${res.target} quà rồi! Đã thêm ${res.addedSpins} lượt quay Agent vào hàng chờ!`
      : `Đủ ${res.target} quà rồi! Đã thêm 1 lượt quay Agent vào hàng chờ!`;
    speakSystemEvent(ttsMsg, 'gift', donor || 'Khán giả');
  }
  emitValorantWheelState();
  return res;
}

function handleValorantWheelSkip() {
  const res = wheelManager.skipNext();
  if (!res.ok) return res;
  pushLog({
    type: 'system',
    label: 'VALO WHEEL',
    user: res.skipped?.donor || 'Hệ thống',
    text: `Đã bỏ qua lượt quay Agent của ${res.skipped?.donor || 'Viewer'}.`,
  });
  emitValorantWheelState();
  return res;
}

function handleValorantWheelTrigger(payload = {}) {
  const result = wheelManager.trigger(payload);
  if (!result.ok) {
    return result;
  }

  pushLog({
    type: 'system',
    label: 'VALO WHEEL',
    user: result.job.donor,
    text: `Đủ ${result.job.coins} xu (${result.job.giftName}) · Khóa hàng đợi ván sau: ${result.job.pickedAgent} (${result.job.pickedRole})`,
  });

  io.to('valorant_wheel_clients').emit('valorant_wheel:queued', {
    job: result.job,
    queue: wheelManager.queue,
    queueLength: result.queueLength,
  });
  emitValorantWheelState();
  return result;
}

function handleValorantWheelSpinNext(overrides = {}) {
  const result = wheelManager.spinNext(overrides);
  if (!result.ok) {
    return result;
  }

  if (wheelSpinTimer) {
    clearTimeout(wheelSpinTimer);
    wheelSpinTimer = null;
  }

  const spinJob = result.job;
  const spinPayload = {
    job: spinJob,
    queue: wheelManager.queue,
    queueLength: result.queueLength,
    durationMs: spinJob.spinDurationMs || WHEEL_SPIN_DURATION_MS,
  };
  io.to('valorant_wheel_clients').emit('valorant_wheel:spin', spinPayload);
  io.to('valorant_queue_clients').emit('valorant_wheel:spin', spinPayload);
  emitValorantWheelState();

  const waitMs = (Number(spinJob.spinDurationMs) || WHEEL_SPIN_DURATION_MS) + 350;
  wheelSpinTimer = setTimeout(() => {
    wheelSpinTimer = null;
    const completed = wheelManager.completeSpin(spinJob.id);
    if (!completed) return;

    pushLog({
      type: 'system',
      label: 'VALO LOCK',
      user: completed.donor,
      text: `Vòng quay chốt Agent ván sau: ${completed.pickedAgent} (${completed.pickedRole})`,
    });
    const resPayload = {
      job: completed,
      queueLength: wheelManager.queue.length,
    };
    io.to('valorant_wheel_clients').emit('valorant_wheel:result', resPayload);
    io.to('valorant_queue_clients').emit('valorant_wheel:result', resPayload);
    emitValorantWheelState();
  }, waitMs);

  return result;
}

function handleValorantWheelClear() {
  if (wheelSpinTimer) {
    clearTimeout(wheelSpinTimer);
    wheelSpinTimer = null;
  }
  const cleared = wheelManager.clearQueue();
  io.to('valorant_wheel_clients').emit('valorant_wheel:cleared', { cleared });
  io.to('valorant_queue_clients').emit('valorant_wheel:cleared', { cleared });
  emitValorantWheelState();
  return cleared;
}

function emitLeaderboardUpdate() {
  const summary = sessionLeaderboard.getSummary(3);
  io.emit('leaderboard:update', summary);
  broadcastSse('all', 'leaderboard', summary);
}

function getSseSnapshot() {
  return {
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    roomId: state.roomId,
    viewerCount: state.viewerCount,
    lastError: state.lastError,
    playerClients: sseClients.player.size,
    setupClients: sseClients.setup.size,
    queueSize: liveSpeechQueue.size(),
    currentlySpeaking,
    stats: { ...stats },
    ttsProvider: activeConfig.ttsProvider,
    ttsSpeaker: activeConfig.ttsSpeaker,
    piperVoice: activeConfig.piperVoice,
    ttsVoice: activeConfig.ttsVoice,
    ttsSpeed: activeConfig.ttsSpeed,
    ttsFallbackChain: describeTtsFallbackChain(activeConfig.ttsProvider),
    teleprompterEnabled: Boolean(activeConfig.teleprompterEnabled),
    teleprompterClients: countAuthedTeleprompters(),
    valorantWheel: getValorantWheelState(),
    songQueue: songManager.getState(),
    memberGreeting: memberTracker.getStats(),
    reconnect: reconnectController.getStatus(),
    leaderboard: sessionLeaderboard.getSummary(3),
    unknownGifts: unknownGiftTracker.list(),
    webhookConfigured: false,
    soundEffects: soundEffects.map(toPublicSoundEffect),
    sfxStorage: getServerStorageInfo(SFX_UPLOADS_DIR),
    logs: eventLogs.slice(0, 120),
  };
}

function sendSse(res, eventName, data) {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // ignore broken SSE pipe; cleanup happens on close
  }
}

function broadcastSse(target, eventName, data) {
  const targets = target === 'all'
    ? [...sseClients.player, ...sseClients.setup]
    : [...(sseClients[target] || [])];
  for (const res of targets) {
    sendSse(res, eventName, data);
  }
}

function broadcastStatus() {
  const socketPayload = {
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    roomId: state.roomId,
    viewerCount: state.viewerCount,
    lastError: state.lastError,
  };
  io.to('teleprompter_authed').emit('tiktok:status', socketPayload);
  io.to('overlay_clients').emit('overlay:state', socketPayload);

  const sseStatus = getSseSnapshot();
  delete sseStatus.logs;
  broadcastSse('all', 'status', sseStatus);
}

function pushLog({ type = 'system', label = '', user = '', text = '', status = 'ok' }) {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    label: label || PRIORITY_LABELS[type] || type,
    user: String(user || '').trim(),
    text: String(text || '').trim(),
    status,
    timestamp: new Date().toISOString(),
  };
  eventLogs.unshift(entry);
  if (eventLogs.length > MAX_LOGS) {
    eventLogs.length = MAX_LOGS;
  }
  broadcastSse('all', 'log', entry);
  return entry;
}

function broadcastWatchdogStatus() {
  io.to('teleprompter_authed').emit('watchdog:status', silenceWatchdog.getSnapshot());
}

async function synthesizeSpeechWithActiveConfig(text) {
  return synthesizeWithFallback({
    provider: activeConfig.ttsProvider,
    text,
    handlers: {
      google: (chunkText) => synthesizeGoogleTts(chunkText, { timeoutMs: 7000 }),
      soundoftext: (chunkText) => synthesizeSoundOfText(chunkText, { timeoutMs: 8000 }),
      piper: (chunkText) => synthesizePiperLocal({
        text: chunkText,
        voice: activeConfig.piperVoice,
        speed: activeConfig.ttsSpeed,
        timeoutMs: 15000,
      }),
      edge: (chunkText) => synthesizeEdgeNeural({
        text: chunkText,
        voice: activeConfig.ttsVoice,
        speed: activeConfig.ttsSpeed,
        timeoutMs: 12000,
      }),
      textread: (chunkText) => synthesizeTextRead(chunkText, {
        speaker: activeConfig.ttsSpeaker,
        timeoutMs: 12000,
      }),
      openai: (chunkText) => synthesizeOpenAiCompatible({
        endpoint: activeConfig.ttsEndpoint,
        apiKey: getEffectiveTtsApiKey(),
        voice: activeConfig.ttsVoice,
        speed: activeConfig.ttsSpeed,
        text: chunkText,
        timeoutMs: 8000,
      }),
    },
  });
}

async function processLiveSpeechQueue() {
  if (isProcessingLiveQueue || sseClients.player.size === 0) return;
  isProcessingLiveQueue = true;

  try {
    while (liveSpeechQueue.size() > 0) {
      if (sseClients.player.size === 0) break;
      const item = liveSpeechQueue.dequeue();
      if (!item) break;

      currentlySpeaking = { id: item.id, type: item.type, user: item.user, text: item.text };
      broadcastStatus();

      const synth = await synthesizeSpeechWithActiveConfig(item.text);
      if (synth.fallbackNotice) {
        pushLog({ type: 'system', label: 'TTS DỰ PHÒNG', text: synth.fallbackNotice, status: 'ok' });
      } else if (synth.ttsMode === 'browser-fallback' && synth.errorReason) {
        pushLog({ type: 'system', label: 'TTS LỖI', text: synth.errorReason, status: 'ok' });
      }

      if (sseClients.player.size === 0) {
        liveSpeechQueue.enqueue(item);
        break;
      }

      stats.spoken += 1;
      broadcastSse('player', 'audio', {
        id: item.id,
        type: item.type,
        priority: item.priority,
        label: PRIORITY_LABELS[item.type] || item.type,
        user: item.user,
        text: item.text,
        audioBase64: synth.audioBase64,
        audioParts: synth.audioParts,
        wavBase64: synth.wavBase64,
        audioMime: synth.audioMime,
        ttsMode: synth.ttsMode,
        ttsSpeed: activeConfig.ttsSpeed,
        createdAt: item.createdAt,
      });
    }
  } finally {
    currentlySpeaking = null;
    isProcessingLiveQueue = false;
    broadcastStatus();
  }
}

function enqueueLiveSpeech({ type, user = '', text }) {
  const cleanText = sanitizeForSpeech(text, Math.max(240, activeConfig.maxCommentLength + 60));
  if (!cleanText) return null;

  const result = liveSpeechQueue.enqueue({
    type,
    user,
    text: cleanText,
  });

  if (result.enqueued) {
    broadcastStatus();
    if (sseClients.player.size > 0) {
      void processLiveSpeechQueue();
    }
  }
  return result.item;
}

async function processOverlayQueue() {
  if (isProcessingOverlayQueue || countOverlayClients() === 0) return;
  isProcessingOverlayQueue = true;

  try {
    while (overlaySpeechQueue.size() > 0) {
      if (countOverlayClients() === 0) break;
      const item = overlaySpeechQueue.dequeue();
      if (!item) break;

      const synth = await synthesizeSpeechWithActiveConfig(item.text);

      io.to('overlay_clients').emit('overlay_alert', {
        id: item.id,
        type: item.type,
        priority: item.priority,
        label: PRIORITY_LABELS[item.type] || item.type,
        user: item.user,
        text: item.text,
        rawText: item.meta?.rawText || item.text,
        audioParts: synth.audioParts,
        audioMime: synth.audioMime,
        ttsMode: synth.ttsMode,
        ttsSpeed: activeConfig.ttsSpeed,
        meta: item.meta || {},
        createdAt: item.createdAt,
      });
    }
  } finally {
    isProcessingOverlayQueue = false;
  }
}

function enqueueOverlayAlert({ type, user, rawText = '', spokenText, meta = {} }) {
  if (countOverlayClients() === 0) return null;
  if (type === 'chat' && !isOverlayMessageValid(rawText || spokenText, 2)) {
    return null;
  }
  const cleanText = sanitizeForSpeech(spokenText, 240);
  if (!cleanText) return null;

  const result = overlaySpeechQueue.enqueue({
    type,
    user,
    text: cleanText,
    meta: { ...meta, rawText },
  });
  if (result.enqueued) {
    void processOverlayQueue();
  }
  return result.item;
}

function translateGiftName(giftId, giftName) {
  return translateGiftNameFromDict(giftsDict, giftId, giftName);
}

function formatVndForSpeech(amountRaw) {
  const num = Number(amountRaw);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1000000) {
    const millions = num / 1000000;
    const formatted = Number.isInteger(millions) ? String(millions) : millions.toFixed(1).replace(/\.0$/, '');
    return `${formatted} triệu đồng`;
  }
  if (num >= 1000 && num % 1000 === 0) {
    return `${num / 1000} nghìn đồng`;
  }
  return `${Math.round(num).toLocaleString('vi-VN')} đồng`;
}

function dispatchGiftAlert({ nickname, userId = '', uniqueId = '', giftId, giftName, repeatCount, diamondCount = 0 }) {
  const safeCount = Math.max(1, Number(repeatCount) || 1);
  const viGiftName = translateGiftName(giftId, giftName);
  const resolvedDiamondCount = resolveGiftCoins(giftId, giftName, diamondCount);
  const totalCoins = Math.max(0, Number(resolvedDiamondCount) || 0) * safeCount;

  // Record unknown/untranslated gifts for 1-tap addition on /setup
  if (!isGiftTranslated(giftsDict, giftId, giftName)) {
    const tracked = unknownGiftTracker.record({
      giftId,
      giftName,
      coins: resolvedDiamondCount,
      user: nickname,
    });
    if (tracked) {
      broadcastSse('setup', 'unknown_gifts', { items: unknownGiftTracker.list() });
    }
  }

  stats.gift += 1;
  sessionLeaderboard.record({
    userId: userId || uniqueId || nickname,
    user: nickname,
    coins: totalCoins,
    count: safeCount,
    type: 'gift',
  });
  emitLeaderboardUpdate();

  // Read TTS/overlay alert only if gift meets minGiftCoinsForTts (still counts toward wheel/song/leaderboard below)
  const minCoinsTts = Math.max(1, Number(activeConfig.minGiftCoinsForTts) || 1);
  const shouldAnnounceGift = resolvedDiamondCount === 0 || totalCoins >= minCoinsTts || resolvedDiamondCount >= minCoinsTts;
  if (shouldAnnounceGift) {
    giftSpeechBatcher.push({
      userId: userId || uniqueId || nickname,
      user: nickname,
      giftId: String(giftId || ''),
      giftName: viGiftName,
      repeatCount: safeCount,
      diamondCount: resolvedDiamondCount,
    });
  } else {
    pushLog({
      type: 'gift',
      user: nickname,
      text: `Đã ghi nhận ${safeCount} ${viGiftName} (ẩn đọc TTS vì < ${minCoinsTts} xu).`,
      status: 'filtered',
    });
  }

  // [LUỒNG A] Strict Match 3 singing gifts -> lock sender Focus for 90s
  const songReq = songManager.registerGiftRequest({
    userId,
    uniqueId,
    user: nickname,
    giftName: viGiftName || giftName,
    repeatCount: safeCount,
    diamondCount: resolvedDiamondCount,
  });
  // Retry matching raw English name if translated name didn't hit
  const songRes = songReq.matched
    ? songReq
    : songManager.registerGiftRequest({
        userId,
        uniqueId,
        user: nickname,
        giftName,
        repeatCount: safeCount,
        diamondCount: resolvedDiamondCount,
      });

  if (songRes.matched) {
    if (songRes.ok) {
      pushLog({
        type: 'system',
        label: 'SONG FOCUS',
        user: nickname,
        text: `Đã nhận ${songRes.slot.giftName} — khóa Focus 90s chờ ${nickname} comment tên bài hát.`,
      });
      speakSystemEvent(songRes.ttsText, 'gift', nickname);
      emitSongQueueUpdate();
    } else if (songRes.reason === 'queue_full') {
      const fullText = `Hàng chờ hát tạm đầy ${songRes.maxQueue}/${songRes.maxQueue}, ${nickname} vui lòng chờ lượt sau nhé!`;
      pushLog({
        type: 'system',
        label: 'SONG QUEUE',
        user: nickname,
        text: fullText,
      });
      io.emit('song:queueFull', {
        user: nickname,
        count: songManager.queue.length,
        maxQueue: songRes.maxQueue,
        message: fullText,
      });
      const cooldownKey = String(userId || uniqueId || nickname).toLowerCase();
      if (!isOnCooldown(queueFullCooldowns, cooldownKey, 20_000)) {
        speakSystemEvent(fullText, 'gift', nickname);
      }
    }
    return;
  }

  // [LUỒNG B] Strict Match Rose / TikTok -> accumulate progress += repeatCount toward 50
  const isWheelGift = isWheelProgressGift(giftName) || isWheelProgressGift(viGiftName);
  if (isWheelGift) {
    if (activeConfig.valorantWheelEnabled) {
      handleValorantRoseProgress({
        donor: nickname,
        giftName: viGiftName || giftName,
        count: safeCount,
        source: 'tiktok_gift',
      });
    }
    return;
  }

  // Fallback compatibility for other gifts >= 50 coins
  if (activeConfig.valorantWheelEnabled && totalCoins >= 50) {
    const countPhrase = safeCount > 1 ? `${safeCount} ${viGiftName}` : viGiftName;
    handleValorantWheelTrigger({
      donor: nickname,
      giftName: countPhrase,
      coins: totalCoins,
      isFinalStreak: true,
      source: 'tiktok_gift',
    });
  }
}

function dispatchDonateAlert({ donor, amount, message, coins = 0 }) {
  const cleanDonor = String(donor || 'Mạnh thường quân').trim() || 'Mạnh thường quân';
  const amountPhrase = formatVndForSpeech(amount);
  const cleanMsg = sanitizeForSpeech(message || '', 160);
  const parts = [`Cảm ơn ${cleanDonor} đã donate`];
  if (amountPhrase) parts[0] += ` ${amountPhrase}`;
  if (cleanMsg) parts.push(`với lời nhắn: ${cleanMsg}`);
  const spokenText = `${parts.join(' ')}.`;

  stats.donate += 1;
  sessionLeaderboard.record({
    user: cleanDonor,
    coins: Number(coins) || 0,
    vnd: Number(amount) || 0,
    type: 'donate',
  });
  emitLeaderboardUpdate();
  pushLog({ type: 'donate', user: cleanDonor, text: spokenText });

  if (activeConfig.enabledEvents.donate) {
    enqueueLiveSpeech({ type: 'donate', user: cleanDonor, text: spokenText });
  }

  enqueueOverlayAlert({
    type: 'donate',
    user: cleanDonor,
    rawText: cleanMsg || amountPhrase || spokenText,
    spokenText,
    meta: { amount: Number(amount) || 0, coins: Number(coins) || 0 },
  });

  if (activeConfig.valorantWheelEnabled && ((Number(coins) || 0) > 0 || (Number(amount) || 0) > 0)) {
    handleValorantWheelTrigger({
      donor: cleanDonor,
      giftName: cleanMsg ? `Donate: ${cleanMsg.slice(0, 40)}` : 'Donate',
      coins: Number(coins) || 0,
      amount: Number(amount) || 0,
      isFinalStreak: true,
      source: 'donate_webhook',
    });
  }
}

function isOnCooldown(map, key, ttlMs) {
  const now = Date.now();
  const prev = map.get(key);
  if (prev && now - prev < ttlMs) return true;
  if (map.size > 2000) {
    for (const [k, ts] of map.entries()) {
      if (now - ts >= ttlMs) map.delete(k);
    }
  }
  map.set(key, now);
  return false;
}

function stopMemberSweepTimer() {
  if (memberSweepTimer) {
    clearInterval(memberSweepTimer);
    memberSweepTimer = null;
  }
}

function flushMemberBatch() {
  if (!activeConfig.enabledEvents.member) {
    memberTracker.pruneExpired();
    if (memberTracker.pending.size === 0 && memberTracker.ready.length === 0) {
      stopMemberSweepTimer();
    }
    return;
  }
  const names = memberTracker.flushReady();
  if (names.length > 0) {
    const spokenText = `Chào mừng ${names.join(', ')} đã vào xem live!`;
    stats.member += names.length;
    pushLog({ type: 'member', user: names.join(', '), text: spokenText });
    enqueueLiveSpeech({ type: 'member', user: names[0], text: spokenText });
  }
  if (memberTracker.pending.size === 0 && memberTracker.ready.length === 0) {
    stopMemberSweepTimer();
  }
}

function ensureMemberSweepTimer() {
  if (memberSweepTimer) return;
  memberSweepTimer = setInterval(flushMemberBatch, MEMBER_SWEEP_INTERVAL_MS);
}

function scheduleLiveReminder() {
  if (liveReminderTimer) {
    clearInterval(liveReminderTimer);
    liveReminderTimer = null;
  }
  if (!activeConfig.enabledEvents.reminder) return;
  const intervalMs = Math.max(5, activeConfig.liveReminderIntervalMin) * 60 * 1000;
  liveReminderTimer = setInterval(() => {
    if (!activeConfig.enabledEvents.reminder) return;
    if (state.tiktokStatus !== 'connected' || sseClients.player.size === 0) return;
    const reminderText = activeConfig.liveReminderText;
    pushLog({ type: 'reminder', text: reminderText });
    enqueueLiveSpeech({ type: 'reminder', text: reminderText });
  }, intervalMs);
}
scheduleLiveReminder();

async function triggerAiPrompt({ trigger = 'watchdog', gameTopic = currentGameTopic } = {}) {
  const gate = canTriggerTeleprompterAi({ enabled: activeConfig.teleprompterEnabled });
  if (!gate.allowed) {
    silenceWatchdog.disarm();
    broadcastWatchdogStatus();
    if (trigger === 'manual') {
      io.to('teleprompter_authed').emit('ai_prompt_error', {
        error: gate.error,
        trigger,
      });
      return { ok: false, error: gate.error };
    }
    return null;
  }

  if (aiPromptInFlight) {
    return trigger === 'manual'
      ? { ok: false, error: 'AI đang tạo câu nói mới, vui lòng chờ giây lát.' }
      : null;
  }

  aiPromptInFlight = true;
  io.to('teleprompter_authed').emit('ai_prompt_loading', { loading: true, trigger });

  try {
    const result = await generateFpsTeleprompterLine({
      recentChats,
      gameTopic,
      trigger,
      llmProvider: activeConfig.teleprompterLlmProvider,
      openrouterModel: activeConfig.teleprompterOpenRouterModel,
    });
    currentAiPrompt = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text: result.text,
      trigger: result.trigger,
      provider: result.provider,
      model: result.model,
      topic: result.topic,
      wordCount: result.wordCount,
      createdAt: new Date().toISOString(),
    };
    io.to('teleprompter_authed').emit('ai_prompt', currentAiPrompt);
    return { ok: true, prompt: currentAiPrompt };
  } catch (err) {
    const errorMsg = err?.message || 'Không thể tạo gợi ý AI.';
    io.to('teleprompter_authed').emit('ai_prompt_error', {
      error: errorMsg,
      trigger,
    });
    return { ok: false, error: errorMsg };
  } finally {
    aiPromptInFlight = false;
    io.to('teleprompter_authed').emit('ai_prompt_loading', { loading: false, trigger });
    const shouldStayArmed = shouldArmTeleprompterWatchdog({
      enabled: activeConfig.teleprompterEnabled,
      paused: silenceWatchdog.paused,
      authedClients: countAuthedTeleprompters(),
      tiktokStatus: state.tiktokStatus,
    });
    silenceWatchdog.reset({ arm: shouldStayArmed });
    broadcastWatchdogStatus();
  }
}

const silenceWatchdog = new SilenceWatchdog({
  timeoutMs: WATCHDOG_TIMEOUT_MS,
  onSilence: () => {
    if (!activeConfig.teleprompterEnabled) {
      silenceWatchdog.disarm();
      return;
    }
    if (countAuthedTeleprompters() === 0 && state.tiktokStatus !== 'connected') {
      return;
    }
    void triggerAiPrompt({ trigger: 'watchdog', gameTopic: currentGameTopic });
  },
});

if (!activeConfig.teleprompterEnabled) {
  silenceWatchdog.setPaused(true);
}

function syncTeleprompterState(prevEnabled, { logChange = true } = {}) {
  const enabled = Boolean(activeConfig.teleprompterEnabled);
  if (!enabled) {
    silenceWatchdog.setPaused(true);
    silenceWatchdog.disarm();
  } else {
    if (prevEnabled === false) {
      silenceWatchdog.setPaused(false);
    }
    const shouldArm = shouldArmTeleprompterWatchdog({
      enabled: true,
      paused: silenceWatchdog.paused,
      authedClients: countAuthedTeleprompters(),
      tiktokStatus: state.tiktokStatus,
    });
    silenceWatchdog.reset({ arm: shouldArm });
  }

  if (logChange && prevEnabled !== enabled) {
    pushLog({
      type: 'system',
      label: 'TELEPROMPTER',
      text: enabled
        ? 'Đã bật Teleprompter AI nhắc thoại FPS.'
        : 'Đã tắt Teleprompter AI (dừng Watchdog để không tốn token).',
    });
  }

  io.to('teleprompter_authed').emit('teleprompter:enabled', {
    enabled,
    watchdog: silenceWatchdog.getSnapshot(),
  });
  broadcastWatchdogStatus();
}

function recordTeleprompterChat({ user, text }) {
  const prevLen = recentChats.length;
  recentChats = pushRecentChat(recentChats, { user, text }, 8);
  const latest = recentChats[recentChats.length - 1] || null;
  if (latest && (recentChats.length !== prevLen || latest.text === String(text || '').replace(/\s+/g, ' ').trim())) {
    const shouldArm = shouldArmTeleprompterWatchdog({
      enabled: activeConfig.teleprompterEnabled,
      paused: silenceWatchdog.paused,
      authedClients: countAuthedTeleprompters(),
      tiktokStatus: state.tiktokStatus,
    });
    silenceWatchdog.reset({ arm: shouldArm });
    io.to('teleprompter_authed').emit('tiktok_chat', {
      message: latest,
      recentChats,
    });
    broadcastWatchdogStatus();
  }
}

function clearPendingCombos() {
  for (const entry of pendingGiftCombos.values()) {
    clearTimeout(entry.timer);
  }
  pendingGiftCombos.clear();
}

async function disconnectTikTok({ intentional = true } = {}) {
  if (intentional) {
    reconnectController.stop();
  }
  clearPendingCombos();
  giftSpeechBatcher.flushAll();
  stopMemberSweepTimer();
  memberTracker.reset();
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
  if (countAuthedTeleprompters() === 0) {
    silenceWatchdog.disarm();
  }
  broadcastStatus();
}

function scheduleTikTokAutoReconnect(username) {
  const plan = reconnectController.schedule((attempt) => {
    pushLog({
      type: 'system',
      label: 'RECONNECT',
      text: `Đang tự động kết nối lại @${username} (lần ${attempt}/${reconnectController.maxRetries})...`,
    });
    connectTikTok(username, { isAutoReconnect: true }).catch((err) => {
      pushLog({
        type: 'system',
        label: 'RECONNECT',
        text: `Thử lại lần ${attempt} thất bại: ${err?.message || 'lỗi kết nối'}.`,
      });
      scheduleTikTokAutoReconnect(username);
    });
  });
  if (plan.scheduled) {
    pushLog({
      type: 'system',
      label: 'RECONNECT',
      text: `Mất kết nối @${username}, sẽ tự kết nối lại sau ${Math.round(plan.delayMs / 1000)}s (lần ${plan.attempt}/${reconnectController.maxRetries}).`,
    });
    broadcastStatus();
  }
}

async function connectTikTok(rawUsername, { isAutoReconnect = false } = {}) {
  const cleanUser = String(rawUsername || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/(www\.)?tiktok\.com\/@/i, '')
    .split(/[/?#]/)[0];

  if (!cleanUser) {
    throw new Error('Vui lòng nhập TikTok Username hợp lệ.');
  }

  await disconnectTikTok({ intentional: !isAutoReconnect });
  if (!isAutoReconnect) {
    reconnectController.resetForConnect();
  }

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
    reconnectController.onConnected();
    state.tiktokStatus = 'connected';
    state.roomId = String(connState?.roomId || '');
    state.lastError = '';
    pushLog({ type: 'system', text: `Đã kết nối kênh @${cleanUser}` });
    if (activeConfig.teleprompterEnabled && !silenceWatchdog.paused) {
      silenceWatchdog.reset({ arm: true });
      broadcastWatchdogStatus();
    }
    broadcastStatus();
  });

  conn.on(ControlEvent.DISCONNECTED, () => {
    if (tiktokConnection !== conn) return;
    state.tiktokStatus = 'disconnected';
    state.viewerCount = 0;
    if (countAuthedTeleprompters() === 0) {
      silenceWatchdog.disarm();
    }
    broadcastStatus();
    scheduleTikTokAutoReconnect(cleanUser);
  });

  conn.on(ControlEvent.ERROR, (err) => {
    if (tiktokConnection !== conn) return;
    state.lastError = err?.info || err?.message || 'Lỗi kết nối TikTok LIVE.';
    broadcastStatus();
  });

  conn.on(WebcastEvent.STREAM_END, () => {
    if (tiktokConnection !== conn) return;
    pushLog({ type: 'system', text: `Phiên LIVE @${cleanUser} đã kết thúc.` });
    void disconnectTikTok({ intentional: true });
  });

  conn.on(WebcastEvent.ROOM_USER, (data) => {
    if (tiktokConnection !== conn) return;
    state.viewerCount = extractViewerCount(data);
    if (activeConfig.enabledEvents.member && memberTracker.pending.size > 0) {
      const roomUsers = extractRoomUsers(data);
      for (const u of roomUsers) {
        const displayUser = u.nickname || u.uniqueId;
        const key = u.userId || u.uniqueId || displayUser;
        memberTracker.recordPresence({ key, name: displayUser, suppressGreeting: false });
      }
      if (memberTracker.ready.length > 0) {
        flushMemberBatch();
      }
    }
    broadcastStatus();
  });

  conn.on(WebcastEvent.CHAT, (data) => {
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const rawComment = extractTikTokComment(data);
    if (!rawComment) return;

    const displayUser = nickname || uniqueId;
    const memberKey = userId || uniqueId || displayUser;
    memberTracker.recordPresence({ key: memberKey, name: displayUser, suppressGreeting: true });
    recordTeleprompterChat({ user: displayUser, text: rawComment });

    // [LUỒNG A - Bước 3] Capture chat comment from focused sender within 90s
    const focusCapture = songManager.captureChatComment({
      userId,
      uniqueId,
      user: displayUser,
      comment: rawComment,
    });
    if (focusCapture.matched) {
      stats.chat += 1;
      pushLog({
        type: 'system',
        label: 'SONG LOCK',
        user: displayUser,
        text: focusCapture.ttsText,
      });
      speakSystemEvent(focusCapture.ttsText, 'gift', displayUser);
      emitSongQueueUpdate();
      broadcastStatus();
      return;
    }
    if (focusCapture.expiredChanged) {
      emitSongQueueUpdate();
    }

    const filtered = filterChatText(rawComment, activeConfig.bannedWords, activeConfig.chatFilterMode);
    if (!filtered.allowed) {
      stats.filtered += 1;
      pushLog({
        type: 'chat',
        user: displayUser,
        text: rawComment.slice(0, 120),
        status: 'filtered',
      });
      broadcastStatus();
      return;
    }

    const boundedText = filtered.filteredText.slice(0, activeConfig.maxCommentLength).trim();
    if (!boundedText) return;

    const spokenText = activeConfig.readUsername
      ? `${displayUser} nói: ${boundedText}`
      : boundedText;

    stats.chat += 1;
    pushLog({ type: 'chat', user: displayUser, text: boundedText });

    if (activeConfig.enabledEvents.chat) {
      enqueueLiveSpeech({ type: 'chat', user: displayUser, text: spokenText });
    }

    enqueueOverlayAlert({
      type: 'chat',
      user: displayUser,
      rawText: boundedText,
      spokenText,
    });
  });

  conn.on(WebcastEvent.GIFT, (data) => {
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const { giftId, giftName, giftType, repeatCount, repeatEnd, diamondCount } = extractTikTokGift(data);
    const displayUser = nickname || uniqueId;
    memberTracker.recordPresence({
      key: userId || uniqueId || displayUser,
      name: displayUser,
      suppressGreeting: true,
    });
    const comboKey = `${userId}:${giftId || giftName}`;

    if (giftType === 1 && !repeatEnd) {
      const existing = pendingGiftCombos.get(comboKey);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pendingGiftCombos.delete(comboKey);
        dispatchGiftAlert({ nickname: displayUser, userId, uniqueId, giftId, giftName, repeatCount, diamondCount });
      }, 12000);
      pendingGiftCombos.set(comboKey, { timer, repeatCount, diamondCount });
      return;
    }

    const existing = pendingGiftCombos.get(comboKey);
    if (existing) {
      clearTimeout(existing.timer);
      pendingGiftCombos.delete(comboKey);
    }

    dispatchGiftAlert({ nickname: displayUser, userId, uniqueId, giftId, giftName, repeatCount, diamondCount });
  });

  conn.on(WebcastEvent.FOLLOW, (data) => {
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const displayUser = nickname || uniqueId;
    const key = userId || uniqueId || displayUser;
    memberTracker.recordPresence({ key, name: displayUser, suppressGreeting: true });
    if (isOnCooldown(followCooldowns, key, FOLLOW_COOLDOWN_MS)) return;

    const spokenText = `Cảm ơn ${displayUser} đã follow kênh!`;
    stats.follow += 1;
    pushLog({ type: 'follow', user: displayUser, text: spokenText });
    if (activeConfig.enabledEvents.follow) {
      enqueueLiveSpeech({ type: 'follow', user: displayUser, text: spokenText });
    }
  });

  conn.on(WebcastEvent.LIKE, (data) => {
    if (!activeConfig.enabledEvents.member || memberTracker.pending.size === 0) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const displayUser = nickname || uniqueId;
    const key = userId || uniqueId || displayUser;
    const res = memberTracker.recordPresence({ key, name: displayUser, suppressGreeting: false });
    if (res.confirmed) {
      flushMemberBatch();
    }
  });

  conn.on(WebcastEvent.SHARE, (data) => {
    if (!activeConfig.enabledEvents.member || memberTracker.pending.size === 0) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const displayUser = nickname || uniqueId;
    const key = userId || uniqueId || displayUser;
    const res = memberTracker.recordPresence({ key, name: displayUser, suppressGreeting: false });
    if (res.confirmed) {
      flushMemberBatch();
    }
  });

  conn.on(WebcastEvent.MEMBER, (data) => {
    if (!activeConfig.enabledEvents.member) return;
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const displayUser = nickname || uniqueId;
    const key = userId || uniqueId || displayUser;
    const res = memberTracker.recordJoin({ key, name: displayUser });
    if (res.tracked) {
      ensureMemberSweepTimer();
    }
  });

  try {
    await conn.connect();
    return {
      tiktokStatus: state.tiktokStatus,
      tiktokUsername: state.tiktokUsername,
      roomId: state.roomId,
    };
  } catch (err) {
    if (tiktokConnection === conn) {
      tiktokConnection = null;
    }
    const msg = String(err?.message || err?.info || `Không thể kết nối @${cleanUser}.`);
    state.tiktokStatus = 'error';
    state.lastError = msg;
    broadcastStatus();
    throw new Error(msg);
  }
}

io.on('connection', (socket) => {
  const role = String(socket.handshake.auth?.role || socket.handshake.query?.role || 'teleprompter')
    .trim()
    .toLowerCase();

  if (role === 'overlay') {
    socket.join('overlay_clients');
    socket.join('valorant_queue_clients');
    socket.join('valorant_wheel_clients');
    socket.emit('overlay:state', {
      ok: true,
      tiktokStatus: state.tiktokStatus,
      tiktokUsername: state.tiktokUsername,
      viewerCount: state.viewerCount,
    });
    socket.emit('song:updateQueue', songManager.getState());
    const wheelOverrides = {
      pool: socket.handshake.query?.pool,
      roles: socket.handshake.query?.roles,
      exclude: socket.handshake.query?.exclude,
    };
    const wheelSnap = getValorantWheelState(wheelOverrides);
    socket.emit('wheel:updateQueue', {
      enabled: wheelSnap.enabled,
      progress: wheelSnap.progress,
      target: wheelSnap.target,
      wheelQueue: wheelSnap.wheelQueue,
      queue: wheelSnap.queue,
      queueLength: wheelSnap.queueLength,
      currentSpin: wheelSnap.currentSpin,
      lastResult: wheelSnap.lastResult,
    });
    socket.emit('valorant_wheel:init', wheelSnap);
    broadcastStatus();
    socket.on('disconnect', () => {
      setTimeout(() => broadcastStatus(), 250);
    });
    if (overlaySpeechQueue.size() > 0) {
      void processOverlayQueue();
    }
    return;
  }

  if (role === 'valorant-queue') {
    socket.join('valorant_queue_clients');
    const wheelSnap = getValorantWheelState();
    socket.emit('wheel:updateQueue', {
      enabled: wheelSnap.enabled,
      progress: wheelSnap.progress,
      target: wheelSnap.target,
      wheelQueue: wheelSnap.wheelQueue,
      queue: wheelSnap.queue,
      queueLength: wheelSnap.queueLength,
      currentSpin: wheelSnap.currentSpin,
      lastResult: wheelSnap.lastResult,
    });
    return;
  }

  if (role === 'valorant-wheel') {
    socket.join('valorant_wheel_clients');

    const wheelOverrides = {
      pool: socket.handshake.query?.pool,
      roles: socket.handshake.query?.roles,
      exclude: socket.handshake.query?.exclude,
    };
    socket.emit('valorant_wheel:init', getValorantWheelState(wheelOverrides));
    broadcastStatus();

    socket.on('disconnect', () => {
      setTimeout(() => broadcastStatus(), 250);
    });
    return;
  }

  socket.data.teleprompterAuthorized = true;
  socket.join('teleprompter_authed');
  socket.emit('teleprompter:auth', {
    authorized: true,
    reason: 'open',
  });

  if (activeConfig.teleprompterEnabled && !silenceWatchdog.paused && !silenceWatchdog.armed) {
    silenceWatchdog.reset({ arm: true });
  } else if (!activeConfig.teleprompterEnabled) {
    silenceWatchdog.disarm();
  }

  socket.emit('teleprompter:init', {
    teleprompterEnabled: Boolean(activeConfig.teleprompterEnabled),
    recentChats,
    currentPrompt: currentAiPrompt,
    gameTopic: currentGameTopic,
    aiModel: activeConfig.teleprompterOpenRouterModel,
    aiProvider: activeConfig.teleprompterLlmProvider,
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    viewerCount: state.viewerCount,
    watchdog: silenceWatchdog.getSnapshot(),
    songQueue: songManager.getState(),
    leaderboard: sessionLeaderboard.getSummary(3),
    wheelState: (() => {
      const snap = getValorantWheelState();
      return {
        enabled: snap.enabled,
        progress: snap.progress,
        target: snap.target,
        wheelQueue: snap.wheelQueue,
        queueLength: snap.queueLength,
        currentSpin: snap.currentSpin,
        lastResult: snap.lastResult,
      };
    })(),
  });
  broadcastWatchdogStatus();

  socket.on('manual_prompt', async (payload = {}, ack) => {
    if (typeof payload?.gameTopic === 'string' && payload.gameTopic.trim()) {
      currentGameTopic = payload.gameTopic.trim().slice(0, 60);
      io.to('teleprompter_authed').emit('teleprompter:topic', { gameTopic: currentGameTopic });
    }

    const result = await triggerAiPrompt({
      trigger: 'manual',
      gameTopic: currentGameTopic,
    });
    if (typeof ack === 'function') {
      ack(result || { ok: false, error: 'Không thể tạo gợi ý AI.' });
    }
  });

  socket.on('set_teleprompter_enabled', (payload = {}, ack) => {
    const prevEnabled = Boolean(activeConfig.teleprompterEnabled);
    const nextEnabled = typeof payload?.enabled === 'boolean' ? payload.enabled : !prevEnabled;
    activeConfig = saveConfigStore({
      ...activeConfig,
      teleprompterEnabled: nextEnabled,
    });
    syncTeleprompterState(prevEnabled, { logChange: true });
    broadcastStatus();
    if (typeof ack === 'function') {
      ack({ ok: true, enabled: activeConfig.teleprompterEnabled });
    }
  });

  socket.on('set_topic', (payload = {}) => {
    if (typeof payload?.gameTopic === 'string' && payload.gameTopic.trim()) {
      currentGameTopic = payload.gameTopic.trim().slice(0, 60);
      io.to('teleprompter_authed').emit('teleprompter:topic', { gameTopic: currentGameTopic });
    }
  });

  socket.on('toggle_watchdog', (payload = {}) => {
    if (!activeConfig.teleprompterEnabled) {
      silenceWatchdog.setPaused(true);
      broadcastWatchdogStatus();
      return;
    }
    const nextPaused = typeof payload?.paused === 'boolean' ? payload.paused : !silenceWatchdog.paused;
    silenceWatchdog.setPaused(nextPaused);
    if (!nextPaused) {
      silenceWatchdog.reset({ arm: true });
    }
    broadcastWatchdogStatus();
  });

  socket.on('song:next', (_payload, ack) => {
    const res = songManager.completeNext();
    if (res.ok) emitSongQueueUpdate();
    if (typeof ack === 'function') ack({ ...res, state: songManager.getState() });
  });

  socket.on('song:skip', (payload = {}, ack) => {
    const res = songManager.skipSlot(payload?.queueId || undefined);
    if (res.ok) emitSongQueueUpdate();
    if (typeof ack === 'function') ack({ ...res, state: songManager.getState() });
  });

  socket.on('song:edit', (payload = {}, ack) => {
    const res = songManager.editSlotSong({ queueId: payload?.queueId, songName: payload?.songName });
    if (res.ok) {
      emitSongQueueUpdate();
      speakSystemEvent(`Đã cập nhật bài hát của ${res.slot.user} thành: ${res.slot.songName}.`, 'gift', res.slot.user);
    }
    if (typeof ack === 'function') ack({ ...res, state: songManager.getState() });
  });

  socket.on('song:toggle', (payload = {}, ack) => {
    const nextEnabled = typeof payload?.enabled === 'boolean' ? payload.enabled : !songManager.enabled;
    songManager.setEnabled(nextEnabled);
    emitSongQueueUpdate();
    if (typeof ack === 'function') ack({ ok: true, enabled: songManager.enabled, state: songManager.getState() });
  });

  socket.on('valorant:trigger', (payload = {}, ack) => {
    const res = handleValorantWheelSpinNext(payload || {});
    if (typeof ack === 'function') ack({ ...res, state: getValorantWheelState() });
  });

  socket.on('valorant:skip', (_payload, ack) => {
    const res = handleValorantWheelSkip();
    if (typeof ack === 'function') ack({ ...res, state: getValorantWheelState() });
  });

  socket.on('disconnect', () => {
    setTimeout(() => {
      if (countAuthedTeleprompters() === 0 && state.tiktokStatus !== 'connected') {
        silenceWatchdog.disarm();
      }
    }, 500);
  });
});

function safeDecodeHeader(val) {
  const raw = String(val || '').trim();
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Raw audio upload route MUST run before express.json
app.post('/api/sfx/upload', express.raw({ type: '*/*', limit: '11mb' }), (req, res) => {
  try {
    if (soundEffects.length >= MAX_SFX_ITEMS) {
      res.status(400).json({
        error: `Đã đạt tối đa ${MAX_SFX_ITEMS} hiệu ứng. Hãy xóa bớt trước khi thêm mới.`,
        storage: getServerStorageInfo(SFX_UPLOADS_DIR),
      });
      return;
    }

    const bodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const originalFileName = safeDecodeHeader(req.get('X-File-Name'));
    const customName = safeDecodeHeader(req.get('X-Sfx-Name'));
    const volume = clampSfxVolume(req.get('X-Sfx-Volume'), 1);
    const mimeType = req.get('Content-Type') || '';

    const saved = saveUploadedSfxFile({
      uploadsDir: SFX_UPLOADS_DIR,
      buffer: bodyBuffer,
      originalFileName,
      name: customName,
      volume,
      mimeType,
    });

    soundEffects = saveSoundEffectsStore(SFX_STORE_PATH, [...soundEffects, saved.item]);
    const items = soundEffects.map(toPublicSoundEffect);
    broadcastSse('all', 'sfx_list', { items, storage: saved.storage });

    res.json({
      ok: true,
      item: toPublicSoundEffect(saved.item),
      items,
      storage: saved.storage,
    });
  } catch (err) {
    res.status(400).json({
      error: err?.message || 'Không thể upload Sound Effect.',
      storage: getServerStorageInfo(SFX_UPLOADS_DIR),
    });
  }
});

app.use('/api/overlay', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(express.json({ limit: '512kb' }));
app.use(express.static(PUBLIC_DIR, { index: false }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    viewerCount: state.viewerCount,
    playerClients: sseClients.player.size,
    setupClients: sseClients.setup.size,
    queueSize: liveSpeechQueue.size(),
    ttsProvider: activeConfig.ttsProvider,
    teleprompterEnabled: Boolean(activeConfig.teleprompterEnabled),
    teleprompterClients: countAuthedTeleprompters(),
    overlayClients: countOverlayClients(),
    valorantWheelEnabled: Boolean(activeConfig.valorantWheelEnabled),
    valorantWheelQueueLength: wheelManager.queue.length,
    valorantWheelProgress: wheelManager.progress,
    valorantWheelClients: countValorantWheelClients(),
    valorantQueueClients: countValorantQueueClients(),
    songQueue: songManager.getState(),
    memberGreeting: memberTracker.getStats(),
    watchdog: silenceWatchdog.getSnapshot(),
  });
});

app.get('/api/events', (req, res) => {
  const clientType = String(req.query.client || 'setup').toLowerCase() === 'player' ? 'player' : 'setup';

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  sseClients[clientType].add(res);
  sendSse(res, 'snapshot', getSseSnapshot());
  broadcastStatus();

  if (clientType === 'player' && liveSpeechQueue.size() > 0) {
    void processLiveSpeechQueue();
  }

  const pingTimer = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      // ignore
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(pingTimer);
    sseClients[clientType].delete(res);
    broadcastStatus();
  });
});

app.get('/api/config', (_req, res) => {
  res.json({ ok: true, config: toPublicConfig() });
});

app.use('/song', createSongQueueRouter({
  songManager,
  onQueueChanged: () => emitSongQueueUpdate(),
  onAnnounce: (text, type, user) => speakSystemEvent(text, type, user),
}));

app.use('/valorant', createValorantWheelRouter({
  getState: () => getValorantWheelState(),
  setEnabled: (enabled) => {
    activeConfig = saveConfigStore({ ...activeConfig, valorantWheelEnabled: Boolean(enabled) });
    syncWheelConfigToManager();
    emitValorantWheelState();
    return getValorantWheelState();
  },
  triggerSpin: (overrides) => handleValorantWheelSpinNext(overrides),
  skipNext: () => handleValorantWheelSkip(),
  addProgress: (payload) => handleValorantRoseProgress(payload),
}));

app.post('/api/config', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const prevEnabled = Boolean(activeConfig.teleprompterEnabled);
  activeConfig = saveConfigStore(sanitizeConfig(body, activeConfig));
  if (typeof body.ttsApiKey === 'string' && body.ttsApiKey.trim()) {
    runtimeTtsApiKey = body.ttsApiKey.trim();
  }
  syncWheelConfigToManager();
  sessionLeaderboard.setVndPerCoin(activeConfig.valorantWheelVndPerCoin);
  giftSpeechBatcher.setWindowMs((activeConfig.giftBatchWindowSec || 0) * 1000);
  memberTracker.setMinStaySec(activeConfig.memberMinStaySec);
  scheduleLiveReminder();
  syncTeleprompterState(prevEnabled, { logChange: true });
  io.to('teleprompter_authed').emit('teleprompter:model', {
    aiModel: activeConfig.teleprompterOpenRouterModel,
    aiProvider: activeConfig.teleprompterLlmProvider,
  });
  emitValorantWheelState();
  res.json({ ok: true, config: toPublicConfig() });
});

app.get('/api/config/export', (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="support-live-backup.json"');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(`${JSON.stringify({
    exportedAt: new Date().toISOString(),
    config: activeConfig,
    gifts: giftsDict,
  }, null, 2)}\n`);
});

app.post('/api/config/import', (req, res) => {
  try {
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const prevEnabled = Boolean(activeConfig.teleprompterEnabled);
    if (payload.config && typeof payload.config === 'object') {
      activeConfig = saveConfigStore(sanitizeConfig(payload.config, activeConfig));
      syncWheelConfigToManager();
      sessionLeaderboard.setVndPerCoin(activeConfig.valorantWheelVndPerCoin);
      giftSpeechBatcher.setWindowMs((activeConfig.giftBatchWindowSec || 0) * 1000);
      memberTracker.setMinStaySec(activeConfig.memberMinStaySec);
      scheduleLiveReminder();
      syncTeleprompterState(prevEnabled, { logChange: true });
      emitValorantWheelState();
    }
    if (payload.gifts && typeof payload.gifts === 'object') {
      const parsedGifts = parseImportedGiftsJson(payload.gifts);
      giftsDict = saveGiftsStore(mergeGiftsWithDefaults(parsedGifts, giftsDict));
      unknownGiftTracker.pruneTranslated(giftsDict);
      broadcastSse('setup', 'unknown_gifts', { items: unknownGiftTracker.list() });
    }
    res.json({
      ok: true,
      config: toPublicConfig(),
      gifts: giftsDict,
      counts: {
        byId: Object.keys(giftsDict.byId).length,
        byName: Object.keys(giftsDict.byName).length,
      },
    });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Không thể nhập file sao lưu.' });
  }
});

app.get('/api/leaderboard', (_req, res) => {
  res.json({ ok: true, ...sessionLeaderboard.getSummary(10) });
});

app.post('/api/leaderboard/reset', (_req, res) => {
  sessionLeaderboard.reset();
  emitLeaderboardUpdate();
  res.json({ ok: true, ...sessionLeaderboard.getSummary(3) });
});

app.post('/api/teleprompter/toggle', (req, res) => {
  const prevEnabled = Boolean(activeConfig.teleprompterEnabled);
  const nextEnabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !prevEnabled;
  activeConfig = saveConfigStore({
    ...activeConfig,
    teleprompterEnabled: nextEnabled,
  });
  syncTeleprompterState(prevEnabled, { logChange: true });
  broadcastStatus();
  res.json({
    ok: true,
    teleprompterEnabled: activeConfig.teleprompterEnabled,
    watchdog: silenceWatchdog.getSnapshot(),
    config: toPublicConfig(),
  });
});

app.get('/api/overlay/valorant-wheel/state', (req, res) => {
  const overrides = {
    pool: req.query?.pool,
    roles: req.query?.roles,
    exclude: req.query?.exclude,
  };
  res.json({
    ok: true,
    ...getValorantWheelState(overrides),
  });
});

app.post('/api/overlay/valorant-wheel/toggle', (req, res) => {
  const prevEnabled = Boolean(activeConfig.valorantWheelEnabled);
  const nextEnabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !prevEnabled;
  activeConfig = saveConfigStore({
    ...activeConfig,
    valorantWheelEnabled: nextEnabled,
  });
  syncWheelConfigToManager();
  if (prevEnabled !== nextEnabled) {
    pushLog({
      type: 'system',
      label: 'VALO WHEEL',
      text: nextEnabled
        ? 'Đã bật Vòng quay Pick Agent VALORANT (>= 50 xu).'
        : 'Đã tắt Vòng quay Pick Agent VALORANT.',
    });
  }
  emitValorantWheelState();
  res.json({
    ok: true,
    enabled: activeConfig.valorantWheelEnabled,
    queueLength: wheelManager.queue.length,
    state: getValorantWheelState(),
  });
});

app.post('/api/overlay/valorant-wheel/trigger', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = handleValorantWheelTrigger({
    donor: body.donor ?? body.nickname ?? body.user ?? 'Viewer',
    giftName: body.giftName ?? body.message ?? 'Gift',
    coins: body.coins ?? body.totalCoins ?? body.diamonds ?? 0,
    amount: body.amount ?? body.value ?? 0,
    amountVnd: body.amountVnd,
    vndPerCoin: body.vndPerCoin,
    isFinalStreak: body.isFinalStreak !== undefined ? Boolean(body.isFinalStreak) : true,
    force: Boolean(body.force),
    source: body.source || 'external_api',
    pool: body.pool,
    roles: body.roles,
    exclude: body.exclude,
  });
  res.json({
    ...result,
    state: getValorantWheelState(),
  });
});

app.post('/api/overlay/valorant-wheel/spin-next', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = handleValorantWheelSpinNext({
    pool: body.pool,
    roles: body.roles,
    exclude: body.exclude,
  });
  res.json({
    ...result,
    state: getValorantWheelState(),
  });
});

app.post('/api/overlay/valorant-wheel/clear', (_req, res) => {
  const cleared = handleValorantWheelClear();
  res.json({
    ok: true,
    cleared,
    state: getValorantWheelState(),
  });
});

app.post('/api/setup/valorant-wheel/toggle', (req, res) => {
  const prevEnabled = Boolean(activeConfig.valorantWheelEnabled);
  const nextEnabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !prevEnabled;
  activeConfig = saveConfigStore({
    ...activeConfig,
    valorantWheelEnabled: nextEnabled,
  });
  syncWheelConfigToManager();
  if (prevEnabled !== nextEnabled) {
    pushLog({
      type: 'system',
      label: 'VALO WHEEL',
      text: nextEnabled
        ? 'Đã bật Vòng quay Pick Agent VALORANT (>= 50 xu).'
        : 'Đã tắt Vòng quay Pick Agent VALORANT.',
    });
  }
  emitValorantWheelState();
  res.json({
    ok: true,
    enabled: activeConfig.valorantWheelEnabled,
    state: getValorantWheelState(),
  });
});

app.post('/api/setup/valorant-wheel/config', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  activeConfig = saveConfigStore(sanitizeConfig({
    valorantWheelVndPerCoin: body.vndPerCoin ?? body.valorantWheelVndPerCoin,
    valorantWheelRoles: body.roles ?? body.valorantWheelRoles,
    valorantWheelExcluded: body.excludedAgents ?? body.valorantWheelExcluded,
  }, activeConfig));
  syncWheelConfigToManager();
  emitValorantWheelState();
  res.json({
    ok: true,
    state: getValorantWheelState(),
    config: toPublicConfig(),
  });
});

app.post('/api/setup/valorant-wheel/test', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = handleValorantWheelTrigger({
    donor: body.donor || 'Test Viewer',
    giftName: body.giftName || 'Test Wheel',
    coins: body.coins !== undefined ? Number(body.coins) : 0,
    amount: body.amount !== undefined ? Number(body.amount) : 0,
    isFinalStreak: true,
    force: Boolean(body.force),
    source: 'setup_test',
  });
  let spinResult = null;
  if (result.ok && body.spinNow) {
    spinResult = handleValorantWheelSpinNext({});
  }
  res.json({
    ...result,
    spinStarted: Boolean(spinResult?.ok),
    spinJob: spinResult?.job || null,
    state: getValorantWheelState(),
  });
});

app.post('/api/setup/valorant-wheel/spin-next', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = handleValorantWheelSpinNext({
    pool: body.pool,
    roles: body.roles,
    exclude: body.exclude,
  });
  res.json({
    ...result,
    state: getValorantWheelState(),
  });
});

app.post('/api/setup/valorant-wheel/clear', (_req, res) => {
  const cleared = handleValorantWheelClear();
  res.json({
    ok: true,
    cleared,
    state: getValorantWheelState(),
  });
});

app.get('/api/gifts', (_req, res) => {
  res.json({
    ok: true,
    gifts: giftsDict,
    unknownGifts: unknownGiftTracker.list(),
    counts: {
      byId: Object.keys(giftsDict.byId).length,
      byName: Object.keys(giftsDict.byName).length,
    },
  });
});

app.get('/api/gifts/export', (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="gifts_vi.json"');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(`${JSON.stringify(giftsDict, null, 2)}\n`);
});

app.get('/api/gifts/unknown', (_req, res) => {
  res.json({ ok: true, items: unknownGiftTracker.list() });
});

app.delete('/api/gifts/unknown', (_req, res) => {
  unknownGiftTracker.clear();
  broadcastSse('setup', 'unknown_gifts', { items: [] });
  res.json({ ok: true, items: [] });
});

app.post('/api/gifts/import', (req, res) => {
  try {
    const raw = req.body?.data ?? req.body?.gifts ?? req.body;
    const overwrite = Boolean(req.body?.overwrite);
    const parsed = parseImportedGiftsJson(raw);
    const next = overwrite ? parsed : {
      byId: { ...giftsDict.byId, ...parsed.byId },
      byName: { ...giftsDict.byName, ...parsed.byName },
    };
    giftsDict = saveGiftsStore(next);
    unknownGiftTracker.pruneTranslated(giftsDict);
    broadcastSse('setup', 'unknown_gifts', { items: unknownGiftTracker.list() });
    res.json({
      ok: true,
      gifts: giftsDict,
      unknownGifts: unknownGiftTracker.list(),
      importedCounts: {
        byId: Object.keys(parsed.byId).length,
        byName: Object.keys(parsed.byName).length,
      },
      counts: {
        byId: Object.keys(giftsDict.byId).length,
        byName: Object.keys(giftsDict.byName).length,
      },
    });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Không thể import từ điển JSON.' });
  }
});

app.post('/api/gifts', (req, res) => {
  const next = req.body?.gifts;
  if (!next || typeof next !== 'object') {
    res.status(400).json({ error: 'Thiếu dữ liệu gifts.' });
    return;
  }
  giftsDict = saveGiftsStore(next);
  unknownGiftTracker.pruneTranslated(giftsDict);
  broadcastSse('setup', 'unknown_gifts', { items: unknownGiftTracker.list() });
  res.json({
    ok: true,
    gifts: giftsDict,
    unknownGifts: unknownGiftTracker.list(),
    counts: {
      byId: Object.keys(giftsDict.byId).length,
      byName: Object.keys(giftsDict.byName).length,
    },
  });
});

app.post('/api/gifts/merge-defaults', (req, res) => {
  const overwrite = Boolean(req.body?.overwrite);
  const merged = overwrite
    ? DEFAULT_GIFTS
    : mergeGiftsWithDefaults(giftsDict, DEFAULT_GIFTS);
  giftsDict = saveGiftsStore(merged);
  unknownGiftTracker.pruneTranslated(giftsDict);
  broadcastSse('setup', 'unknown_gifts', { items: unknownGiftTracker.list() });
  res.json({
    ok: true,
    gifts: giftsDict,
    unknownGifts: unknownGiftTracker.list(),
    counts: {
      byId: Object.keys(giftsDict.byId).length,
      byName: Object.keys(giftsDict.byName).length,
    },
  });
});

app.post('/api/connect', async (req, res) => {
  try {
    const result = await connectTikTok(req.body?.username);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Không thể kết nối TikTok LIVE.' });
  }
});

app.post('/api/disconnect', async (_req, res) => {
  await disconnectTikTok();
  res.json({ ok: true, tiktokStatus: state.tiktokStatus });
});

app.post('/api/clear-queue', (_req, res) => {
  const cleared = liveSpeechQueue.clear();
  broadcastStatus();
  res.json({ ok: true, cleared });
});

app.post('/webhook/donate', (req, res) => {
  const donor = req.body?.donor ?? req.body?.name ?? req.body?.user ?? 'Mạnh thường quân';
  const amount = req.body?.amount ?? req.body?.value ?? 0;
  const coins = req.body?.coins ?? req.body?.diamonds ?? 0;
  const message = req.body?.message ?? req.body?.note ?? '';

  dispatchDonateAlert({ donor, amount, message, coins });
  res.json({ ok: true });
});

// Zypage Webhook: donate >= 15k VND adds directly to songQueue (no Focus step)
app.post('/webhook/zypage', (req, res) => {
  const donor = req.body?.donor ?? req.body?.name ?? req.body?.user ?? 'Mạnh thường quân';
  const amount = Number(req.body?.amount ?? req.body?.value ?? 0) || 0;
  const coins = Number(req.body?.coins ?? req.body?.diamonds ?? 0) || 0;
  const message = String(req.body?.message ?? req.body?.note ?? '').trim();

  dispatchDonateAlert({ donor, amount, message, coins });

  let songResult = null;
  if (amount >= ZYPAGE_MIN_SONG_VND) {
    songResult = songManager.registerDonateRequest({
      user: String(donor),
      amount,
      message,
    });
    if (songResult.ok) {
      pushLog({
        type: 'system',
        label: 'ZYPAGE SONG',
        user: String(donor),
        text: songResult.ttsText,
      });
      speakSystemEvent(songResult.ttsText, 'donate', String(donor));
      emitSongQueueUpdate();
    }
  }

  res.json({
    ok: true,
    songQueued: Boolean(songResult?.ok),
    songResult,
    songQueue: songManager.getState(),
  });
});

app.post('/api/test', async (req, res) => {
  const type = String(req.body?.type || 'chat').trim().toLowerCase();
  const isPreview = Boolean(req.body?.preview);
  const rawInput = String(req.body?.text || '').trim();

  if (isPreview) {
    let previewUser = '';
    let spokenText = '';
    let filteredOut = false;

    if (type === 'donate') {
      previewUser = 'Hoàng Nam';
      const msg = sanitizeForSpeech(rawInput || 'Chúc live đông khách!', 160);
      spokenText = `Cảm ơn ${previewUser} đã donate 50 nghìn đồng${msg ? ` với lời nhắn: ${msg}` : ''}.`;
    } else if (type === 'gift') {
      previewUser = 'Hải Đăng';
      const giftName = translateGiftName(String(req.body?.giftId || '').trim(), String(req.body?.giftName || 'Rose'));
      const repeatCount = Math.max(1, Number(req.body?.repeatCount) || 3);
      spokenText = `Cảm ơn ${previewUser} đã tặng ${repeatCount} ${giftName}!`;
    } else if (type === 'follow') {
      previewUser = 'Lan Anh';
      spokenText = `Cảm ơn ${previewUser} đã follow kênh!`;
    } else if (type === 'member') {
      previewUser = 'Minh, Hùng, Thảo';
      spokenText = 'Chào mừng Minh, Hùng, Thảo đã vào xem live!';
    } else if (type === 'reminder') {
      spokenText = sanitizeForSpeech(rawInput || activeConfig.liveReminderText, 220);
    } else {
      previewUser = String(req.body?.user || 'Minh Khôi').trim();
      const baseText = rawInput || 'Kênh nay nói chuyện cuốn quá mọi người ơi!';
      const filtered = filterChatText(baseText, activeConfig.bannedWords, activeConfig.chatFilterMode);
      if (!filtered.allowed) {
        filteredOut = true;
      } else {
        const clean = filtered.filteredText.slice(0, activeConfig.maxCommentLength).trim();
        spokenText = activeConfig.readUsername ? `${previewUser} nói: ${clean}` : clean;
      }
    }

    if (filteredOut || !spokenText) {
      stats.filtered += 1;
      pushLog({ type: 'chat', user: previewUser, text: rawInput, status: 'filtered' });
      broadcastStatus();
      res.json({ ok: true, filtered: true });
      return;
    }

    pushLog({ type, user: previewUser, text: spokenText });
    const synth = await synthesizeSpeechWithActiveConfig(spokenText);
    res.json({
      ok: true,
      filtered: false,
      type,
      user: previewUser,
      text: spokenText,
      audioBase64: synth.audioBase64,
      audioParts: synth.audioParts,
      wavBase64: synth.wavBase64,
      audioMime: synth.audioMime,
      ttsMode: synth.ttsMode,
      ttsSpeed: activeConfig.ttsSpeed,
      fallbackNotice: synth.fallbackNotice,
      errorReason: synth.errorReason,
    });
    return;
  }

  const user = String(req.body?.user || (type === 'gift' ? 'Hải Đăng' : 'Minh Khôi')).trim();
  if (type === 'gift') {
    const giftName = String(req.body?.giftName || 'Hoa hồng').trim();
    const repeatCount = Math.max(1, Number(req.body?.repeatCount) || 3);
    const diamondCount = Math.max(0, Number(req.body?.diamondCount ?? req.body?.coins ?? 0) || 0);
    dispatchGiftAlert({ nickname: user, giftId: 'test', giftName, repeatCount, diamondCount });
    res.json({ ok: true, type: 'gift', user, giftName, repeatCount, diamondCount });
    return;
  }

  if (type === 'donate') {
    const amount = Number(req.body?.amount) || 50000;
    const coins = Number(req.body?.coins) || 0;
    dispatchDonateAlert({
      donor: user,
      amount,
      coins,
      message: rawInput || 'Chúc stream bắn gắt!',
    });
    res.json({ ok: true, type: 'donate', user, amount, coins });
    return;
  }

  const rawText = rawInput || 'Round này mua Vandal bắn gắt lên anh ơi!';
  recordTeleprompterChat({ user, text: rawText });

  const filtered = filterChatText(rawText, activeConfig.bannedWords, activeConfig.chatFilterMode);
  let liveQueued = null;
  if (filtered.allowed) {
    const clean = filtered.filteredText.slice(0, activeConfig.maxCommentLength).trim();
    const spokenText = activeConfig.readUsername ? `${user} nói: ${clean}` : clean;
    stats.chat += 1;
    pushLog({ type: 'chat', user, text: clean });
    if (activeConfig.enabledEvents.chat) {
      liveQueued = enqueueLiveSpeech({ type: 'chat', user, text: spokenText });
    }
  } else {
    stats.filtered += 1;
    pushLog({ type: 'chat', user, text: rawText, status: 'filtered' });
  }

  const overlayQueued = enqueueOverlayAlert({
    type: 'chat',
    user,
    rawText,
    spokenText: `${user} nói: ${rawText}`,
    meta: { simulated: true },
  });
  res.json({
    ok: true,
    type: 'chat',
    user,
    text: rawText,
    overlayQueued: Boolean(overlayQueued),
    liveQueued: Boolean(liveQueued),
  });
});

// Sound Effects routes (MyInstants + MP3/WAV uploads)
app.get('/api/sfx/storage', (_req, res) => {
  res.json({
    ok: true,
    storage: getServerStorageInfo(SFX_UPLOADS_DIR),
  });
});

app.get('/api/sfx', (_req, res) => {
  res.json({
    ok: true,
    items: soundEffects.map(toPublicSoundEffect),
    storage: getServerStorageInfo(SFX_UPLOADS_DIR),
  });
});

app.post('/api/sfx', async (req, res) => {
  try {
    if (soundEffects.length >= MAX_SFX_ITEMS) {
      res.status(400).json({
        error: `Đã đạt tối đa ${MAX_SFX_ITEMS} hiệu ứng. Hãy xóa bớt trước khi thêm mới.`,
      });
      return;
    }

    const resolved = await resolveMyInstantsSound({
      url: req.body?.url,
      name: req.body?.name,
      volume: req.body?.volume,
    });

    try {
      const cachePath = path.join(SFX_CACHE_DIR, `${resolved.item.id}.audio`);
      fs.writeFileSync(cachePath, resolved.buffer);
    } catch {
      // ignore optional disk cache error
    }

    soundEffects = saveSoundEffectsStore(SFX_STORE_PATH, [...soundEffects, resolved.item]);
    const items = soundEffects.map(toPublicSoundEffect);
    const storage = getServerStorageInfo(SFX_UPLOADS_DIR);
    broadcastSse('all', 'sfx_list', { items, storage });

    res.json({
      ok: true,
      item: toPublicSoundEffect(resolved.item),
      items,
      storage,
    });
  } catch (err) {
    res.status(400).json({
      error: err?.message || 'Không thể thêm Sound Effect từ MyInstants.',
    });
  }
});

app.post('/api/sfx/stop', (_req, res) => {
  broadcastSse('player', 'sfx_stop', { stoppedAt: new Date().toISOString() });
  res.json({ ok: true, delivered: sseClients.player.size });
});

app.post('/api/sfx/:id/play', (req, res) => {
  const id = String(req.params.id || '').trim();
  const found = soundEffects.find((item) => item.id === id);
  if (!found) {
    res.status(404).json({ error: 'Không tìm thấy Sound Effect này.' });
    return;
  }

  const pub = toPublicSoundEffect(found);
  pushLog({ type: 'sfx', text: `Phát Sound Effect: ${found.name}` });
  broadcastSse('player', 'sfx', {
    id: pub.id,
    name: pub.name,
    audioUrl: pub.audioUrl,
    volume: clampSfxVolume(req.body?.volume ?? found.volume, found.volume),
  });

  res.json({
    ok: true,
    delivered: sseClients.player.size,
    item: pub,
  });
});

app.get('/api/sfx/:id/audio', async (req, res) => {
  const id = String(req.params.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const found = soundEffects.find((item) => item.id === id);
  if (!found) {
    res.status(404).json({ error: 'Không tìm thấy âm thanh.' });
    return;
  }

  if (found.sourceType === 'upload') {
    const baseDir = path.resolve(SFX_UPLOADS_DIR);
    const targetPath = path.resolve(SFX_UPLOADS_DIR, found.localFile);
    if (!targetPath.startsWith(baseDir + path.sep) || !fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'Tệp âm thanh không tồn tại trên máy chủ.' });
      return;
    }
    res.setHeader('Content-Type', found.contentType || 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(targetPath);
    return;
  }

  const cachePath = path.resolve(SFX_CACHE_DIR, `${found.id}.audio`);
  if (cachePath.startsWith(path.resolve(SFX_CACHE_DIR) + path.sep) && fs.existsSync(cachePath)) {
    res.setHeader('Content-Type', found.contentType || 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(cachePath);
    return;
  }

  try {
    const audio = await fetchMyInstantsAudio({ mp3Url: found.mp3Url });
    try {
      fs.writeFileSync(cachePath, audio.buffer);
    } catch {
      // ignore cache failure
    }
    res.setHeader('Content-Type', audio.contentType || 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(audio.buffer);
  } catch (err) {
    res.status(502).json({ error: err?.message || 'Không tải được âm thanh từ MyInstants.' });
  }
});

app.delete('/api/sfx/:id', (req, res) => {
  const id = String(req.params.id || '').trim();
  const idx = soundEffects.findIndex((item) => item.id === id);
  if (idx < 0) {
    res.status(404).json({ error: 'Không tìm thấy Sound Effect này.' });
    return;
  }

  const [removed] = soundEffects.splice(idx, 1);
  if (removed.sourceType === 'upload') {
    deleteUploadedSfxFile(SFX_UPLOADS_DIR, removed);
  } else {
    const cachePath = path.resolve(SFX_CACHE_DIR, `${removed.id}.audio`);
    if (cachePath.startsWith(path.resolve(SFX_CACHE_DIR) + path.sep) && fs.existsSync(cachePath)) {
      try { fs.unlinkSync(cachePath); } catch {}
    }
  }

  soundEffects = saveSoundEffectsStore(SFX_STORE_PATH, soundEffects);
  const items = soundEffects.map(toPublicSoundEffect);
  const storage = getServerStorageInfo(SFX_UPLOADS_DIR);
  broadcastSse('all', 'sfx_list', { items, storage });

  res.json({ ok: true, items, storage });
});

// UI Page Routes
app.get(['/', '/player', '/player.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'player.html'));
});

app.get(['/setup', '/setup.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'setup.html'));
});

app.get(['/teleprompter', '/teleprompter.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'teleprompter.html'));
});

app.get(['/overlay', '/overlay.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'overlay.html'));
});

app.get(['/valorant-wheel', '/valorant-wheel.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'valorant-wheel.html'));
});

app.get(['/valorant-queue', '/valorant-queue.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'valorant-queue.html'));
});

app.get(['/hub', '/control'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

server.listen(PORT, HOST, () => {
  console.log(`Server chạy tại http://${HOST}:${PORT}`);
  const initialUsername = String(process.env.TIKTOK_USERNAME || '').trim();
  if (initialUsername) {
    connectTikTok(initialUsername).catch((err) => {
      console.error(`[startup-connect] Không thể kết nối @${initialUsername}:`, err?.message);
    });
  }
});
