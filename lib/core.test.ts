import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWavBuffer, encodeTtsAudioPayload, pcmToWavBase64 } from './wav.js';
import { filterChatText, normalizeForFilter, removeVietnameseTones, sanitizeForSpeech } from './textFilter.js';
import {
  CooldownTracker,
  PrioritySpeechQueue,
  WelcomeBatcher,
  formatSpeechForEvent,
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
  buildVieNeuSpeechRequest,
  findVietnameseTtsModel,
  isAllowedVietnameseTtsVoice,
  isEligibleVietnameseTtsModel,
  synthesizeVieNeuSpeech,
} from './ttsModels.js';
import { splitTextReadChunks, synthesizeTextRead } from './textreadTts.js';
import {
  buildOpenAiSpeechRequest,
  splitOpenAiChunks,
  synthesizeOpenAiCompatible,
} from './openaiTts.js';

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
  assert.equal(sanitizeForSpeech('Xin chào 🔥 😀 @@@'), 'Xin chào');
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
  queue.enqueue({ type: 'reminder', text: 'Nhắc tương tác LIVE' });

  const order = [];
  while (queue.size() > 0) {
    order.push(queue.dequeue()?.text);
  }
  assert.deepEqual(order, ['Donate D', 'Quà C', 'Chat 2', 'Chat 3', 'Follow B', 'Chào A', 'Nhắc tương tác LIVE']);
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

test('encodeTtsAudioPayload detects MP3, WAV, and wraps raw PCM', () => {
  const mp3 = encodeTtsAudioPayload(Buffer.from([0x49, 0x44, 0x33, 0x04]), 'audio/mpeg');
  assert.equal(mp3.audioMime, 'audio/mpeg');
  assert.equal(mp3.wavBase64, null);
  assert.ok(mp3.audioBase64.length > 0);

  const wavBuf = buildWavBuffer(Buffer.from([0x01, 0x02, 0x03, 0x04]));
  const wav = encodeTtsAudioPayload(wavBuf, 'audio/wav');
  assert.equal(wav.audioMime, 'audio/wav');
  assert.equal(wav.wavBase64, wav.audioBase64);

  const pcm = encodeTtsAudioPayload(Buffer.from([0x01, 0x02, 0x03, 0x04]), '');
  assert.equal(pcm.audioMime, 'audio/wav');
  assert.equal(Buffer.from(pcm.audioBase64, 'base64').toString('ascii', 0, 4), 'RIFF');
});

test('VieNeu TTS catalog exposes Vietnamese voices and builds local API requests', () => {
  const ids = VIETNAMESE_TTS_MODELS.map((m) => m.id);
  assert.equal(DEFAULT_TTS_MODEL, 'vieneu-v3-turbo');
  assert.deepEqual(ids, [DEFAULT_TTS_MODEL]);
  assert.equal(findVietnameseTtsModel('fish-audio/s3-pro:free'), null);
  assert.ok(VIETNAMESE_TTS_MODELS.every(isEligibleVietnameseTtsModel));
  assert.ok(VIETNAMESE_TTS_MODELS.every((model) => model.languages.includes('vi')));
  assert.equal(VIETNAMESE_TTS_MODELS[0].voices.length, 23);
  assert.equal(isAllowedVietnameseTtsVoice(DEFAULT_TTS_MODEL, 'Minh Quân'), true);
  assert.equal(isAllowedVietnameseTtsVoice(DEFAULT_TTS_MODEL, 'not-a-voice'), false);

  assert.deepEqual(buildVieNeuSpeechRequest(DEFAULT_TTS_MODEL, '', 'Xin chào'), {
    model: DEFAULT_TTS_MODEL,
    input: 'Xin chào',
    voice: 'Minh Quân',
    response_format: 'wav',
  });
  assert.throws(() => buildVieNeuSpeechRequest('unknown', '', 'Xin chào'), /không được hỗ trợ/);
  assert.throws(() => buildVieNeuSpeechRequest(DEFAULT_TTS_MODEL, 'unknown', 'Xin chào'), /Voice VieNeu không hợp lệ/);
});

test('VieNeu synthesis sends one local-compatible request and returns audio', async () => {
  let request: ReturnType<typeof buildVieNeuSpeechRequest> | undefined;
  const result = await synthesizeVieNeuSpeech({
    modelId: DEFAULT_TTS_MODEL,
    voiceId: 'Mai Anh',
    text: 'Chào mừng bạn!',
    requestSpeech: async (body: ReturnType<typeof buildVieNeuSpeechRequest>) => {
      request = body;
      return { ok: true, buffer: Buffer.from([1, 2]), status: 200, contentType: 'audio/wav' };
    },
  });
  assert.equal(request?.model, DEFAULT_TTS_MODEL);
  assert.equal(request?.voice, 'Mai Anh');
  assert.equal(result.ok, true);
  assert.equal(result.usedVoice, 'Mai Anh');
  assert.deepEqual(result.buffer, Buffer.from([1, 2]));
});

