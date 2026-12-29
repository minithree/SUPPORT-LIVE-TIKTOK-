import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SilenceWatchdog,
  canTriggerTeleprompterAi,
  isOverlayMessageValid,
  pushRecentChat,
  shouldArmTeleprompterWatchdog,
  verifyTeleprompterKey,
} from './teleprompter.js';
import {
  DEFAULT_OPENROUTER_MODEL,
  buildFpsPromptContext,
  clampPromptWords,
  generateFpsTeleprompterLine,
} from './llmPrompt.js';
import { PrioritySpeechQueue, sanitizeForSpeech } from './priorityQueue.js';
import { splitGoogleTtsChunks, synthesizeGoogleTts } from './googleTts.js';
import {
  extractRoomUsers,
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './tiktokPayload.js';
import {
  MemberStayTracker,
  normalizeMemberMinStaySec,
} from './memberGreeter.js';
import { filterChatText, DEFAULT_BANNED_WORDS } from './textFilter.js';
import {
  DEFAULT_GIFTS,
  UnknownGiftTracker,
  isGiftTranslated,
  mergeGiftsWithDefaults,
  parseImportedGiftsJson,
  resolveGiftCoins,
  translateGiftName,
} from './giftDictionary.js';
import { ReconnectController } from './reconnect.js';
import { SessionLeaderboard } from './leaderboard.js';
import { GiftSpeechBatcher } from './giftBatcher.js';
import { synthesizeWithFallback, getTtsFallbackOrder } from './ttsRouter.js';
import { splitContinuousByPunctuation } from './msedgeTts.js';
import { normalizeMyInstantsUrl, detectUploadedAudioType } from './myinstants.js';
import { verifyWebhookRequest } from './auth.js';
import {
  VALORANT_AGENTS,
  ValorantWheelManager,
  buildAgentPool,
  convertAmountVndToCoins,
  isWheelProgressGift,
} from './valorantWheel.js';
import {
  DiscordVoiceBotManager,
  DiscordVoiceQueue,
  MAX_DISCORD_QUEUE,
  formatDiscordStatusLabel,
  resolveDiscordToken,
  sanitizeDiscordChannelId,
  shouldForwardDiscordEvent,
} from './discordVoiceBot.js';

test('Teleprompter auth enforces TELEPROMPTER_KEY, gating prevents token burn when OFF, and overlay filters < 2 chars', () => {
  assert.equal(verifyTeleprompterKey('secret123', '').authorized, false);
  assert.equal(verifyTeleprompterKey('', 'secret123').authorized, false);
  assert.equal(verifyTeleprompterKey('wrong', 'secret123').authorized, false);
  assert.equal(verifyTeleprompterKey('secret123', 'secret123').authorized, true);

  assert.equal(canTriggerTeleprompterAi({ enabled: false }).allowed, false);
  assert.equal(canTriggerTeleprompterAi({ enabled: true }).allowed, true);
  assert.equal(
    shouldArmTeleprompterWatchdog({ enabled: false, paused: false, authedClients: 2, tiktokStatus: 'connected' }),
    false
  );
  assert.equal(
    shouldArmTeleprompterWatchdog({ enabled: true, paused: true, authedClients: 1, tiktokStatus: 'connected' }),
    false
  );
  assert.equal(
    shouldArmTeleprompterWatchdog({ enabled: true, paused: false, authedClients: 1, tiktokStatus: 'disconnected' }),
    true
  );

  let history: ReturnType<typeof pushRecentChat> = [];
  for (let i = 1; i <= 10; i += 1) {
    history = pushRecentChat(history, { user: `U${i}`, text: `Tin nhắn ${i}` }, 8);
  }
  assert.equal(history.length, 8);
  assert.equal(history[0].text, 'Tin nhắn 3');
  assert.equal(history[7].text, 'Tin nhắn 10');

  assert.equal(isOverlayMessageValid('', 2), false);
  assert.equal(isOverlayMessageValid(' a ', 2), false);
  assert.equal(isOverlayMessageValid('hi', 2), true);
  assert.equal(isOverlayMessageValid('Hay quá', 2), true);
});

test('Priority queue puts gift ahead of chat and preserves FIFO within tier', () => {
  const queue = new PrioritySpeechQueue();
  queue.enqueue({ type: 'chat', text: 'Chat 1' });
  queue.enqueue({ type: 'chat', text: 'Chat 2' });
  queue.enqueue({ type: 'gift', text: 'Quà 1' });
  queue.enqueue({ type: 'donate', text: 'Donate 1' });

  const order: string[] = [];
  while (queue.size() > 0) {
    const item = queue.dequeue();
    if (item) order.push(item.text);
  }
  assert.deepEqual(order, ['Donate 1', 'Quà 1', 'Chat 1', 'Chat 2']);
  assert.equal(sanitizeForSpeech('Xin chào https://example.com 🔥'), 'Xin chào');
});

test('SilenceWatchdog resets on chat activity and triggers onSilence when silent for 20s', () => {
  let now = 1000;
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; at: number }>();
  let triggered = 0;

  const watchdog = new SilenceWatchdog({
    timeoutMs: 20000,
    nowFn: () => now,
    setTimeoutFn: ((fn: () => void, ms: number) => {
      const id = nextId++;
      scheduled.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
      scheduled.delete(id as unknown as number);
    }) as unknown as typeof clearTimeout,
    onSilence: () => {
      triggered += 1;
    },
  });

  const advanceBy = (ms: number) => {
    now += ms;
    for (const [id, entry] of Array.from(scheduled.entries())) {
      if (now >= entry.at) {
        scheduled.delete(id);
        entry.fn();
      }
    }
  };

  watchdog.reset({ arm: true });
  advanceBy(15000);
  watchdog.reset({ arm: true });
  advanceBy(15000);
  assert.equal(triggered, 0);

  advanceBy(5000);
  assert.equal(triggered, 1);

  watchdog.setPaused(true);
  watchdog.reset({ arm: true });
  advanceBy(25000);
  assert.equal(triggered, 1);
  watchdog.disarm();
});

