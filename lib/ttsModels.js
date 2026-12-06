/**
 * Verified OpenRouter Text-to-Speech models that support Vietnamese (`vi`).
 * Excludes English-only models (e.g. Eleven Turbo/Flash v2, Sesame CSM, Orpheus, Kokoro)
 * and legacy HeyGen models.
 */

export const DEFAULT_TTS_MODEL = 'fish-audio/s3-pro:free';

export const VIETNAMESE_TTS_MODELS = [
  {
    id: 'fish-audio/s3-pro:free',
    label: 'Fish Audio S3 Pro (Free · Hỗ trợ tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: '',
    allowCustomVoice: true,
    voices: [
      { value: '', label: 'Mặc định (Fish Audio S3 Pro)' },
    ],
  },
  {
    id: 'fish-audio/s2.1-pro',
    label: 'Fish Audio S2.1 Pro (Đa ngôn ngữ · Tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: '',
    allowCustomVoice: true,
    voices: [
      { value: '', label: 'Mặc định (Fish Audio S2.1 Pro)' },
    ],
  },
  {
    id: 'fish-audio/s2-pro',
    label: 'Fish Audio S2 Pro (Đa ngôn ngữ · Tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: '',
    allowCustomVoice: true,
    voices: [
      { value: '', label: 'Mặc định (Fish Audio S2 Pro)' },
    ],
  },
  {
    id: 'microsoft/mai-voice-2.1-flash',
    label: 'Microsoft MAI-Voice 2.1 Flash (Giọng vi-VN · Độ trễ thấp)',
    responseFormat: 'mp3',
    defaultVoice: 'vi-VN-Harper:MAI-Voice-2.1-Flash',
    allowCustomVoice: false,
    voices: [
      { value: 'vi-VN-Harper:MAI-Voice-2.1-Flash', label: 'Nữ tiếng Việt (vi-VN Harper)' },
      { value: 'vi-VN-Grant:MAI-Voice-2.1-Flash', label: 'Nam tiếng Việt (vi-VN Grant)' },
    ],
  },
  {
    id: 'microsoft/mai-voice-2.1',
    label: 'Microsoft MAI-Voice 2.1 (Giọng vi-VN · Chất lượng cao)',
    responseFormat: 'mp3',
    defaultVoice: 'vi-VN-Harper:MAI-Voice-2.1',
    allowCustomVoice: false,
    voices: [
      { value: 'vi-VN-Harper:MAI-Voice-2.1', label: 'Nữ tiếng Việt (vi-VN Harper)' },
      { value: 'vi-VN-Grant:MAI-Voice-2.1', label: 'Nam tiếng Việt (vi-VN Grant)' },
    ],
  },
  {
    id: 'google/gemini-2.5-flash-tts',
    label: 'Google Gemini 2.5 Flash TTS (Hỗ trợ tiếng Việt)',
    responseFormat: 'wav',
    defaultVoice: 'Kore',
    allowCustomVoice: false,
    voices: [
      { value: 'Kore', label: 'Kore (Nữ rõ ràng)' },
      { value: 'Aoede', label: 'Aoede (Nữ nhẹ nhàng)' },
      { value: 'Zephyr', label: 'Zephyr (Trẻ trung)' },
      { value: 'Puck', label: 'Puck (Nam năng động)' },
      { value: 'Charon', label: 'Charon (Nam trầm)' },
      { value: 'Fenrir', label: 'Fenrir (Nam mạnh mẽ)' },
    ],
  },
  {
    id: 'google/gemini-3.8-flash-lite-tts',
    label: 'Google Gemini 3.8 Flash Lite TTS (Nhanh · Tiếng Việt)',
    responseFormat: 'wav',
    defaultVoice: 'Kore',
    allowCustomVoice: false,
    voices: [
      { value: 'Kore', label: 'Kore (Nữ rõ ràng)' },
      { value: 'Aoede', label: 'Aoede (Nữ nhẹ nhàng)' },
      { value: 'Zephyr', label: 'Zephyr (Trẻ trung)' },
      { value: 'Puck', label: 'Puck (Nam năng động)' },
      { value: 'Charon', label: 'Charon (Nam trầm)' },
    ],
  },
  {
    id: 'google/gemini-3.8-flash-tts',
    label: 'Google Gemini 3.8 Flash TTS (Tự nhiên · Tiếng Việt)',
    responseFormat: 'wav',
    defaultVoice: 'Kore',
    allowCustomVoice: false,
    voices: [
      { value: 'Kore', label: 'Kore (Nữ rõ ràng)' },
      { value: 'Aoede', label: 'Aoede (Nữ nhẹ nhàng)' },
      { value: 'Zephyr', label: 'Zephyr (Trẻ trung)' },
      { value: 'Puck', label: 'Puck (Nam năng động)' },
      { value: 'Charon', label: 'Charon (Nam trầm)' },
    ],
  },
  {
    id: 'elevenlabs/eleven-flash-v2.5',
    label: 'ElevenLabs Flash v2.5 (Siêu nhanh · 32 ngôn ngữ gồm tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: 'sarah',
    allowCustomVoice: true,
    voices: [
      { value: 'sarah', label: 'sarah' },
      { value: 'alice', label: 'alice' },
      { value: 'bella', label: 'bella' },
      { value: 'jessica', label: 'jessica' },
      { value: 'laura', label: 'laura' },
      { value: 'lily', label: 'lily' },
      { value: 'matilda', label: 'matilda' },
      { value: 'adam', label: 'adam' },
      { value: 'george', label: 'george' },
      { value: 'liam', label: 'liam' },
    ],
  },
  {
    id: 'elevenlabs/eleven-v4-turbo',
    label: 'ElevenLabs v4 Turbo (90+ ngôn ngữ gồm tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: 'sarah',
    allowCustomVoice: true,
    voices: [
      { value: 'sarah', label: 'sarah' },
      { value: 'alice', label: 'alice' },
      { value: 'bella', label: 'bella' },
      { value: 'jessica', label: 'jessica' },
      { value: 'adam', label: 'adam' },
      { value: 'george', label: 'george' },
      { value: 'liam', label: 'liam' },
    ],
  },
  {
    id: 'elevenlabs/eleven-v3',
    label: 'ElevenLabs v3 (Biểu cảm · 70+ ngôn ngữ gồm tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: 'sarah',
    allowCustomVoice: true,
    voices: [
      { value: 'sarah', label: 'sarah' },
      { value: 'alice', label: 'alice' },
      { value: 'bella', label: 'bella' },
      { value: 'adam', label: 'adam' },
      { value: 'george', label: 'george' },
    ],
  },
  {
    id: 'minimax/speech-2.8-turbo',
    label: 'MiniMax Speech 2.8 Turbo (40+ ngôn ngữ gồm tiếng Việt)',
    responseFormat: 'mp3',
    defaultVoice: 'English_expressive_narrator',
    allowCustomVoice: true,
    voices: [
      { value: 'English_expressive_narrator', label: 'Expressive Narrator' },
      { value: 'English_radiant_girl', label: 'Radiant Girl' },
      { value: 'English_CalmWoman', label: 'Calm Woman' },
      { value: 'English_Gentle-voiced_man', label: 'Gentle Man' },
      { value: 'English_FriendlyPerson', label: 'Friendly Person' },
    ],
  },
];

