import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWavBuffer, encodeOpenRouterAudioPayload, pcmToWavBase64 } from './wav.js';
import { filterChatText, normalizeForFilter, removeVietnameseTones } from './textFilter.js';
import {
  CooldownTracker,
  PrioritySpeechQueue,
  WelcomeBatcher,
  formatVnd,
  formatWelcomeMessage,
  translateGiftName,
} from './priorityQueue.js';
import { maskSecret, verifyWebhookRequest } from './auth.js';
import {
  extractTikTokComment,
  extractTikTokGift,
  extractTikTokUser,
  extractViewerCount,
} from './tiktokPayload.js';
import {
  DEFAULT_TTS_MODEL,
  VIETNAMESE_TTS_MODELS,
  buildOpenRouterSpeechRequest,
  getVietnameseFallbackModels,
  synthesizeWithModelFallback,
} from './ttsModels.js';

test('WAV builder prepends valid 44-byte RIFF/WAVE header to PCM data', () => {
  const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const wav = buildWavBuffer(pcm, 44100, 1, 16);

  assert.equal(wav.length, 48);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 40);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt32LE(28), 88200);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 4);
  assert.deepEqual(wav.subarray(44), pcm);

  // Idempotent when RIFF header already exists
  const doubleWrapped = buildWavBuffer(wav);
  assert.equal(doubleWrapped.length, 48);
  assert.equal(pcmToWavBase64(pcm), wav.toString('base64'));
});

test('Vietnamese text filter removes tones, collapses repeats, and supports skip/mask', () => {
  assert.equal(removeVietnameseTones('Chào mừng Đặng Quang'), 'chao mung dang quang');
  assert.equal(normalizeForFilter('đmmm quáaaaa').collapsed, 'dm qua');

  const skipped = filterChatText('nói bậy d.m.m quá', ['dm'], 'skip');
  assert.equal(skipped.allowed, false);
  assert.equal(skipped.reason, 'banned_word');

  const masked = filterChatText('nói chuyện dm lịch sự', ['dm'], 'mask');
  assert.equal(masked.allowed, true);
  assert.equal(masked.reason, 'masked');
  assert.ok(masked.filteredText.includes('***'));

  const clean = filterChatText('Hôm nay stream vui quá https://example.com', ['dm'], 'skip');
  assert.equal(clean.allowed, true);
  assert.equal(clean.filteredText, 'Hôm nay stream vui quá');
});

test('Priority queue orders Donate > Gift > Chat > Follow > Member and caps chat queue', () => {
  const queue = new PrioritySpeechQueue(2);
  queue.enqueue({ type: 'member', text: 'Chào A' });
  queue.enqueue({ type: 'follow', text: 'Follow B' });
  queue.enqueue({ type: 'chat', text: 'Chat 1' });
  queue.enqueue({ type: 'chat', text: 'Chat 2' });
  const overflow = queue.enqueue({ type: 'chat', text: 'Chat 3' });
  assert.equal(overflow.droppedChatCount, 1);

  queue.enqueue({ type: 'gift', text: 'Quà C' });
  queue.enqueue({ type: 'donate', text: 'Donate D' });

  const order = [];
  while (queue.size() > 0) {
    order.push(queue.dequeue()?.text);
  }
  assert.deepEqual(order, ['Donate D', 'Quà C', 'Chat 2', 'Chat 3', 'Follow B', 'Chào A']);
});

test('Gift translator, VND formatter, cooldowns, and welcome batcher work accurately', () => {
  const dict = {
    byId: { '5655': 'Hoa hồng' },
    byName: { Rose: 'Hoa hồng', 'Money Gun': 'Súng bắn tiền' },
  };
  assert.equal(translateGiftName(dict, 5655, 'Rose'), 'Hoa hồng');
  assert.equal(translateGiftName(dict, 9999, 'money gun'), 'Súng bắn tiền');
  assert.equal(translateGiftName(dict, 9999, 'Mystery Box'), 'Mystery Box');
  assert.equal(formatVnd(50000), '50.000 đồng');

  const cooldown = new CooldownTracker();
  assert.equal(cooldown.canTrigger('userA', 5000, 1000), true);
  assert.equal(cooldown.canTrigger('userA', 5000, 3000), false);
  assert.equal(cooldown.canTrigger('userA', 5000, 7000), true);

  const batches: string[] = [];
  const batcher = new WelcomeBatcher({
    batchMs: 5000,
    maxBatch: 3,
    onFlush: ({ text }: { text: string }) => batches.push(text),
  });
  batcher.add('Lan');
  batcher.add('Minh');
  batcher.add('Huy');
  assert.equal(batches.length, 1);
  assert.equal(batches[0], formatWelcomeMessage(['Lan', 'Minh', 'Huy']));
  batcher.clear();
});