test('FPS LLM prompt defaults to deepseek/deepseek-v4.1-flash-1214, strips <think>, clamps < 25 words, and supports OpenRouter + Gemini', async () => {
  assert.equal(DEFAULT_OPENROUTER_MODEL, 'deepseek/deepseek-v4.1-flash-1214');

  const withThink = '<think>Phân tích bối cảnh chat...\nNên nói ngắn.</think>\nAnh em chuẩn bị flash A rồi đẩy thẳng luôn nhé!';
  assert.equal(clampPromptWords(withThink), 'Anh em chuẩn bị flash A rồi đẩy thẳng luôn nhé!');

  const longReply = 'Anh em ơi hôm nay bắn VALORANT map Ascent căng quá luôn đó mọi người nhớ thả tim và follow kênh ủng hộ mình thêm nhiều kèo clutch nhé!';
  const clamped = clampPromptWords(longReply);
  assert.ok(clamped.split(/\s+/).length < 25);

  const ctx = buildFpsPromptContext({
    recentChats: [{ user: 'Minh', text: 'Clutch hay quá anh ơi' }],
    gameTopic: 'VALORANT / CS2',
    trigger: 'watchdog',
  });
  assert.ok(ctx.userPrompt.includes('VALORANT / CS2'));
  assert.ok(ctx.userPrompt.includes('Clutch hay quá anh ơi'));

  await assert.rejects(
    generateFpsTeleprompterLine({ geminiApiKey: '', openrouterApiKey: '' }),
    /GEMINI_API_KEY/
  );

  const geminiResult = await generateFpsTeleprompterLine({
    recentChats: [{ user: 'Khải', text: 'Mua Vandal đi anh' }],
    gameTopic: 'VALORANT',
    trigger: 'manual',
    llmProvider: 'gemini',
    geminiClient: {
      models: {
        generateContent: async () => ({
          text: '"Ok Khải nha, round này mình kéo Vandal vào site A luôn, anh em cổ vũ nhé!"',
        }),
      },
    },
  });
  assert.equal(geminiResult.provider, 'gemini');
  assert.ok(geminiResult.wordCount < 25);
  assert.ok(!geminiResult.text.startsWith('"'));

  let requestedModel = '';
  const openRouterResult = await generateFpsTeleprompterLine({
    recentChats: [{ user: 'Huy', text: 'Peek mid đi bro' }],
    gameTopic: 'CS2',
    trigger: 'watchdog',
    llmProvider: 'auto',
    openrouterApiKey: 'or-test-key',
    geminiClient: {
      models: {
        generateContent: async () => ({ text: 'Fallback gemini' }),
      },
    },
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      requestedModel = parsed.model;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '<think>reasoning</think>Round này smoke mid xong đẩy thẳng luôn nha Huy ơi!' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  assert.equal(openRouterResult.provider, 'openrouter');
  assert.equal(openRouterResult.model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.equal(requestedModel, 'deepseek/deepseek-v4.1-flash-1214');
  assert.equal(openRouterResult.text, 'Round này smoke mid xong đẩy thẳng luôn nha Huy ơi!');
  assert.ok(openRouterResult.wordCount < 25);
});

test('Google TTS chunks continuously and falls back gtx -> tw-ob', async () => {
  const shortSentence = 'Cảm ơn Hải Đăng đã tặng 3 Hoa hồng!';
  assert.deepEqual(splitGoogleTtsChunks(shortSentence), [shortSentence]);

  const seenClients: string[] = [];
  const res = await synthesizeGoogleTts(shortSentence, {
    fetchImpl: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const client = url.searchParams.get('client') || '';
      seenClients.push(client);
      if (client === 'gtx') return new Response('rate limited', { status: 429 });
      return new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    },
  });
  assert.deepEqual(seenClients, ['gtx', 'tw-ob']);
  assert.equal(res.audioMime, 'audio/mpeg');
  assert.equal(res.audioParts.length, 1);
});

test('TikTok payload extractors support v2 protobuf and v1 legacy shapes', () => {
  const v2Chat = {
    content: 'Clutch gắt quá!',
    user: { id: '123', displayId: 'khoi_fps', nickname: 'Minh Khôi' },
  };
  assert.equal(extractTikTokComment(v2Chat), 'Clutch gắt quá!');
  assert.deepEqual(extractTikTokUser(v2Chat), {
    uniqueId: 'khoi_fps',
    nickname: 'Minh Khôi',
    userId: '123',
  });

  const v2Gift = {
    giftId: '5655',
    repeatCount: 3,
    repeatEnd: true,
    gift: { id: '5655', name: 'Rose', type: 1 },
  };
  assert.deepEqual(extractTikTokGift(v2Gift), {
    giftId: '5655',
    giftName: 'Rose',
    giftType: 1,
    repeatCount: 3,
    repeatEnd: true,
    diamondCount: 0,
  });
  assert.equal(
    extractTikTokGift({ giftId: '7001', gift: { name: 'Galaxy', type: 0, diamondCount: 1000 } }).diamondCount,
    1000
  );
  assert.equal(extractViewerCount({ total: 142 }), 142);
});

test('Đọc Live Vietnamese text filter, continuous punctuation chunking, and TTS fallback chain work together', async () => {
  const blocked = filterChatText('Đừng s.c.a.m nữa nhé', DEFAULT_BANNED_WORDS, 'skip');
  assert.equal(blocked.allowed, false);

  const masked = filterChatText('Thằng scam này', DEFAULT_BANNED_WORDS, 'mask');
  assert.equal(masked.allowed, true);
  assert.ok(masked.filteredText.includes('***'));

  const clean = filterChatText('Hôm nay live vui quá mọi người ơi!', DEFAULT_BANNED_WORDS, 'skip');
  assert.equal(clean.allowed, true);

  const longText = 'Câu một rất dài để kiểm tra cách ngắt theo dấu câu tự nhiên khi đọc live trên kênh. Câu hai tiếp tục giữ mạch đọc liên tục không bị ngắt quãng giữa chừng.';
  const parts = splitContinuousByPunctuation(longText, 120);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].endsWith('.'));

  assert.deepEqual(getTtsFallbackOrder('google'), ['google', 'soundoftext', 'piper', 'edge', 'textread']);

  const synth = await synthesizeWithFallback({
    provider: 'google',
    text: 'Cảm ơn mọi người đã ủng hộ!',
    handlers: {
      google: async () => { throw new Error('Google 429'); },
      soundoftext: async () => ({ audioParts: ['SUQzBA=='], audioMime: 'audio/mpeg' }),
    },
  });
  assert.equal(synth.usedProvider, 'soundoftext');
  assert.equal(synth.ttsMode, 'soundoftext-fallback');
  assert.ok(synth.fallbackNotice?.includes('Google TTS'));

  assert.equal(normalizeMyInstantsUrl('https://www.myinstants.com/en/instant/10-diem-64132/').isInstantPage, true);
  assert.throws(() => normalizeMyInstantsUrl('https://evil.example.com/sound.mp3'));
  assert.equal(
    detectUploadedAudioType({ fileName: 'test.wav', buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary') }).ext,
    'wav'
  );
  assert.equal(verifyWebhookRequest('', ''), true);
  assert.equal(verifyWebhookRequest('wrong', 'topsecret'), false);
  assert.equal(verifyWebhookRequest('topsecret', 'topsecret'), true);
});

test('ValorantWheelManager enforces >= 50 coins, streak finality, VND conversion, filters, and next-match queue spin lifecycle', () => {
  assert.equal(VALORANT_AGENTS.length, 30);
  for (const agent of ['Waylay', 'Hush', 'Tejo', 'Miks', 'Veto']) {
    assert.ok(VALORANT_AGENTS.includes(agent), `Missing 2026 agent: ${agent}`);
  }

  assert.equal(convertAmountVndToCoins(17500, 350), 50);
  assert.equal(convertAmountVndToCoins(17000, 350), 48);

  const duelistOnly = buildAgentPool({ roles: ['Duelist'], excludedAgents: ['Jett', 'Reyna'] }).map((a) => a.name);
  assert.ok(!duelistOnly.includes('Jett'));
  assert.ok(!duelistOnly.includes('Reyna'));
  assert.ok(duelistOnly.includes('Waylay'));
  assert.ok(!duelistOnly.includes('Sage'));

  let tick = 5000;
  const wheel = new ValorantWheelManager({
    enabled: false,
    vndPerCoin: 350,
    rngFn: () => 0.2,
    nowFn: () => (tick += 100),
  });

  // Disabled rejects normal trigger
  assert.deepEqual(wheel.trigger({ donor: 'An', coins: 100 }), { ok: false, reason: 'feature_disabled' });

  wheel.setEnabled(true);
  // Mid-streak rejected
  assert.deepEqual(wheel.trigger({ donor: 'An', coins: 100, isFinalStreak: false }), {
    ok: false,
    reason: 'streak_in_progress',
  });
  // Below 50 coins rejected
  const low = wheel.trigger({ donor: 'An', coins: 49, isFinalStreak: true });
  assert.equal(low.ok, false);
  assert.equal(low.reason, 'below_50_coins');

  // 50 coins queued
  const queued = wheel.trigger({ donor: 'Minh', giftName: 'Galaxy', coins: 50, isFinalStreak: true });
  assert.equal(queued.ok, true);
  assert.ok(queued.job);
  assert.equal(queued.job.status, 'queued_next_match');
  assert.equal(wheel.queue.length, 1);

  // VND donate >= 17500 -> >= 50 coins queued
  const donateQueued = wheel.trigger({ donor: 'Lan', amount: 20000, isFinalStreak: true });
  assert.equal(donateQueued.ok, true);
  assert.ok(donateQueued.job);
  assert.ok(donateQueued.job.coins >= 50);
  assert.equal(wheel.queue.length, 2);

  // Spin next -> cannot double spin while spinning -> completeSpin locks result
  const spin1 = wheel.spinNext();
  assert.equal(spin1.ok, true);
  assert.ok(spin1.job);
  assert.equal(spin1.job.status, 'spinning');
  assert.equal(wheel.queue.length, 1);

  const busy = wheel.spinNext();
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, 'spin_in_progress');

  const done1 = wheel.completeSpin(spin1.job.id);
  assert.ok(done1);
  assert.equal(done1.status, 'completed');
  assert.equal(wheel.lastResult?.id, spin1.job.id);

  assert.equal(wheel.clearQueue(), 1);
  assert.equal(wheel.queue.length, 0);
});

test('MemberStayTracker only greets viewers who stay past 10s, suppresses chat/gift/follow doubles, and caps viral spikes', () => {
  assert.equal(normalizeMemberMinStaySec('abc'), 10);
  assert.equal(normalizeMemberMinStaySec(1), 5);
  assert.equal(normalizeMemberMinStaySec(999), 120);
  assert.equal(normalizeMemberMinStaySec(15.4), 15);

  const tracker = new MemberStayTracker({
    minStayMs: 10000,
    cooldownMs: 60000,
    ttlMs: 30000,
    batchMinIntervalMs: 10000,
    maxPending: 10,
    maxReady: 10,
    maxPerBatch: 5,
  });

  // Join alone must never greet immediately
  assert.equal(tracker.recordJoin({ key: 'u1', name: 'An', now: 1000 }).tracked, true);
  assert.deepEqual(tracker.flushReady({ now: 12000 }), []);

  // Duplicate join preserves original joinedAt timestamp
  assert.equal(tracker.recordJoin({ key: 'u1', name: 'An Updated', now: 5000 }).duplicate, true);

  // Early presence signal at 3s (< 10s) must NOT confirm
  const early = tracker.recordPresence({ key: 'u1', name: 'An Updated', now: 4000 });
  assert.equal(early.confirmed, false);
  assert.equal(early.reason, 'too_soon');

  // Presence at >= 10s since original join (1000ms) confirms viewer
  const confirmed = tracker.recordPresence({ key: 'u1', name: 'An Updated', now: 11000 });
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.name, 'An Updated');

  // Cooldown prevents re-tracking right after confirmation
  assert.equal(tracker.recordJoin({ key: 'u1', name: 'An Updated', now: 12000 }).reason, 'cooldown');

  // Viewer who chats/gifts/follows is suppressed so we don't double-greet
  tracker.recordJoin({ key: 'u2', name: 'Bình', now: 2000 });
  const suppressed = tracker.recordPresence({ key: 'u2', name: 'Bình', suppressGreeting: true, now: 15000 });
  assert.equal(suppressed.confirmed, false);
  assert.equal(suppressed.reason, 'suppressed');
  assert.equal(tracker.getStats().suppressedCount, 1);

  // First flush releases An Updated; second flush within 10s is rate-limited
  assert.deepEqual(tracker.flushReady({ now: 12000 }), ['An Updated']);

  // Confirm 6 more viewers to verify maxPerBatch = 5 and batchMinIntervalMs = 10s
  for (let i = 1; i <= 6; i += 1) {
    tracker.recordJoin({ key: `b${i}`, name: `Viewer ${i}`, now: 1000 });
    tracker.recordPresence({ key: `b${i}`, name: `Viewer ${i}`, now: 12000 });
  }
  assert.deepEqual(tracker.flushReady({ now: 15000 }), []);
  assert.equal(tracker.flushReady({ now: 22000 }).length, 5);
  assert.equal(tracker.flushReady({ now: 32000 }).length, 1);

  // Drive-by viewers expire after TTL without being greeted
  tracker.recordJoin({ key: 'ghost', name: 'Ghost', now: 40000 });
  assert.equal(tracker.pruneExpired({ now: 71000 }), 1);
  assert.ok(tracker.getStats().skippedCount >= 1);

  // Viral spike cap evicts oldest unconfirmed entries
  for (let i = 1; i <= 15; i += 1) {
    tracker.recordJoin({ key: `spike${i}`, name: `Spike ${i}`, now: 80000 + i });
  }
  assert.equal(tracker.getStats().pendingCount, 10);
  assert.equal(tracker.getStats().evictedCount, 5);
});