export function findVietnameseTtsModel(modelId) {
  const clean = String(modelId || '').trim();
  return VIETNAMESE_TTS_MODELS.find((m) => m.id === clean) || null;
}

/**
 * Builds the exact OpenRouter `/api/v1/audio/speech` JSON payload
 * using each model's supported `response_format` and `voice` rules.
 */
export function buildOpenRouterSpeechRequest(modelId, voiceId, text) {
  const cleanModel = String(modelId || '').trim() || DEFAULT_TTS_MODEL;
  const spec = findVietnameseTtsModel(cleanModel);
  const cleanVoice = String(voiceId || '').trim();

  const isGemini = cleanModel.startsWith('google/gemini-');
  const responseFormat = spec ? spec.responseFormat : (isGemini ? 'wav' : 'mp3');

  const body = {
    model: cleanModel,
    input: String(text || ''),
    response_format: responseFormat,
  };

  if (spec) {
    const allowedValues = spec.voices.map((v) => v.value);
    if (cleanVoice && (allowedValues.includes(cleanVoice) || spec.allowCustomVoice)) {
      if (cleanVoice.toLowerCase() !== 'default') {
        body.voice = cleanVoice;
      }
    } else if (spec.defaultVoice) {
      body.voice = spec.defaultVoice;
    }
  } else if (cleanVoice && cleanVoice.toLowerCase() !== 'default') {
    body.voice = cleanVoice;
  }

  return body;
}

