import { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { Client, GatewayIntentBits } from 'discord.js';
import ffmpegPath from 'ffmpeg-static';
import sodium from 'libsodium-wrappers';

export const MAX_DISCORD_QUEUE = 10;
export const DEFAULT_DISCORD_SOURCES = Object.freeze({
  donate: true,
  gift: true,
  comment: false,
});

const SNOWFLAKE_RE = /^\d{15,25}$/;
const VOICE_READY_TIMEOUT_MS = 15_000;
const RECONNECT_TIMEOUT_MS = 8_000;
const PLAY_PART_TIMEOUT_MS = 25_000;

if (ffmpegPath && !process.env.FFMPEG_PATH) {
  process.env.FFMPEG_PATH = ffmpegPath;
}

/**
 * Normalize the 3 Discord TTS source flags.
 * @param {unknown} raw
 * @param {{ donate?: boolean, gift?: boolean, comment?: boolean }} [fallback]
 * @returns {{ donate: boolean, gift: boolean, comment: boolean }}
 */
export function normalizeDiscordSources(raw, fallback = DEFAULT_DISCORD_SOURCES) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    donate: src.donate !== undefined ? Boolean(src.donate) : Boolean(fallback.donate),
    gift: src.gift !== undefined ? Boolean(src.gift) : Boolean(fallback.gift),
    comment: src.comment !== undefined ? Boolean(src.comment) : Boolean(fallback.comment),
  };
}

/**
 * Keep only valid numeric Discord Snowflake channel IDs (or empty string).
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeDiscordChannelId(value) {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  return SNOWFLAKE_RE.test(clean) ? clean : '';
}

/**
 * Resolve effective Discord bot token, always prioritizing Railway env var DISCORD_BOT_TOKEN.
 * @param {{ envToken?: unknown, runtimeToken?: unknown }} input
 * @returns {{ token: string, source: 'env' | 'config' | 'none', hasToken: boolean }}
 */
export function resolveDiscordToken({ envToken = '', runtimeToken = '' } = {}) {
  const fromEnv = String(envToken ?? '').trim();
  if (fromEnv) {
    return { token: fromEnv, source: 'env', hasToken: true };
  }
  const fromRuntime = String(runtimeToken ?? '').trim();
  if (fromRuntime) {
    return { token: fromRuntime, source: 'config', hasToken: true };
  }
  return { token: '', source: 'none', hasToken: false };
}

/**
 * Map internal event type to Discord source toggle and check whether to forward.
 * @param {{ enabled: boolean, sources: { donate: boolean, gift: boolean, comment: boolean }, eventType: string }} input
 * @returns {boolean}
 */
export function shouldForwardDiscordEvent({ enabled, sources, eventType }) {
  if (!enabled) return false;
  const safeSources = normalizeDiscordSources(sources);
  const type = String(eventType || '').trim().toLowerCase();
  if (type === 'donate') return safeSources.donate;
  if (type === 'gift') return safeSources.gift;
  if (type === 'comment' || type === 'chat') return safeSources.comment;
  return false;
}

/**
 * Pure FIFO queue with a strict max capacity to prevent spam backlog in voice chat.
 */
export class DiscordVoiceQueue {
  /**
   * @param {number} [maxSize]
   */
  constructor(maxSize = MAX_DISCORD_QUEUE) {
    this.maxSize = Math.max(1, Math.min(20, Math.floor(Number(maxSize) || MAX_DISCORD_QUEUE)));
    this.items = [];
    this.seq = 0;
  }