test('extractRoomUsers supports v2 and v3 protobuf shapes and deduplicates users', () => {
  const users = extractRoomUsers({
    ranksList: [
      { user: { id: '1', displayId: 'minh_fps', nickname: 'Minh' } },
      { user: { id: '1', displayId: 'minh_fps', nickname: 'Minh Dup' } },
    ],
    ranks: [{ user: { userId: '2', uniqueId: 'lan_gg', nickname: 'Lan' } }],
    seatsList: [{ user: { id: '3', uniqueId: 'huy_val', nickname: 'Huy' } }],
    seats: [{ user: { id: '2', uniqueId: 'lan_gg', nickname: 'Lan' } }],
  });
  assert.deepEqual(
    users.map((u) => u.userId),
    ['1', '2', '3']
  );
  assert.equal(users[0].nickname, 'Minh');
  assert.equal(users[1].uniqueId, 'lan_gg');
  assert.equal(users[2].nickname, 'Huy');
});

test('ValorantWheelManager accumulates Rose/TikTok gifts to 50, preserves remainder, and supports skipNext', () => {
  assert.equal(isWheelProgressGift('Rose'), true);
  assert.equal(isWheelProgressGift('Hoa hồng'), true);
  assert.equal(isWheelProgressGift('TikTok'), true);
  assert.equal(isWheelProgressGift('Logo TikTok'), true);
  assert.equal(isWheelProgressGift('Lion'), false);

  const wheel = new ValorantWheelManager({ enabled: true, rngFn: () => 0.1 });

  const r1 = wheel.addRoseProgress({ donor: 'An', giftName: 'Rose', count: 30 });
  assert.equal(r1.ok, true);
  assert.equal(r1.progress, 30);
  assert.equal(r1.addedSpins, 0);
  assert.equal(wheel.queue.length, 0);

  // +95 TikTok gifts -> total 125 -> adds 2 spins and keeps remainder 25
  const r2 = wheel.addRoseProgress({ donor: 'Bình', giftName: 'TikTok', count: 95 });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedSpins, 2);
  assert.equal(r2.progress, 25);
  assert.equal(wheel.getState().wheelQueue.length, 2);

  const skipped = wheel.skipNext();
  assert.equal(skipped.ok, true);
  assert.equal(wheel.queue.length, 1);
});

