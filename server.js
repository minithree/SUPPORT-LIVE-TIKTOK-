import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import {
  SilenceWatchdog,
  isOverlayMessageValid,
  pushRecentChat,
  verifyTeleprompterKey,
} from './lib/teleprompter.js';
import { DEFAULT_GAME_TOPIC, generateFpsTeleprompterLine } from './lib/llmPrompt.js';
import { synthesizeGoogleTts } from './lib/googleTts.js';
import { PRIORITY_LABELS, PrioritySpeechQueue, sanitizeForSpeech } from './lib/priorityQueue.js';
import {
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './lib/tiktokPayload.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const WATCHDOG_TIMEOUT_MS = Math.max(3000, Number(process.env.SILENCE_WATCHDOG_MS) || 20000);

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR));

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: false },
});

const state = {
  tiktokStatus: 'disconnected', // disconnected | connecting | connected | error
  tiktokUsername: '',
  roomId: '',
  viewerCount: 0,
  lastError: '',
};

let tiktokConnection = null;
let recentChats = [];
let currentAiPrompt = null;
let aiPromptInFlight = false;
let currentGameTopic = String(process.env.GAME_TOPIC || DEFAULT_GAME_TOPIC).trim() || DEFAULT_GAME_TOPIC;

const overlaySpeechQueue = new PrioritySpeechQueue();
let isProcessingOverlayQueue = false;
const pendingGiftCombos = new Map();

function countAuthedTeleprompters() {
  return io.sockets.adapter.rooms.get('teleprompter_authed')?.size || 0;
}

function countOverlayClients() {
  return io.sockets.adapter.rooms.get('overlay_clients')?.size || 0;
}

function broadcastStatus() {
  const payload = {
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    roomId: state.roomId,
    viewerCount: state.viewerCount,
    lastError: state.lastError,
  };
  io.to('teleprompter_authed').emit('tiktok:status', payload);
  io.to('overlay_clients').emit('overlay:state', payload);
}

function broadcastWatchdogStatus() {
  io.to('teleprompter_authed').emit('watchdog:status', silenceWatchdog.getSnapshot());
}

async function triggerAiPrompt({ trigger = 'watchdog', gameTopic = currentGameTopic } = {}) {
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
    const shouldStayArmed =
      (countAuthedTeleprompters() > 0 || state.tiktokStatus === 'connected') && !silenceWatchdog.paused;
    silenceWatchdog.reset({ arm: shouldStayArmed });
    broadcastWatchdogStatus();
  }
}

const silenceWatchdog = new SilenceWatchdog({
  timeoutMs: WATCHDOG_TIMEOUT_MS,
  onSilence: () => {
    if (countAuthedTeleprompters() === 0 && state.tiktokStatus !== 'connected') {
      return;
    }
    void triggerAiPrompt({ trigger: 'watchdog', gameTopic: currentGameTopic });
  },
});

function recordTeleprompterChat({ user, text }) {
  const prevLen = recentChats.length;
  recentChats = pushRecentChat(recentChats, { user, text }, 8);
  const latest = recentChats[recentChats.length - 1] || null;
  if (latest && (recentChats.length !== prevLen || latest.text === String(text || '').replace(/\s+/g, ' ').trim())) {
    const shouldArm =
      (countAuthedTeleprompters() > 0 || state.tiktokStatus === 'connected') && !silenceWatchdog.paused;
    silenceWatchdog.reset({ arm: shouldArm });
    io.to('teleprompter_authed').emit('tiktok_chat', {
      message: latest,
      recentChats,
    });
    broadcastWatchdogStatus();
  }
}