  /**
   * @param {{ type: string, user?: string, text: string }} entry
   * @returns {{ enqueued: boolean, dropped: boolean, reason?: string, item?: object, size: number }}
   */
  enqueue({ type, user = '', text }) {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!cleanText) {
      return { enqueued: false, dropped: true, reason: 'empty', size: this.items.length };
    }
    if (this.items.length >= this.maxSize) {
      return { enqueued: false, dropped: true, reason: 'queue_full', size: this.items.length };
    }
    const item = {
      id: `dc_${++this.seq}_${Date.now()}`,
      type: String(type || 'comment').toLowerCase(),
      user: String(user || '').trim().slice(0, 60),
      text: cleanText,
      createdAt: Date.now(),
    };
    this.items.push(item);
    return { enqueued: true, dropped: false, item, size: this.items.length };
  }

  dequeue() {
    return this.items.shift() || null;
  }

  clear() {
    const removed = this.items.length;
    this.items = [];
    return removed;
  }

  size() {
    return this.items.length;
  }

  snapshot() {
    return this.items.map((item) => ({ ...item }));
  }
}

/**
 * Format user-friendly Vietnamese status label for /setup badge.
 * @param {{ status: string, channelName?: string }} input
 * @returns {string}
 */
export function formatDiscordStatusLabel({ status, channelName = '' }) {
  switch (status) {
    case 'connecting':
      return 'Đang chờ';
    case 'speaking':
      return channelName ? `Đang đọc · ${channelName}` : 'Đang đọc';
    case 'connected':
      return channelName ? `Đang ở kênh ${channelName}` : 'Đã vào kênh voice';
    case 'reconnecting':
      return 'Đang kết nối lại...';
    case 'error':
      return 'Lỗi kết nối';
    default:
      return 'Offline';
  }
}

/**
 * Manages a dynamic Discord voice bot instance that joins/leaves without restarting the server.
 * Web-entered tokens are kept exclusively in RAM and never echoed back by getState().
 */
export class DiscordVoiceBotManager {
  /**
   * @param {object} options
   * @param {string} [options.channelId]
   * @param {{ donate?: boolean, gift?: boolean, comment?: boolean }} [options.sources]
   * @param {number} [options.maxQueue]
   * @param {(text: string) => Promise<{ audioParts?: string[] | null, audioMime?: string, ttsMode?: string, errorReason?: string | null }>} options.synthesizeAudio
   * @param {(state: any) => void} [options.onStatusChange]
   * @param {() => string} [options.getEnvToken]
   * @param {() => object} [options.createClient]
   * @param {Function} [options.joinVoiceChannelFn]
   * @param {Function} [options.createAudioPlayerFn]
   * @param {Function} [options.createAudioResourceFn]
   * @param {Function} [options.entersStateFn]
   * @param {() => Promise<void>} [options.ensureSodiumReady]
   */
  constructor(options = {}) {
    this.channelId = sanitizeDiscordChannelId(options.channelId);
    this.sources = normalizeDiscordSources(options.sources);
    this.queue = new DiscordVoiceQueue(options.maxQueue ?? MAX_DISCORD_QUEUE);

    this.runtimeToken = '';
    this.getEnvToken = typeof options.getEnvToken === 'function'
      ? options.getEnvToken
      : () => String(process.env.DISCORD_BOT_TOKEN || '').trim();

    this.synthesizeAudio = options.synthesizeAudio;
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : () => {};

    this.createClient = typeof options.createClient === 'function'
      ? options.createClient
      : () => new Client({
          intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
        });
    this.joinVoiceChannelFn = typeof options.joinVoiceChannelFn === 'function'
      ? options.joinVoiceChannelFn
      : joinVoiceChannel;
    this.createAudioPlayerFn = typeof options.createAudioPlayerFn === 'function'
      ? options.createAudioPlayerFn
      : createAudioPlayer;
    this.createAudioResourceFn = typeof options.createAudioResourceFn === 'function'
      ? options.createAudioResourceFn
      : createAudioResource;
    this.entersStateFn = typeof options.entersStateFn === 'function'
      ? options.entersStateFn
      : entersState;
    this.ensureSodiumReady = typeof options.ensureSodiumReady === 'function'
      ? options.ensureSodiumReady
      : async () => { await sodium.ready; };

    this.enabled = false;
    this.status = 'offline'; // offline | connecting | connected | speaking | reconnecting | error
    this.channelName = '';
    this.guildName = '';
    this.currentItem = null;
    this.lastError = '';
    this.connectedAt = null;

    this.client = null;
    this.connection = null;
    this.player = null;
    this.isDraining = false;
    this.isStopping = false;
    this.sessionGen = 0;
  }