test('giftDictionary translates TikTok v3 gift IDs, names, singing aliases, coins, and merges custom overrides', () => {
  assert.equal(Object.keys(DEFAULT_GIFTS.byId).length, 49);
  assert.equal(Object.keys(DEFAULT_GIFTS.byName).length, 60);

  // Lookup by numeric and string Webcast Gift ID
  assert.equal(translateGiftName(DEFAULT_GIFTS, 5655, 'Rose'), 'Hoa hồng');
  assert.equal(translateGiftName(DEFAULT_GIFTS, '5658', 'Unknown'), 'Nước hoa');
  assert.equal(translateGiftName(DEFAULT_GIFTS, 6369, ''), 'Khỉ đột');
  assert.equal(translateGiftName(DEFAULT_GIFTS, '5901', 'TikTok Universe'), 'Vũ trụ TikTok');
  assert.equal(translateGiftName(DEFAULT_GIFTS, 7934, 'Heart Me'), 'Trái tim hâm mộ');

  // Case-insensitive name lookup including event gifts (gift_id: null) and preserved singing gifts
  assert.equal(translateGiftName(DEFAULT_GIFTS, '', 'candy cane'), 'Kẹo gậy');
  assert.equal(translateGiftName(DEFAULT_GIFTS, 'test', 'dragon crown'), 'Vương miện rồng');
  assert.equal(translateGiftName(DEFAULT_GIFTS, '', 'singing sushi'), 'Sushi ca hát');
  assert.equal(translateGiftName(DEFAULT_GIFTS, '', 'Cap'), 'Mũ lưỡi trai');

  // Fallback for unknown gift
  assert.equal(translateGiftName(DEFAULT_GIFTS, '999999', 'Mystery Gift'), 'Mystery Gift');
  assert.equal(translateGiftName(DEFAULT_GIFTS, '', ''), 'Quà tặng');

  // Coin fallback when TikTok omits diamondCount
  assert.equal(resolveGiftCoins(5901, 'TikTok Universe', 0), 44999);
  assert.equal(resolveGiftCoins('', 'Money Gun', 0), 500);
  assert.equal(resolveGiftCoins(5655, 'Rose', 5), 5);
  assert.equal(resolveGiftCoins('', 'Candy Cane', 0), 0);

  // Merge preserves custom user override while adding missing v3 entries
  const merged = mergeGiftsWithDefaults({ byId: { '5655': 'Hồng VIP' }, byName: { CustomGift: 'Quà riêng' } });
  assert.equal(merged.byId['5655'], 'Hồng VIP');
  assert.equal(merged.byId['5658'], 'Nước hoa');
  assert.equal(merged.byName.CustomGift, 'Quà riêng');
  assert.equal(merged.byName['Dragon Crown'], 'Vương miện rồng');
});

