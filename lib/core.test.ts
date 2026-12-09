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
import { splitGoogleTtsChunks, synthesizeGoogleTts } from './googleTts.js';
import { splitSoundOfTextChunks, synthesizeSoundOfText } from './soundOfTextTts.js';
import {
  DEFAULT_PIPER_VOICE,
  PIPER_VOICES,
  isPiperAvailable,
  resolvePiperPaths,
  synthesizePiperLocal,
} from './piperTts.js';
import {
  describeTtsFallbackChain,
  normalizeTtsProvider,
  synthesizeWithFallback,
} from './ttsRouter.js';
import {
  buildOpenAiSpeechRequest,
  splitOpenAiChunks,
  synthesizeOpenAiCompatible,
} from './openaiTts.js';
import {
  deleteUploadedSfxFile,
  detectUploadedAudioType,
  extractMyInstantsMetadata,
  formatBytes,
  getServerStorageInfo,
  loadSoundEffectsStore,
  normalizeMyInstantsUrl,
  resolveMyInstantsSound,
  saveSoundEffectsStore,
  saveUploadedSfxFile,
} from './myinstants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

test('Priority queue orders events and retains every queued comment', () => {
  const queue = new PrioritySpeechQueue();
  queue.enqueue({ type: 'member', text: 'Chào A' });
  queue.enqueue({ type: 'follow', text: 'Follow B' });
  queue.enqueue({ type: 'chat', text: 'Chat 1' });
  queue.enqueue({ type: 'chat', text: 'Chat 2' });
  queue.enqueue({ type: 'chat', text: 'Chat 3' });
  queue.enqueue({ type: 'chat', text: 'Chat 4' });

  queue.enqueue({ type: 'gift', text: 'Quà C' });
  queue.enqueue({ type: 'donate', text: 'Donate D' });
  queue.enqueue({ type: 'reminder', text: 'Nhắc tương tác LIVE' });

  const order = [];
  while (queue.size() > 0) {
    order.push(queue.dequeue()?.text);
  }
  assert.deepEqual(order, ['Donate D', 'Quà C', 'Chat 1', 'Chat 2', 'Chat 3', 'Chat 4', 'Follow B', 'Chào A', 'Nhắc tương tác LIVE']);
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

test('event speech formatting removes emotion cues', () => {
  assert.equal(formatSpeechForEvent('gift', 'Cảm ơn đã tặng quà!'), 'Cảm ơn đã tặng quà!');
  assert.equal(formatSpeechForEvent('follow', 'Cảm ơn đã follow!'), 'Cảm ơn đã follow!');
  assert.equal(formatSpeechForEvent('member', 'Chào mừng vào phòng!'), 'Chào mừng vào phòng!');
  assert.equal(formatSpeechForEvent('chat', 'Xin chào'), 'Xin chào');
  assert.equal(formatSpeechForEvent('donate', 'Cảm ơn đã donate'), 'Cảm ơn đã donate');
  assert.equal(formatSpeechForEvent('gift', 'Đã có [cười] rồi'), 'Đã có rồi');
});

test('MyInstants URL validator enforces myinstants.com domain and supported paths', () => {
  const page = normalizeMyInstantsUrl('http://www.myinstants.com/en/instant/10-diem-64132/#top');
  assert.equal(page.url, 'https://www.myinstants.com/en/instant/10-diem-64132/');
  assert.equal(page.isInstantPage, true);
  assert.equal(page.isDirectAudio, false);

  const bareHost = normalizeMyInstantsUrl('myinstants.com/media/sounds/10-diem.mp3');
  assert.equal(bareHost.url, 'https://myinstants.com/media/sounds/10-diem.mp3');
  assert.equal(bareHost.isDirectAudio, true);

  assert.throws(() => normalizeMyInstantsUrl('https://evil.example.com/instant/test'), /myinstants\.com/);
  assert.throws(() => normalizeMyInstantsUrl('http://127.0.0.1:3000/instant/test'), /myinstants\.com/);
  assert.throws(() => normalizeMyInstantsUrl('https://www.myinstants.com/en/index/vn/'), /instant/);
});

test('MyInstants HTML extractor selects primary instant sound instead of related buttons', () => {
  const sampleHtml = `
    <meta property="og:title" content="10 điểm - Sound Button"/>
    <meta property="og:audio" content="https://www.myinstants.com/media/sounds/10-diem.mp3"/>
    <h1 id="instant-page-title">10 điểm &amp; hay</h1>
    <button id="instant-page-button-element" data-url="/media/sounds/10-diem.mp3" onclick="play('/media/sounds/10-diem.mp3', 'loader-', '10-diem-64132')"></button>
    <button class="small-button" onclick="play('/media/sounds/other-sound.mp3', 'loader-1', 'other')"></button>
  `;
  const extracted = extractMyInstantsMetadata(sampleHtml, 'https://www.myinstants.com/en/instant/10-diem-64132/');
  assert.equal(extracted.title, '10 điểm & hay');
  assert.equal(extracted.mp3Url, 'https://www.myinstants.com/media/sounds/10-diem.mp3');

  // Fallback when og:audio is absent and only preloadAudioUrl / og:title is present
  const fallbackHtml = `
    <meta property="og:title" content="Vine Boom - Instant Sound Button | MyInstants"/>
    <script>var preloadAudioUrl='/media/sounds/vine-boom.mp3';</script>
  `;
  const extractedFallback = extractMyInstantsMetadata(fallbackHtml, 'https://www.myinstants.com/en/instant/vine-boom/');
  assert.equal(extractedFallback.title, 'Vine Boom');
  assert.equal(extractedFallback.mp3Url, 'https://www.myinstants.com/media/sounds/vine-boom.mp3');
});

test('resolveMyInstantsSound fetches page + mp3 bytes and saves cleanly to store', async () => {
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x01]);
  const resolved = await resolveMyInstantsSound({
    url: 'https://www.myinstants.com/en/instant/10-diem-64132/',
    volume: 1.2,
    fetchImpl: async (input: string | URL | Request) => {
      const target = String(input);
      if (target.endsWith('/instant/10-diem-64132/')) {
        return new Response(
          '<h1 id="instant-page-title">10 điểm</h1><meta property="og:audio" content="https://www.myinstants.com/media/sounds/10-diem.mp3"/>',
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (target === 'https://www.myinstants.com/media/sounds/10-diem.mp3') {
        return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return new Response('Not found', { status: 404 });
    },
  });

  assert.equal(resolved.item.name, '10 điểm');
  assert.equal(resolved.item.volume, 1.2);
  assert.equal(resolved.item.mp3Url, 'https://www.myinstants.com/media/sounds/10-diem.mp3');
  assert.deepEqual(resolved.buffer, fakeMp3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfx-store-'));
  const storePath = path.join(tmpDir, 'sound_effects.json');
  try {
    saveSoundEffectsStore(storePath, [resolved.item]);
    const loaded = loadSoundEffectsStore(storePath);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, '10 điểm');
    assert.equal(loaded[0].id, resolved.item.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MP3/WAV upload validates signatures, checks free disk space, persists, and cleans up', () => {
  const wavBuffer = buildWavBuffer(Buffer.from([0x01, 0x02, 0x03, 0x04]));
  assert.deepEqual(detectUploadedAudioType({ fileName: 'boom.wav', buffer: wavBuffer }), {
    ext: 'wav',
    contentType: 'audio/wav',
  });

  const mp3Buffer = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x01]);
  assert.deepEqual(detectUploadedAudioType({ fileName: 'clap.mp3', buffer: mp3Buffer }), {
    ext: 'mp3',
    contentType: 'audio/mpeg',
  });

  assert.throws(
    () => detectUploadedAudioType({ fileName: 'fake.mp3', buffer: Buffer.from('not audio data') }),
    /mp3 hoặc \.wav/
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfx-upload-'));
  const uploadsDir = path.join(tmpDir, 'sfx_uploads');
  const storePath = path.join(tmpDir, 'sound_effects.json');
  try {
    // Reject upload when disk free space is below reserve
    assert.throws(
      () =>
        saveUploadedSfxFile({
          uploadsDir,
          buffer: wavBuffer,
          originalFileName: 'boom.wav',
          statfsFn: (() => ({ type: 0, bsize: 4096, blocks: 10000, bfree: 100, bavail: 100, files: 1000, ffree: 900 })) as unknown as typeof fs.statfsSync,
          minFreeBytes: 20 * 1024 * 1024,
        }),
      /Dung lượng trống máy chủ không đủ/
    );

    const mockStatfs = (() => ({ type: 0, bsize: 4096, blocks: 100000, bfree: 50000, bavail: 50000, files: 1000, ffree: 900 })) as unknown as typeof fs.statfsSync;
    const saved = saveUploadedSfxFile({
      uploadsDir,
      buffer: wavBuffer,
      originalFileName: 'tieng_vo_tay.wav',
      volume: 1.1,
      statfsFn: mockStatfs,
    });
    assert.equal(saved.item.sourceType, 'upload');
    assert.equal(saved.item.name, 'tieng vo tay');
    assert.equal(saved.item.contentType, 'audio/wav');
    assert.equal(saved.storage.sfxFileCount, 1);
    assert.equal(saved.storage.sfxUsedBytes, wavBuffer.length);
    assert.ok(formatBytes(saved.storage.freeBytes).includes('MB'));

    saveSoundEffectsStore(storePath, [saved.item]);
    const reloaded = loadSoundEffectsStore(storePath);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].sourceType, 'upload');
    assert.equal(reloaded[0].localFile, saved.item.localFile);

    assert.equal(deleteUploadedSfxFile(uploadsDir, saved.item), true);
    const afterDelete = getServerStorageInfo(uploadsDir, { statfsFn: mockStatfs });
    assert.equal(afterDelete.sfxFileCount, 0);
    assert.equal(afterDelete.sfxUsedBytes, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Google TTS keeps normal sentences continuous, splits at punctuation, and falls back gtx -> tw-ob', async () => {
  const shortSentence = 'Cảm ơn Minh Anh đã tặng 3 Hoa hồng cho kênh hôm nay!';
  assert.deepEqual(splitGoogleTtsChunks(shortSentence), [shortSentence]);

  const longSentence = `${'Chào mừng bạn mới ghé xem live hôm nay nhé. '.repeat(6)}`;
  const longChunks = splitGoogleTtsChunks(longSentence);
  assert.ok(longChunks.length > 1);
  assert.ok(longChunks.every((c) => c.length <= 180));

  const seenClients: string[] = [];
  const res = await synthesizeGoogleTts('Xin chào các bạn.', {
    fetchImpl: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const client = url.searchParams.get('client') || '';
      seenClients.push(client);
      if (client === 'gtx') {
        return new Response('rate limited', { status: 429 });
      }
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

test('TextReadTTS retries transient Server Error once per chunk', async () => {
  let convertCalls = 0;
  const res = await synthesizeTextRead('Xin chào', {
    fetchImpl: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/tts/convert') {
        convertCalls += 1;
        if (convertCalls === 1) {
          return new Response(JSON.stringify({ code: 1, message: 'Server Error' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          code: 0,
          audio: 'https://textreadtts.com/tts/cache/retry.mp3',
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(Buffer.from('ID3'), {
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    },
  });
  assert.equal(convertCalls, 2);
  assert.equal(res.audioParts.length, 1);
});

test('TTS fallback router resolves providers automatically before browser fallback', async () => {
  assert.equal(normalizeTtsProvider('unknown'), 'google');
  assert.equal(normalizeTtsProvider('vieneu'), 'openai');
  assert.ok(describeTtsFallbackChain('google').includes('Edge Neural'));

  const openaiFallback = await synthesizeWithFallback({
    provider: 'openai',
    text: 'Xin chào',
    handlers: {
      openai: async () => { throw new Error('TTS_ENDPOINT chưa được cấu hình.'); },
      google: async () => ({ audioParts: ['SUQz'], audioMime: 'audio/mpeg' }),
      edge: async () => ({ audioParts: ['EDGE'], audioMime: 'audio/mpeg' }),
      textread: async () => ({ audioParts: ['TR'], audioMime: 'audio/mpeg' }),
    },
  });
  assert.equal(openaiFallback.ttsMode, 'google-fallback');
  assert.equal(openaiFallback.usedProvider, 'google');
  assert.equal(openaiFallback.errorReason, null);
  assert.ok(openaiFallback.fallbackNotice?.includes('Google TTS'));

  const allFailed = await synthesizeWithFallback({
    provider: 'google',
    text: 'Xin chào',
    handlers: {
      google: async () => { throw new Error('g error'); },
      edge: async () => { throw new Error('e error'); },
      textread: async () => { throw new Error('t error'); },
    },
  });
  assert.equal(allFailed.ttsMode, 'browser-fallback');
  assert.equal(allFailed.audioParts, null);
  assert.ok(allFailed.errorReason?.includes('g error'));

  assert.equal(normalizeTtsProvider('sot'), 'soundoftext');
  assert.equal(normalizeTtsProvider('local'), 'piper');
  assert.ok(describeTtsFallbackChain('google').includes('Piper Local'));
});

test('SoundOfText TTS creates job, polls Done location, and returns continuous MP3 parts', async () => {
  const shortSentence = 'Cảm ơn Bảo Ngọc đã ủng hộ kênh hôm nay!';
  assert.deepEqual(splitSoundOfTextChunks(shortSentence), [shortSentence]);

  let pollCount = 0;
  const res = await synthesizeSoundOfText(shortSentence, {
    pollDelayMs: 0,
    fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      if (target === 'https://api.soundoftext.com/sounds' && init?.method === 'POST') {
        return new Response(JSON.stringify({ success: true, id: 'job-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (target === 'https://api.soundoftext.com/sounds/job-123') {
        pollCount += 1;
        return new Response(
          JSON.stringify(
            pollCount === 1
              ? { status: 'Pending' }
              : { status: 'Done', location: 'https://files.soundoftext.com/job-123.mp3' }
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (target === 'https://files.soundoftext.com/job-123.mp3') {
        return new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });

  assert.equal(pollCount, 2);
  assert.equal(res.audioMime, 'audio/mpeg');
  assert.equal(res.audioParts.length, 1);
});

test('Piper Local TTS wraps local PCM into valid WAV and checks binary/model availability', async () => {
  assert.ok(PIPER_VOICES.length >= 2);
  const resolved = resolvePiperPaths(DEFAULT_PIPER_VOICE, '/tmp/tts_mock');
  assert.ok(resolved.binaryPath.endsWith(path.join('piper', 'piper')));
  assert.equal(isPiperAvailable(DEFAULT_PIPER_VOICE, { existsFn: () => false }), false);

  const mockRes = await synthesizePiperLocal({
    text: 'Xin chào các bạn đang xem live!',
    voice: DEFAULT_PIPER_VOICE,
    speed: 1.25,
    existsFn: () => true,
    execFileFn: ((_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: Buffer) => void) => {
      assert.ok(args.includes('--length_scale'));
      assert.ok(args.includes('0.8'));
      cb(null, Buffer.from([0x01, 0x02, 0x03, 0x04]));
      return { stdin: { write: () => {}, end: () => {} } };
    }) as unknown as typeof import('node:child_process').execFile,
  });

  assert.equal(mockRes.audioMime, 'audio/wav');
  assert.equal(mockRes.audioParts.length, 1);
  const wavBytes = Buffer.from(mockRes.audioParts[0], 'base64');
  assert.equal(wavBytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wavBytes.toString('ascii', 8, 12), 'WAVE');
});