export const FALLBACK_MODEL_PRIORITY = [
  'microsoft/mai-voice-2.1-flash',
  'google/gemini-2.5-flash-tts',
  'elevenlabs/eleven-flash-v2.5',
  'google/gemini-3.8-flash-lite-tts',
  'fish-audio/s2.1-pro',
  'microsoft/mai-voice-2.1',
  'fish-audio/s2-pro',
  'google/gemini-3.8-flash-tts',
  'minimax/speech-2.8-turbo',
  'elevenlabs/eleven-v4-turbo',
  'elevenlabs/eleven-v3',
  'fish-audio/s3-pro:free',
];

export function getVietnameseFallbackModels(currentModelId, maxFallbacks = 5) {
  const cleanCurrent = String(currentModelId || '').trim() || DEFAULT_TTS_MODEL;
  const list = [];
  for (const id of FALLBACK_MODEL_PRIORITY) {
    if (id !== cleanCurrent && !list.includes(id)) {
      list.push(id);
    }
    if (list.length >= maxFallbacks) break;
  }
  return list;
}

export function isRateLimitOrTransientStatus(statusCode) {
  const code = Number(statusCode);
  return code === 429 || code === 502 || code === 503 || code === 504;
}

/**
 * Calls `requestSpeech(requestBody, attemptModelId)` for the primary model, and on
 * HTTP 429 (or 502/503/504) automatically tries verified Vietnamese fallback models.
 */
export async function synthesizeWithModelFallback({
  modelId,
  voiceId,
  text,
  autoSwitchOn429 = true,
  maxFallbacks = 5,
  requestSpeech,
}) {
  const primaryModel = String(modelId || '').trim() || DEFAULT_TTS_MODEL;
  const primaryBody = buildOpenRouterSpeechRequest(primaryModel, voiceId, text);
  const firstAttempt = await requestSpeech(primaryBody, primaryModel);

  if (firstAttempt?.ok && firstAttempt?.buffer?.length > 0) {
    const spec = findVietnameseTtsModel(primaryModel);
    return {
      ok: true,
      buffer: firstAttempt.buffer,
      contentType: firstAttempt.contentType || '',
      usedModel: primaryModel,
      usedVoice: primaryBody.voice || (spec ? spec.defaultVoice : ''),
      switchedFrom: null,
      switchReason: null,
      attempts: [{ model: primaryModel, status: firstAttempt.status || 200 }],
    };
  }

  const firstStatus = Number(firstAttempt?.status || 0);
  const attempts = [
    {
      model: primaryModel,
      status: firstStatus,
      error: firstAttempt?.error || '',
    },
  ];

  // Do not retry on auth failures or when auto-switch is turned off
  if (!autoSwitchOn429 || firstStatus === 401 || firstStatus === 403 || !isRateLimitOrTransientStatus(firstStatus)) {
    return {
      ok: false,
      usedModel: primaryModel,
      switchedFrom: null,
      attempts,
      errorReason: firstAttempt?.error || `OpenRouter TTS HTTP ${firstStatus || 'error'}`,
    };
  }

  const fallbacks = getVietnameseFallbackModels(primaryModel, maxFallbacks);
  for (const candidateModel of fallbacks) {
    const spec = findVietnameseTtsModel(candidateModel);
    const candidateVoice = spec ? spec.defaultVoice : '';
    const candidateBody = buildOpenRouterSpeechRequest(candidateModel, candidateVoice, text);
    const res = await requestSpeech(candidateBody, candidateModel);
    const status = Number(res?.status || 0);

    attempts.push({
      model: candidateModel,
      status,
      error: res?.error || '',
    });

    if (res?.ok && res?.buffer?.length > 0) {
      return {
        ok: true,
        buffer: res.buffer,
        contentType: res.contentType || '',
        usedModel: candidateModel,
        usedVoice: candidateBody.voice || candidateVoice,
        switchedFrom: primaryModel,
        switchReason: `HTTP ${firstStatus}`,
        attempts,
      };
    }

    if (status === 401 || status === 403) {
      break;
    }
  }

  const lastAttempt = attempts[attempts.length - 1];
  return {
    ok: false,
    usedModel: primaryModel,
    switchedFrom: null,
    attempts,
    errorReason: `Model ${primaryModel} gặp lỗi ${firstStatus}; đã thử ${attempts.length - 1} model tiếng Việt dự phòng (${lastAttempt?.error || `HTTP ${lastAttempt?.status || 'error'}`}).`,
  };
}

