import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SilenceWatchdog,
  isOverlayMessageValid,
  pushRecentChat,
  verifyTeleprompterKey,
} from './teleprompter.js';
import {
  buildFpsPromptContext,
  clampPromptWords,
  generateFpsTeleprompterLine,
} from './llmPrompt.js';
import { PrioritySpeechQueue, sanitizeForSpeech } from './priorityQueue.js';
import { splitGoogleTtsChunks, synthesizeGoogleTts } from './googleTts.js';
import {
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './tiktokPayload.js';

test('Teleprompter auth enforces TELEPROMPTER_KEY, chat buffer keeps 8 items, and overlay filters < 2 chars', () => {
  assert.equal(verifyTeleprompterKey('secret123', '').authorized, false);
  assert.equal(verifyTeleprompterKey('', 'secret123').authorized, false);
  assert.equal(verifyTeleprompterKey('wrong', 'secret123').authorized, false);
  assert.equal(verifyTeleprompterKey('secret123', 'secret123').authorized, true);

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

test('FPS LLM prompt clamps output under 25 words and supports Gemini and OpenRouter', async () => {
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

  const openRouterResult = await generateFpsTeleprompterLine({
    recentChats: [{ user: 'Huy', text: 'Peek mid đi bro' }],
    gameTopic: 'CS2',
    trigger: 'watchdog',
    llmProvider: 'openrouter',
    openrouterApiKey: 'or-test-key',
    fetchImpl: async () => new Response(
      JSON.stringify({
        choices: [{ message: { content: 'Round này smoke mid xong đẩy thẳng luôn nha Huy ơi!' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ),
  });
  assert.equal(openRouterResult.provider, 'openrouter');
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
  });
  assert.equal(extractViewerCount({ total: 142 }), 142);
});