test('OpenAI-compatible TTS builds speech requests and chunks by punctuation', () => {
  const text = 'Xin chào mọi người. Hôm nay live rất vui. '.repeat(20);
  const chunks = splitOpenAiChunks(text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => Array.from(chunk).length <= 300));
  assert.equal(buildOpenAiSpeechRequest({ text: 'Xin chào' }).model, DEFAULT_TTS_MODEL);
  assert.deepEqual(buildOpenAiSpeechRequest({
    text: 'Xin chào',
    voice: 'vi-VN-HoaiMyNeural',
    speed: 1.2,
    model: 'tts-1',
  }), {
    model: 'tts-1',
    input: 'Xin chào',
    voice: 'vi-VN-HoaiMyNeural',
    speed: 1.2,
    response_format: 'mp3',
  });
});

test('OpenAI-compatible synthesis sends Bearer auth and returns MP3 parts', async () => {
  let capturedAuthorization = '';
  const result = await synthesizeOpenAiCompatible({
    endpoint: 'http://tts-service.railway.internal:5050/v1/audio/speech',
    apiKey: 'test-secret',
    voice: 'vi-VN-HoaiMyNeural',
    speed: 1.2,
    model: 'tts-1',
    text: 'Xin chào.',
    timeoutMs: 5000,
    fetchImpl: async (_input: string | URL | Request, init?: RequestInit) => {
      capturedAuthorization = String(init?.headers && new Headers(init.headers).get('Authorization') || '');
      return new Response(Buffer.from('ID3'), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    },
  });
  assert.equal(capturedAuthorization, 'Bearer test-secret');
  assert.equal(result.audioMime, 'audio/mpeg');
  assert.equal(result.audioParts.length, 1);
});

test('TextRead free TTS splits long Vietnamese text into capped chunks and fetches MP3 audio', async () => {
  const requests: string[] = [];
  const result = await synthesizeTextRead('Xin chào các bạn, hôm nay thế nào?', {
    speaker: 'speaker2',
    fetchImpl: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.toString());
      if (url.pathname === '/tts/convert') {
        assert.ok(Array.from(url.searchParams.get('text') || '').length <= 16);
        assert.equal(url.searchParams.get('language'), 'vietnamese');
        assert.equal(url.searchParams.get('speaker'), 'speaker2');
        return new Response(JSON.stringify({
          code: 0,
          message: 'OK',
          audio: 'https://textreadtts.com/tts/cache/sample.mp3',
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(Buffer.from('ID3'), {
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    },
  });

  assert.ok(result.audioParts.length > 1);
  assert.equal(result.audioMime, 'audio/mpeg');
  assert.equal(Buffer.from(result.audioParts[0], 'base64').toString(), 'ID3');
  assert.equal(requests.length, result.audioParts.length * 2);
  assert.equal(splitTextReadChunks('Xin chào các bạn').length, 1);
});

test('TextRead free TTS rejects invalid voices and failed provider responses', async () => {
  await assert.rejects(
    synthesizeTextRead('Xin chào', { speaker: 'unknown' }),
    /không hợp lệ/
  );
  await assert.rejects(
    synthesizeTextRead('Xin chào', {
      fetchImpl: async () => new Response(JSON.stringify({
        code: 1,
        message: 'Text exceeds character limit.',
      }), { headers: { 'Content-Type': 'application/json' } }),
    }),
    /Text exceeds character limit/
  );
});

test('event emotion cues are limited to gifts, follows, and new members', () => {
  assert.equal(formatSpeechForEvent('gift', 'Cảm ơn đã tặng quà!'), 'Cảm ơn đã tặng quà! [cười]');
  assert.equal(formatSpeechForEvent('follow', 'Cảm ơn đã follow!'), 'Cảm ơn đã follow! [cười]');
  assert.equal(formatSpeechForEvent('member', 'Chào mừng vào phòng!'), 'Chào mừng vào phòng! [cười]');
  assert.equal(formatSpeechForEvent('chat', 'Xin chào'), 'Xin chào');
  assert.equal(formatSpeechForEvent('donate', 'Cảm ơn đã donate'), 'Cảm ơn đã donate');
  assert.equal(formatSpeechForEvent('gift', 'Đã có [cười] rồi'), 'Đã có [cười] rồi');
});