  _emit() {
    this.onStatusChange(this.getState());
  }

  _resolveToken() {
    return resolveDiscordToken({
      envToken: this.getEnvToken(),
      runtimeToken: this.runtimeToken,
    });
  }

  getState() {
    const tokenInfo = this._resolveToken();
    const effectiveStatus = this.status;
    return {
      enabled: this.enabled,
      status: effectiveStatus,
      statusLabel: formatDiscordStatusLabel({
        status: effectiveStatus,
        channelName: this.channelName,
      }),
      hasToken: tokenInfo.hasToken,
      tokenSource: tokenInfo.source,
      channelId: this.channelId,
      channelName: this.channelName,
      guildName: this.guildName,
      sources: { ...this.sources },
      queueLength: this.queue.size(),
      maxQueue: this.queue.maxSize,
      currentText: this.currentItem?.text || '',
      currentType: this.currentItem?.type || '',
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      ffmpegAvailable: Boolean(ffmpegPath || process.env.FFMPEG_PATH),
    };
  }

  /**
   * Update config. Never returns or persists raw token to disk.
   * @param {{ token?: unknown, clearToken?: boolean, channelId?: unknown, sources?: unknown }} payload
   */
  updateConfig(payload = {}) {
    if (payload.clearToken === true) {
      this.runtimeToken = '';
    } else if (typeof payload.token === 'string' && payload.token.trim().length > 0) {
      this.runtimeToken = payload.token.trim().slice(0, 200);
    }

    if (payload.channelId !== undefined) {
      const raw = String(payload.channelId ?? '').trim();
      if (raw && !SNOWFLAKE_RE.test(raw)) {
        throw new Error('Voice Channel ID phải là dãy số Snowflake Discord hợp lệ (15–25 chữ số).');
      }
      this.channelId = raw;
    }

    if (payload.sources !== undefined) {
      this.sources = normalizeDiscordSources(payload.sources, this.sources);
    }

    this._emit();
    return this.getState();
  }