test('Webhook verification accepts when WEBHOOK_SECRET is empty and enforces match when set', () => {
  assert.equal(verifyWebhookRequest('', ''), true);
  assert.equal(verifyWebhookRequest('anything', ''), true);
  assert.equal(verifyWebhookRequest('wh-123', 'wh-123'), true);
  assert.equal(verifyWebhookRequest('wh-bad', 'wh-123'), false);
  assert.equal(verifyWebhookRequest('', 'wh-123'), false);

  assert.equal(maskSecret('sk-or-v1-abcdef1234567890'), 'sk-or-...7890');
  assert.equal(maskSecret(''), '');
});

test('TikTok payload extractors handle both v2 protobuf (content/displayId/gift) and v1 legacy fields', () => {
  const v2Chat = {
    content: 'Xin chào mọi người!',
    user: { id: '712345', displayId: 'minh_anh', nickname: 'Minh Anh' },
  };
  assert.equal(extractTikTokComment(v2Chat), 'Xin chào mọi người!');
  assert.deepEqual(extractTikTokUser(v2Chat), {
    uniqueId: 'minh_anh',
    nickname: 'Minh Anh',
    userId: '712345',
  });

  const v1Chat = {
    comment: 'Bình luận v1',
    uniqueId: 'user_v1',
    nickname: 'Bạn V1',
    userId: '9988',
  };
  assert.equal(extractTikTokComment(v1Chat), 'Bình luận v1');
  assert.deepEqual(extractTikTokUser(v1Chat), {
    uniqueId: 'user_v1',
    nickname: 'Bạn V1',
    userId: '9988',
  });

  const v2Gift = {
    giftId: '5655',
    repeatCount: 5,
    repeatEnd: 1,
    gift: { id: '5655', name: 'Rose', type: 1 },
  };
  assert.deepEqual(extractTikTokGift(v2Gift), {
    giftId: '5655',
    giftName: 'Rose',
    giftType: 1,
    repeatCount: 5,
    repeatEnd: true,
  });

  assert.equal(extractViewerCount({ total: '245' }), 245);
  assert.equal(extractViewerCount({ viewerCount: 120 }), 120);
});

test('encodeOpenRouterAudioPayload detects MP3, WAV, and wraps raw PCM', () => {
  const mp3 = encodeOpenRouterAudioPayload(Buffer.from([0x49, 0x44, 0x33, 0x04]), 'audio/mpeg');
  assert.equal(mp3.audioMime, 'audio/mpeg');
  assert.equal(mp3.wavBase64, null);
  assert.ok(mp3.audioBase64.length > 0);

  const wavBuf = buildWavBuffer(Buffer.from([0x01, 0x02, 0x03, 0x04]));
  const wav = encodeOpenRouterAudioPayload(wavBuf, 'audio/wav');
  assert.equal(wav.audioMime, 'audio/wav');
  assert.equal(wav.wavBase64, wav.audioBase64);

  const pcm = encodeOpenRouterAudioPayload(Buffer.from([0x01, 0x02, 0x03, 0x04]), '');
  assert.equal(pcm.audioMime, 'audio/wav');
  assert.equal(Buffer.from(pcm.audioBase64, 'base64').toString('ascii', 0, 4), 'RIFF');
});