test('parseImportedGiftsJson supports both app format and TikTok v3/v4 format, and UnknownGiftTracker dedupes/prunes', () => {
  const fromV4 = parseImportedGiftsJson({
    by_id: { '9001': { en: 'Santa Hat', vi: 'Mũ Ông Già Noel', coins: 99 } },
    by_name: { 'Snowman': { gift_id: null, vi: 'Người tuyết' } },
    gifts: [{ gift_id: 9002, en: 'Bell', vi: 'Chuông Giáng sinh' }],
  });
  assert.equal(fromV4.byId['9001'], 'Mũ Ông Già Noel');
  assert.equal(fromV4.byId['9002'], 'Chuông Giáng sinh');
  assert.equal(fromV4.byName.Snowman, 'Người tuyết');
  assert.equal(fromV4.byName.Bell, 'Chuông Giáng sinh');

  const fromSimple = parseImportedGiftsJson({
    byId: { '7777': 'Quà test' },
    byName: { TestGift: 'Quà test' },
  });
  assert.equal(fromSimple.byId['7777'], 'Quà test');

  const tracker = new UnknownGiftTracker({ maxItems: 10 });
  tracker.record({ giftId: '9001', giftName: 'Santa Hat', coins: 99, user: 'An' });
  tracker.record({ giftId: '9001', giftName: 'Santa Hat', coins: 99, user: 'Bình' });
  tracker.record({ giftId: '9999', giftName: 'Mystery', coins: 10, user: 'Chi' });
  assert.equal(tracker.list().length, 2);
  assert.equal(tracker.list().find((i) => i.giftId === '9001')?.timesSeen, 2);
  assert.equal(isGiftTranslated(fromV4, '9001', 'Santa Hat'), true);
  assert.equal(tracker.pruneTranslated(fromV4), 1);
  assert.equal(tracker.list().length, 1);
});

