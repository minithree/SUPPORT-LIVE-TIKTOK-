export const DEFAULT_TTS_MODEL = 'vieneu-v3-turbo';
export const DEFAULT_TTS_VOICE = 'Minh Quân';

const VIENEU_VOICES = [
  'Anh Khôi',
  'Mai Anh',
  'Minh Quân',
  'Minh Đức',
  'Mạnh Dũng',
  'Ngọc Huyền',
  'Ngọc Linh',
  'Phạm Tuyên',
  'Quỳnh Anh',
  'Thanh Bình',
  'Trúc Ly',
  'Xuân Vĩnh',
  'Đoan Trang',
  'Ngọc Trân',
  'Quang Sơn',
  'Adam',
  'Kim Thanh',
  'Minh Triết',
  'Mỹ Duyên',
  'Thái Sơn',
  'Thùy Dung',
  'Thục Đoan',
  'Đức Trí',
].map((name) => ({
  value: name,
  label: name,
}));

export const VIETNAMESE_TTS_MODELS = [
  {
    id: DEFAULT_TTS_MODEL,
    label: 'VieNeu-TTS v3 Turbo · self-host · tiếng Việt',
    hosting: 'self-hosted',
    languages: ['vi', 'en'],
    responseFormat: 'wav',
    defaultVoice: DEFAULT_TTS_VOICE,
    allowCustomVoice: false,
    voices: VIENEU_VOICES,
  },
];

export function isEligibleVietnameseTtsModel(model) {
  return model?.hosting === 'self-hosted' &&
    Array.isArray(model?.languages) &&
    model.languages.includes('vi');
}

export function findVietnameseTtsModel(modelId) {
  const clean = String(modelId || '').trim();
  return VIETNAMESE_TTS_MODELS.find((model) =>
    model.id === clean && isEligibleVietnameseTtsModel(model)
  ) || null;
}

export function isAllowedVietnameseTtsVoice(modelId, voiceId) {
  const spec = findVietnameseTtsModel(modelId);
  const cleanVoice = String(voiceId || '').trim();
  return Boolean(spec && spec.voices.some((voice) => voice.value === cleanVoice));
}

/**
 * Builds the local VieNeu OpenAI-compatible speech request.
 */
export function buildVieNeuSpeechRequest(modelId, voiceId, text) {
  const cleanModel = String(modelId || '').trim() || DEFAULT_TTS_MODEL;
  const spec = findVietnameseTtsModel(cleanModel);
  if (!spec) {
    throw new Error(`Model TTS VieNeu không được hỗ trợ: ${cleanModel}`);
  }

  const cleanVoice = String(voiceId || '').trim() || spec.defaultVoice;
  if (!isAllowedVietnameseTtsVoice(cleanModel, cleanVoice)) {
    throw new Error(`Voice VieNeu không hợp lệ: ${cleanVoice}`);
  }

  return {
    model: cleanModel,
    input: String(text || ''),
    voice: cleanVoice,
    response_format: spec.responseFormat,
  };
}

export async function synthesizeVieNeuSpeech({
  modelId,
  voiceId,
  text,
  requestSpeech,
}) {
  const primaryModel = String(modelId || '').trim() || DEFAULT_TTS_MODEL;
  const primaryBody = buildVieNeuSpeechRequest(primaryModel, voiceId, text);
  const result = await requestSpeech(primaryBody, primaryModel);

  if (result?.ok && result?.buffer?.length > 0) {
    const spec = findVietnameseTtsModel(primaryModel);
    return {
      ok: true,
      buffer: result.buffer,
      contentType: result.contentType || '',
      usedModel: primaryModel,
      usedVoice: primaryBody.voice || spec.defaultVoice,
      switchedFrom: null,
      switchReason: null,
      attempts: [{ model: primaryModel, status: result.status || 200 }],
    };
  }

  const status = Number(result?.status || 0);
  return {
    ok: false,
    usedModel: primaryModel,
    switchedFrom: null,
    attempts: [{ model: primaryModel, status, error: result?.error || '' }],
    errorReason: result?.error || `VieNeu TTS HTTP ${status || 'error'}`,
  };
}