test('Vietnamese TTS model catalog excludes unsupported models and builds valid requests', () => {
  const ids = VIETNAMESE_TTS_MODELS.map((m) => m.id);
  assert.equal(DEFAULT_TTS_MODEL, 'fish-audio/s3-pro:free');
  assert.ok(ids.includes('fish-audio/s3-pro:free'));
  assert.ok(ids.includes('microsoft/mai-voice-2.1-flash'));
  assert.ok(ids.includes('google/gemini-2.5-flash-tts'));
  assert.ok(ids.includes('elevenlabs/eleven-flash-v2.5'));
  assert.ok(ids.includes('minimax/speech-2.8-turbo'));

  for (const banned of [
    'heygen/heygen-voice-1-turbo:free',
    'elevenlabs/eleven-turbo-v2',
    'elevenlabs/eleven-flash-v2',
    'sesame/csm-1b',
    'hexgrad/kokoro-82m',
  ]) {
    assert.ok(!ids.includes(banned), `Expected ${banned} to be excluded`);
  }

  const fishReq = buildOpenRouterSpeechRequest('fish-audio/s3-pro:free', '', 'Xin chào');
  assert.deepEqual(fishReq, {
    model: 'fish-audio/s3-pro:free',
    input: 'Xin chào',
    response_format: 'mp3',
  });

  const geminiReq = buildOpenRouterSpeechRequest('google/gemini-2.5-flash-tts', '', 'Xin chào');
  assert.deepEqual(geminiReq, {
    model: 'google/gemini-2.5-flash-tts',
    input: 'Xin chào',
    response_format: 'wav',
    voice: 'Kore',
  });

  const maiReq = buildOpenRouterSpeechRequest(
    'microsoft/mai-voice-2.1-flash',
    'vi-VN-Grant:MAI-Voice-2.1-Flash',
    'Xin chào'
  );
  assert.deepEqual(maiReq, {
    model: 'microsoft/mai-voice-2.1-flash',
    input: 'Xin chào',
    response_format: 'mp3',
    voice: 'vi-VN-Grant:MAI-Voice-2.1-Flash',
  });
});

test('synthesizeWithModelFallback switches Vietnamese models automatically on HTTP 429', async () => {
  const fallbacks = getVietnameseFallbackModels('fish-audio/s3-pro:free', 4);
  assert.equal(fallbacks[0], 'microsoft/mai-voice-2.1-flash');
  assert.equal(fallbacks[1], 'google/gemini-2.5-flash-tts');

  // Case 1: primary hits 429, 2nd candidate (MAI-Voice) also hits 429, 3rd (Gemini) succeeds
  const calls: Array<{ model: string; response_format: string; voice?: string }> = [];
  const res = await synthesizeWithModelFallback({
    modelId: 'fish-audio/s3-pro:free',
    voiceId: '',
    text: 'Cảm ơn bạn đã tặng quà!',
    autoSwitchOn429: true,
    requestSpeech: async (body: { model: string; response_format: string; voice?: string }) => {
      calls.push({ model: body.model, response_format: body.response_format, voice: body.voice });
      if (body.model === 'fish-audio/s3-pro:free' || body.model === 'microsoft/mai-voice-2.1-flash') {
        return { ok: false, status: 429, error: 'Rate limit exceeded' };
      }
      return {
        ok: true,
        status: 200,
        buffer: Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00]),
        contentType: 'audio/wav',
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.switchedFrom, 'fish-audio/s3-pro:free');
  assert.equal(res.usedModel, 'google/gemini-2.5-flash-tts');
  assert.equal(res.usedVoice, 'Kore');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].voice, 'vi-VN-Harper:MAI-Voice-2.1-Flash');
  assert.equal(calls[2].response_format, 'wav');

  // Case 2: autoSwitchOn429=false stays on primary model and returns failure
  const disabledCalls: string[] = [];
  const disabledRes = await synthesizeWithModelFallback({
    modelId: 'fish-audio/s3-pro:free',
    voiceId: '',
    text: 'Test',
    autoSwitchOn429: false,
    requestSpeech: async (body: { model: string }) => {
      disabledCalls.push(body.model);
      return { ok: false, status: 429, error: 'Rate limit exceeded' };
    },
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledCalls.length, 1);

  // Case 3: HTTP 401 fails immediately without retrying other models
  const authCalls: string[] = [];
  const authRes = await synthesizeWithModelFallback({
    modelId: 'fish-audio/s3-pro:free',
    voiceId: '',
    text: 'Test',
    autoSwitchOn429: true,
    requestSpeech: async (body: { model: string }) => {
      authCalls.push(body.model);
      return { ok: false, status: 401, error: 'Invalid API key' };
    },
  });
  assert.equal(authRes.ok, false);
  assert.equal(authCalls.length, 1);
});