test('ReconnectController uses capped exponential backoff and cancels on manual stop', () => {
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const rc = new ReconnectController({
    delaysMs: [5000, 10000, 20000],
    maxRetries: 3,
    scheduleFn: (fn, ms) => {
      const h = { fn, ms };
      scheduled.push(h);
      return h;
    },
    cancelFn: () => {},
  });

  let fired = 0;
  const r1 = rc.schedule(() => { fired += 1; });
  assert.equal(r1.scheduled, true);
  assert.equal(r1.delayMs, 5000);
  scheduled[0].fn();
  assert.equal(fired, 1);

  const r2 = rc.schedule(() => {});
  assert.equal(r2.delayMs, 10000);
  scheduled[1].fn();

  const r3 = rc.schedule(() => {});
  assert.equal(r3.delayMs, 20000);
  scheduled[2].fn();

  // Max retries reached
  assert.equal(rc.schedule(() => {}).reason, 'max_retries_reached');

  // Healthy connect resets attempts
  rc.onConnected();
  assert.equal(rc.attempts, 0);

  // Manual stop prevents reconnect
  rc.stop();
  assert.equal(rc.schedule(() => {}).reason, 'manual_stop');
});

test('SessionLeaderboard ranks top 3 by coins/VND and GiftSpeechBatcher merges rapid bursts', () => {
  const lb = new SessionLeaderboard({ vndPerCoin: 350 });
  lb.record({ userId: 'u1', user: 'An', coins: 20, count: 20, type: 'gift' });
  lb.record({ userId: 'u2', user: 'Bình', vnd: 70000, type: 'donate' }); // 200 coins
  lb.record({ userId: 'u3', user: 'Chi', coins: 50, count: 1, type: 'gift' });
  lb.record({ userId: 'u4', user: 'Dũng', coins: 5, count: 5, type: 'gift' });

  const top3 = lb.getTop(3);
  assert.deepEqual(top3.map((x) => x.user), ['Bình', 'Chi', 'An']);
  assert.equal(top3[0].coins, 200);
  assert.equal(lb.getSummary(3).totalCoins, 275);

  const flushed: Array<{ user: string; giftName: string; totalCount: number }> = [];
  const timers: Array<() => void> = [];
  const batcher = new GiftSpeechBatcher({
    windowMs: 3000,
    onFlush: (entry) => flushed.push(entry),
    scheduleFn: (fn) => { timers.push(fn); return timers.length - 1; },
    cancelFn: () => {},
  });

  batcher.push({ userId: 'u1', user: 'An', giftId: '5655', giftName: 'Hoa hồng', repeatCount: 1, diamondCount: 1 });
  batcher.push({ userId: 'u1', user: 'An', giftId: '5655', giftName: 'Hoa hồng', repeatCount: 4, diamondCount: 1 });
  assert.equal(flushed.length, 0);
  batcher.flushAll();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].totalCount, 5);
});