  /**
   * Start Discord bot, login, and join configured voice channel.
   * @param {{ token?: string, channelId?: string }} [overrides]
   */
  async start(overrides = {}) {
    if (overrides.token !== undefined || overrides.channelId !== undefined) {
      this.updateConfig({
        token: overrides.token,
        channelId: overrides.channelId,
      });
    }

    const tokenInfo = this._resolveToken();
    if (!tokenInfo.hasToken) {
      const errMsg = 'Chưa có Discord Bot Token. Hãy đặt DISCORD_BOT_TOKEN trên Railway hoặc nhập tại /setup.';
      this.lastError = errMsg;
      this.status = 'error';
      this.enabled = false;
      this._emit();
      throw new Error(errMsg);
    }

    if (!this.channelId) {
      const errMsg = 'Chưa nhập Voice Channel ID hợp lệ.';
      this.lastError = errMsg;
      this.status = 'error';
      this.enabled = false;
      this._emit();
      throw new Error(errMsg);
    }

    await this.stop({ keepError: false, silent: true });

    const myGen = ++this.sessionGen;
    this.isStopping = false;
    this.enabled = true;
    this.status = 'connecting';
    this.lastError = '';
    this.channelName = '';
    this.guildName = '';
    this._emit();

    try {
      await this.ensureSodiumReady();
      if (myGen !== this.sessionGen) return this.getState();

      const client = this.createClient();
      this.client = client;

      client.on('error', (err) => {
        if (myGen !== this.sessionGen) return;
        this.lastError = err?.message || 'Lỗi Discord client.';
        this._emit();
      });

      const readyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Hết thời gian chờ đăng nhập Discord (15s). Kiểm tra lại Token.'));
        }, VOICE_READY_TIMEOUT_MS);
        client.once('clientReady', () => {
          clearTimeout(timer);
          resolve();
        });
        client.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
        client.once('invalidated', () => {
          clearTimeout(timer);
          reject(new Error('Phiên đăng nhập Discord bị vô hiệu hóa.'));
        });
      });

      await client.login(tokenInfo.token);
      if (myGen !== this.sessionGen) {
        await this._destroyResources(client, null, null);
        return this.getState();
      }

      await readyPromise;
      if (myGen !== this.sessionGen) {
        await this._destroyResources(client, null, null);
        return this.getState();
      }

      const channel = await client.channels.fetch(this.channelId);
      if (!channel) {
        throw new Error('Không tìm thấy Voice Channel ID này hoặc bot chưa được mời vào server.');
      }
      if (typeof channel.isVoiceBased === 'function' ? !channel.isVoiceBased() : channel.type !== 2 && channel.type !== 13) {
        throw new Error('Channel ID này không phải là kênh thoại (Voice Channel).');
      }

      this.channelName = String(channel.name || this.channelId);
      this.guildName = String(channel.guild?.name || '');

      const connection = this.joinVoiceChannelFn({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: false,
      });
      this.connection = connection;

      const player = this.createAudioPlayerFn();
      this.player = player;
      connection.subscribe(player);

      player.on('error', (err) => {
        if (myGen !== this.sessionGen) return;
        this.lastError = `Lỗi phát âm thanh: ${err?.message || 'unknown'}`;
        this._emit();
      });

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        if (myGen !== this.sessionGen || this.isStopping) return;
        this.status = 'reconnecting';
        this._emit();
        try {
          await Promise.race([
            this.entersStateFn(connection, VoiceConnectionStatus.Signalling, RECONNECT_TIMEOUT_MS),
            this.entersStateFn(connection, VoiceConnectionStatus.Connecting, RECONNECT_TIMEOUT_MS),
          ]);
          await this.entersStateFn(connection, VoiceConnectionStatus.Ready, RECONNECT_TIMEOUT_MS);
          if (myGen === this.sessionGen && !this.isStopping) {
            this.status = this.currentItem ? 'speaking' : 'connected';
            this.lastError = '';
            this._emit();
          }
        } catch {
          if (myGen !== this.sessionGen || this.isStopping) return;
          this.lastError = 'Mất kết nối kênh thoại Discord. Hãy bật lại để bot vào lại.';
          await this.stop({ keepError: true });
        }
      });

      await this.entersStateFn(connection, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT_MS);
      if (myGen !== this.sessionGen) {
        await this._destroyResources(client, connection, player);
        return this.getState();
      }

      this.status = 'connected';
      this.connectedAt = Date.now();
      this.lastError = '';
      this._emit();

      if (this.queue.size() > 0) {
        void this._drainQueue();
      }
      return this.getState();
    } catch (err) {
      if (myGen !== this.sessionGen) return this.getState();
      const message = err?.message || 'Không thể khởi động Discord Voice Bot.';
      await this._destroyResources(this.client, this.connection, this.player);
      this.client = null;
      this.connection = null;
      this.player = null;
      this.enabled = false;
      this.status = 'error';
      this.lastError = message;
      this.connectedAt = null;
      this._emit();
      throw new Error(message);
    }
  }

  async _destroyResources(client, connection, player) {
    try {
      player?.stop?.(true);
    } catch {}
    try {
      connection?.destroy?.();
    } catch {}
    try {
      await client?.destroy?.();
    } catch {}
  }

  /**
   * Stop bot cleanly: clear queue, stop player, destroy connection and client.
   * @param {{ keepError?: boolean, silent?: boolean }} [opts]
   */
  async stop({ keepError = false, silent = false } = {}) {
    this.sessionGen += 1;
    this.isStopping = true;
    this.enabled = false;
    this.queue.clear();
    this.currentItem = null;
    this.connectedAt = null;
    this.channelName = '';
    this.guildName = '';

    const prevClient = this.client;
    const prevConnection = this.connection;
    const prevPlayer = this.player;
    this.client = null;
    this.connection = null;
    this.player = null;

    await this._destroyResources(prevClient, prevConnection, prevPlayer);

    this.status = keepError && this.lastError ? 'error' : 'offline';
    if (!keepError) {
      this.lastError = '';
    }
    this.isStopping = false;
    if (!silent) {
      this._emit();
    }
    return this.getState();
  }

  /**
   * Enqueue a live event for Discord Voice playback if enabled and source is checked.
   * @param {{ type: string, user?: string, text: string }} event
   */
  enqueueSpeech({ type, user = '', text }) {
    if (!shouldForwardDiscordEvent({ enabled: this.enabled, sources: this.sources, eventType: type })) {
      return { enqueued: false, reason: 'disabled_or_filtered' };
    }
    if (this.status !== 'connected' && this.status !== 'speaking') {
      return { enqueued: false, reason: 'not_connected' };
    }
    const res = this.queue.enqueue({ type, user, text });
    if (res.enqueued) {
      this._emit();
      void this._drainQueue();
    }
    return res;
  }

  /**
   * Stop the currently playing sentence and automatically move to the next one.
   */
  skip() {
    if (!this.player || !this.currentItem) {
      return { ok: false, reason: 'nothing_playing', state: this.getState() };
    }
    try {
      this.player.stop(true);
    } catch {}
    return { ok: true, state: this.getState() };
  }

  /**
   * Clear pending queue and optionally stop current playback.
   * @param {{ stopCurrent?: boolean }} [opts]
   */
  clearQueue({ stopCurrent = true } = {}) {
    const cleared = this.queue.clear();
    if (stopCurrent && this.player && this.currentItem) {
      try {
        this.player.stop(true);
      } catch {}
    }
    this._emit();
    return { ok: true, cleared, state: this.getState() };
  }

  _playAudioBuffer(buffer, myGen) {
    return new Promise((resolve) => {
      if (!this.player || myGen !== this.sessionGen) {
        resolve();
        return;
      }

      let finished = false;
      const onIdle = () => done();
      const onError = () => done();
      const timer = setTimeout(() => {
        try { this.player?.stop(true); } catch {}
        done();
      }, PLAY_PART_TIMEOUT_MS);

      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.player?.off?.(AudioPlayerStatus.Idle, onIdle);
        this.player?.off?.('error', onError);
        resolve();
      };

      this.player.once(AudioPlayerStatus.Idle, onIdle);
      this.player.once('error', onError);

      try {
        const resource = this.createAudioResourceFn(Readable.from([buffer]));
        this.player.play(resource);
      } catch (err) {
        this.lastError = `Lỗi tạo audio resource: ${err?.message || 'unknown'}`;
        done();
      }
    });
  }

  async _drainQueue() {
    if (this.isDraining) return;
    this.isDraining = true;
    const myGen = this.sessionGen;

    try {
      while (this.queue.size() > 0 && myGen === this.sessionGen && this.enabled && this.player) {
        const item = this.queue.dequeue();
        if (!item) break;

        this.currentItem = item;
        this.status = 'speaking';
        this._emit();

        try {
          if (typeof this.synthesizeAudio !== 'function') {
            throw new Error('Chưa kết nối nguồn TTS.');
          }
          const synth = await this.synthesizeAudio(item.text);
          if (myGen !== this.sessionGen || !this.enabled) break;

          const parts = Array.isArray(synth?.audioParts) ? synth.audioParts.filter(Boolean) : [];
          if (parts.length === 0) {
            continue;
          }

          for (const b64 of parts) {
            if (myGen !== this.sessionGen || !this.enabled) break;
            const buf = Buffer.from(b64, 'base64');
            if (buf.length === 0) continue;
            await this._playAudioBuffer(buf, myGen);
          }
        } catch (err) {
          if (myGen === this.sessionGen) {
            this.lastError = `Lỗi đọc TTS Discord: ${err?.message || 'unknown'}`;
          }
        } finally {
          if (myGen === this.sessionGen) {
            this.currentItem = null;
          }
        }
      }
    } finally {
      this.isDraining = false;
      if (myGen === this.sessionGen && this.enabled && !this.isStopping) {
        this.currentItem = null;
        this.status = 'connected';
        this._emit();
      }
    }
  }
}