async function processOverlayQueue() {
  if (isProcessingOverlayQueue || countOverlayClients() === 0) return;
  isProcessingOverlayQueue = true;

  try {
    while (overlaySpeechQueue.size() > 0) {
      if (countOverlayClients() === 0) break;
      const item = overlaySpeechQueue.dequeue();
      if (!item) break;

      let audioParts = null;
      let audioMime = 'audio/mpeg';
      let ttsMode = 'browser-fallback';
      try {
        const synth = await synthesizeGoogleTts(item.text, { timeoutMs: 5000 });
        audioParts = synth.audioParts;
        audioMime = synth.audioMime;
        ttsMode = 'google';
      } catch {
        audioParts = null;
      }

      io.to('overlay_clients').emit('overlay_alert', {
        id: item.id,
        type: item.type,
        priority: item.priority,
        label: PRIORITY_LABELS[item.type] || item.type,
        user: item.user,
        text: item.text,
        rawText: item.meta?.rawText || item.text,
        audioParts,
        audioMime,
        ttsMode,
        ttsSpeed: 1,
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

function clearPendingCombos() {
  for (const entry of pendingGiftCombos.values()) {
    clearTimeout(entry.timer);
  }
  pendingGiftCombos.clear();
}

function dispatchGiftAlert({ nickname, giftId, giftName, repeatCount }) {
  const countPhrase = repeatCount > 1 ? `${repeatCount} ${giftName}` : giftName;
  const spokenText = `Cảm ơn ${nickname} đã tặng ${countPhrase}!`;
  enqueueOverlayAlert({
    type: 'gift',
    user: nickname,
    rawText: countPhrase,
    spokenText,
    meta: { giftId, giftName, repeatCount },
  });
}

async function disconnectTikTok() {
  clearPendingCombos();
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

async function connectTikTok(rawUsername) {
  const cleanUser = String(rawUsername || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/(www\.)?tiktok\.com\/@/i, '')
    .split(/[/?#]/)[0];

  if (!cleanUser) {
    throw new Error('Vui lòng nhập TikTok Username hợp lệ.');
  }

  await disconnectTikTok();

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
    if (!silenceWatchdog.paused) {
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
  });

  conn.on(ControlEvent.ERROR, (err) => {
    if (tiktokConnection !== conn) return;
    state.lastError = err?.info || err?.message || 'Lỗi kết nối TikTok LIVE.';
    broadcastStatus();
  });

  conn.on(WebcastEvent.STREAM_END, () => {
    if (tiktokConnection !== conn) return;
    void disconnectTikTok();
  });

  conn.on(WebcastEvent.ROOM_USER, (data) => {
    if (tiktokConnection !== conn) return;
    state.viewerCount = extractViewerCount(data);
    broadcastStatus();
  });

  conn.on(WebcastEvent.CHAT, (data) => {
    const { nickname, uniqueId } = extractTikTokUser(data);
    const rawComment = extractTikTokComment(data);
    if (!rawComment) return;

    const displayUser = nickname || uniqueId;
    recordTeleprompterChat({ user: displayUser, text: rawComment });

    enqueueOverlayAlert({
      type: 'chat',
      user: displayUser,
      rawText: rawComment,
      spokenText: `${displayUser} nói: ${rawComment}`,
    });
  });

  conn.on(WebcastEvent.GIFT, (data) => {
    const { userId, nickname, uniqueId } = extractTikTokUser(data);
    const { giftId, giftName, giftType, repeatCount, repeatEnd } = extractTikTokGift(data);
    const displayUser = nickname || uniqueId;
    const comboKey = `${userId}:${giftId || giftName}`;

    if (giftType === 1 && !repeatEnd) {
      const existing = pendingGiftCombos.get(comboKey);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pendingGiftCombos.delete(comboKey);
        dispatchGiftAlert({ nickname: displayUser, giftId, giftName, repeatCount });
      }, 12000);
      pendingGiftCombos.set(comboKey, { timer, repeatCount });
      return;
    }

    const existing = pendingGiftCombos.get(comboKey);
    if (existing) {
      clearTimeout(existing.timer);
      pendingGiftCombos.delete(comboKey);
    }

    dispatchGiftAlert({ nickname: displayUser, giftId, giftName, repeatCount });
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
    socket.emit('overlay:state', {
      ok: true,
      tiktokStatus: state.tiktokStatus,
      tiktokUsername: state.tiktokUsername,
      viewerCount: state.viewerCount,
    });
    if (overlaySpeechQueue.size() > 0) {
      void processOverlayQueue();
    }
    return;
  }

  const providedKey = socket.handshake.auth?.key ?? socket.handshake.query?.key ?? '';
  const authResult = verifyTeleprompterKey(providedKey, process.env.TELEPROMPTER_KEY);

  if (!authResult.authorized) {
    socket.data.teleprompterAuthorized = false;
    socket.emit('teleprompter:auth', {
      authorized: false,
      reason: authResult.reason,
      message: authResult.message,
    });
    return;
  }

  socket.data.teleprompterAuthorized = true;
  socket.join('teleprompter_authed');
  socket.emit('teleprompter:auth', {
    authorized: true,
    reason: 'ok',
  });

  if (!silenceWatchdog.paused && !silenceWatchdog.armed) {
    silenceWatchdog.reset({ arm: true });
  }

  socket.emit('teleprompter:init', {
    recentChats,
    currentPrompt: currentAiPrompt,
    gameTopic: currentGameTopic,
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    viewerCount: state.viewerCount,
    watchdog: silenceWatchdog.getSnapshot(),
  });
  broadcastWatchdogStatus();

  socket.on('manual_prompt', async (payload = {}, ack) => {
    if (!socket.data.teleprompterAuthorized) {
      const errMsg = 'Truy cập bị từ chối: thiếu hoặc sai TELEPROMPTER_KEY.';
      socket.emit('teleprompter:auth', {
        authorized: false,
        reason: 'unauthorized',
        message: errMsg,
      });
      if (typeof ack === 'function') ack({ ok: false, error: errMsg });
      return;
    }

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

  socket.on('set_topic', (payload = {}) => {
    if (!socket.data.teleprompterAuthorized) return;
    if (typeof payload?.gameTopic === 'string' && payload.gameTopic.trim()) {
      currentGameTopic = payload.gameTopic.trim().slice(0, 60);
      io.to('teleprompter_authed').emit('teleprompter:topic', { gameTopic: currentGameTopic });
    }
  });

  socket.on('toggle_watchdog', (payload = {}) => {
    if (!socket.data.teleprompterAuthorized) return;
    const nextPaused = typeof payload?.paused === 'boolean' ? payload.paused : !silenceWatchdog.paused;
    silenceWatchdog.setPaused(nextPaused);
    if (!nextPaused) {
      silenceWatchdog.reset({ arm: true });
    }
    broadcastWatchdogStatus();
  });

  socket.on('disconnect', () => {
    setTimeout(() => {
      if (countAuthedTeleprompters() === 0 && state.tiktokStatus !== 'connected') {
        silenceWatchdog.disarm();
      }
    }, 500);
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    tiktokStatus: state.tiktokStatus,
    tiktokUsername: state.tiktokUsername,
    viewerCount: state.viewerCount,
    teleprompterClients: countAuthedTeleprompters(),
    overlayClients: countOverlayClients(),
    watchdog: silenceWatchdog.getSnapshot(),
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

app.post('/api/test', (req, res) => {
  const type = String(req.body?.type || 'chat').trim().toLowerCase();
  const user = String(req.body?.user || (type === 'gift' ? 'Hải Đăng' : 'Minh Khôi')).trim();

  if (type === 'gift') {
    const giftName = String(req.body?.giftName || 'Hoa hồng').trim();
    const repeatCount = Math.max(1, Number(req.body?.repeatCount) || 3);
    dispatchGiftAlert({ nickname: user, giftId: 'test', giftName, repeatCount });
    res.json({ ok: true, type: 'gift', user, giftName, repeatCount });
    return;
  }

  const rawText = String(req.body?.text || 'Round này mua Vandal bắn gắt lên anh ơi!').trim();
  recordTeleprompterChat({ user, text: rawText });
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
  });
});

app.get(['/teleprompter', '/teleprompter.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'teleprompter.html'));
});

app.get(['/overlay', '/overlay.html'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'overlay.html'));
});

app.get('/', (_req, res) => {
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