test('DiscordVoiceBot helpers enforce env token priority, Snowflake validation, source toggles, and FIFO cap', () => {
  assert.deepEqual(
    resolveDiscordToken({ envToken: 'env-tok', runtimeToken: 'web-tok' }),
    { token: 'env-tok', source: 'env', hasToken: true }
  );
  assert.deepEqual(
    resolveDiscordToken({ envToken: '', runtimeToken: 'web-tok' }),
    { token: 'web-tok', source: 'config', hasToken: true }
  );
  assert.deepEqual(
    resolveDiscordToken({ envToken: '', runtimeToken: '' }),
    { token: '', source: 'none', hasToken: false }
  );

  assert.equal(sanitizeDiscordChannelId('123456789012345678'), '123456789012345678');
  assert.equal(sanitizeDiscordChannelId('not-a-channel'), '');

  assert.equal(shouldForwardDiscordEvent({ enabled: false, sources: { donate: true, gift: true, comment: true }, eventType: 'donate' }), false);
  assert.equal(shouldForwardDiscordEvent({ enabled: true, sources: { donate: true, gift: true, comment: false }, eventType: 'donate' }), true);
  assert.equal(shouldForwardDiscordEvent({ enabled: true, sources: { donate: true, gift: true, comment: false }, eventType: 'gift' }), true);
  assert.equal(shouldForwardDiscordEvent({ enabled: true, sources: { donate: true, gift: true, comment: false }, eventType: 'comment' }), false);
  assert.equal(shouldForwardDiscordEvent({ enabled: true, sources: { donate: true, gift: true, comment: true }, eventType: 'chat' }), true);

  assert.equal(formatDiscordStatusLabel({ status: 'connected', channelName: 'Live Voice' }), 'Đang ở kênh Live Voice');
  assert.equal(formatDiscordStatusLabel({ status: 'offline' }), 'Offline');

  const q = new DiscordVoiceQueue(MAX_DISCORD_QUEUE);
  for (let i = 1; i <= MAX_DISCORD_QUEUE + 3; i += 1) {
    const res = q.enqueue({ type: 'donate', user: `U${i}`, text: `Msg ${i}` });
    assert.equal(res.enqueued, i <= MAX_DISCORD_QUEUE);
  }
  assert.equal(q.size(), MAX_DISCORD_QUEUE);
  assert.equal(q.dequeue()?.text, 'Msg 1');
  assert.equal(q.clear(), MAX_DISCORD_QUEUE - 1);
  assert.equal(q.size(), 0);
});

