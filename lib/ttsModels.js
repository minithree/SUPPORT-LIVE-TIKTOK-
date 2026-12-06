export const DEFAULT_TTS_MODEL = 'fish-audio/s3-pro:free';
export const MAX_TTS_PRICE_PER_MILLION_CHARS_USD = 1;

export const VIETNAMESE_TTS_MODELS = [
  {
    id: 'fish-audio/s3-pro:free',
    label: 'Fish Audio S3 Pro (Hỗ trợ tiếng Việt)',
    pricePerMillionCharsUsd: 0,
    languages: ['vi'],
    responseFormat: 'mp3',
    defaultVoice: '',
    allowCustomVoice: true,
    voices: [
      { value: '', label: 'Mặc định (Fish Audio S3 Pro)' },
    ],
  },
];

export function isEligibleVietnameseTtsModel(model) {
  const price = model?.pricePerMillionCharsUsd;
  return Array.isArray(model?.languages) &&
    model.languages.includes('vi') &&
    typeof price === 'number' &&
    Number.isFinite(price) &&
    price >= 0 &&
    price < MAX_TTS_PRICE_PER_MILLION_CHARS_USD;
}

export function findVietnameseTtsModel(modelId) {
  const clean = String(modelId || '').trim();
  return VIETNAMESE_TTS_MODELS.find((m) => m.id === clean && isEligibleVietnameseTtsModel(m)) || null;
}

/**
 * Builds the exact OpenRouter `/api/v1/audio/speech` JSON payload
 * using each model's supported `response_format` and `voice` rules.
 */
export function buildOpenRouterSpeechRequest(modelId, voiceId, text) {
  const cleanModel = String(modelId || '').trim() || DEFAULT_TTS_MODEL;
  const spec = findVietnameseTtsModel(cleanModel);
  if (!spec) {
    throw new Error(`Model TTS không nằm trong danh sách dưới $1/1M ký tự hoặc miễn phí: ${cleanModel}`);
  }
  const cleanVoice = String(voiceId || '').trim();

  const body = {
    model: cleanModel,
    input: String(text || ''),
    response_format: spec.responseFormat,
  };

  const allowedValues = spec.voices.map((v) => v.value);
  if (cleanVoice && (allowedValues.includes(cleanVoice) || spec.allowCustomVoice)) {
    if (cleanVoice.toLowerCase() !== 'default') {
      body.voice = cleanVoice;
    }
  } else if (spec.defaultVoice) {
    body.voice = spec.defaultVoice;
  }

  return body;
}

export const FALLBACK_MODEL_PRIORITY = VIETNAMESE_TTS_MODELS
  .filter((model) => model.id !== DEFAULT_TTS_MODEL && isEligibleVietnameseTtsModel(model))
  .map((model) => model.id);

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
 * HTTP 429 (or 502/503/504) automatically tries eligible Vietnamese fallback models.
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
  if (fallbacks.length === 0) {
    return {
      ok: false,
      usedModel: primaryModel,
      switchedFrom: null,
      attempts,
      errorReason: `Model ${primaryModel} gặp lỗi ${firstStatus}; không có model dự phòng nào vừa hỗ trợ tiếng Việt vừa đạt ngưỡng giá.`,
    };
  }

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