test('DiscordVoiceBotManager runs dynamic start/enqueue/skip/stop lifecycle and never exposes raw token in state', async () => {
  const events: Array<{ status: string }> = [];
  const played: string[] = [];
  let clientDestroyed = false;
  let connectionDestroyed = false;
  let playerStopCount = 0;

  const { EventEmitter } = await import('node:events');

  const fakePlayer = Object.assign(new EventEmitter(), {
    play(_resource: unknown) {
      played.push('played');
      setTimeout(() => fakePlayer.emit('idle'), 5);
    },
    stop() {
      playerStopCount += 1;
      fakePlayer.emit('idle');
    },
  });

  const fakeConnection = Object.assign(new EventEmitter(), {
    subscribe() {},
    destroy() { connectionDestroyed = true; },
  });

  const fakeClient = Object.assign(new EventEmitter(), {
    channels: {
      async fetch(id: string) {
        return {
          id,
          name: 'General Voice',
          isVoiceBased: () => true,
          guild: { id: '999888777666555444', name: 'Test Guild', voiceAdapterCreator: () => ({}) },
        };
      },
    },
    async login() {
      setImmediate(() => fakeClient.emit('clientReady'));
    },
    async destroy() {
      clientDestroyed = true;
    },
  });

  const bot = new DiscordVoiceBotManager({
    channelId: '123456789012345678',
    sources: { donate: true, gift: true, comment: false },
    getEnvToken: () => '',
    synthesizeAudio: async () => ({ audioParts: [Buffer.from('fake-mp3').toString('base64')], audioMime: 'audio/mpeg' }),
    onStatusChange: (s: { status: string }) => events.push({ status: s.status }),
    createClient: () => fakeClient,
    joinVoiceChannelFn: () => fakeConnection,
    createAudioPlayerFn: () => fakePlayer,
    createAudioResourceFn: () => ({ ok: true }),
    entersStateFn: async () => fakeConnection,
    ensureSodiumReady: async () => {},
  });

  // Update token via web config -> raw token must NEVER appear in getState()
  const cfgState = bot.updateConfig({ token: 'secret-discord-token-123' });
  assert.equal(cfgState.hasToken, true);
  assert.equal(cfgState.tokenSource, 'config');
  assert.equal(JSON.stringify(cfgState).includes('secret-discord-token-123'), false);

  await bot.start();
  const liveState = bot.getState();
  assert.equal(liveState.status, 'connected');
  assert.equal(liveState.channelName, 'General Voice');
  assert.equal(JSON.stringify(liveState).includes('secret-discord-token-123'), false);

  // Comment is unchecked so it must be ignored
  assert.equal(bot.enqueueSpeech({ type: 'comment', user: 'An', text: 'Alo' }).enqueued, false);
  // Donate + Gift are checked and play sequentially
  assert.equal(bot.enqueueSpeech({ type: 'donate', user: 'Bình', text: 'Donate 50k' }).enqueued, true);
  assert.equal(bot.enqueueSpeech({ type: 'gift', user: 'Chi', text: 'Tặng Hoa hồng' }).enqueued, true);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(played.length, 2);

  await bot.stop();
  assert.equal(bot.getState().status, 'offline');
  assert.equal(clientDestroyed, true);
  assert.equal(connectionDestroyed, true);
  assert.ok(playerStopCount >= 1);
  assert.ok(events.some((e) => e.status === 'connected'));
  assert.ok(events.some((e) => e.status === 'offline'));
});




