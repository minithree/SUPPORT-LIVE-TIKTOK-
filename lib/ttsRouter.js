export const TTS_PROVIDER_LABELS = {
  google: 'Google TTS (vi)',
  soundoftext: 'SoundOfText (vi)',
  piper: 'Piper Local (Offline)',
  edge: 'Edge Neural (vi)',
  textread: 'TextReadTTS',
  openai: 'OpenAI-compatible',
};

export function normalizeTtsProvider(rawProvider) {
  const clean = String(rawProvider || '').trim().toLowerCase();
  if (['openai', 'openai-compatible', 'vieneu'].includes(clean)) return 'openai';
  if (['textread', 'textreadtts-free'].includes(clean)) return 'textread';
  if (['edge', 'edge-neural', 'msedge'].includes(clean)) return 'edge';
  if (['soundoftext', 'sot'].includes(clean)) return 'soundoftext';
  if (['piper', 'piper-local', 'local'].includes(clean)) return 'piper';
  return 'google';
}

export function getTtsFallbackOrder(primaryProvider) {
  const primary = normalizeTtsProvider(primaryProvider);
  const freePool = ['google', 'soundoftext', 'piper', 'edge', 'textread'];
  if (primary === 'openai') {
    return ['openai', ...freePool];
  }
  return [primary, ...freePool.filter((id) => id !== primary)];
}

export function describeTtsFallbackChain(primaryProvider) {
  const order = getTtsFallbackOrder(primaryProvider);
  const backups = order.slice(1).map((id) => TTS_PROVIDER_LABELS[id] || id);
  return `${backups.join(' → ')} → Trình duyệt`;
}

/**
 * Runs the configured primary TTS provider and automatically falls back across
 * server-side free/local Vietnamese TTS providers before ever returning `browser-fallback`.
 */
export async function synthesizeWithFallback({
  provider,
  text,
  handlers,
}) {
  const order = getTtsFallbackOrder(provider);
  const primary = order[0];
  const errors = [];

  for (let i = 0; i < order.length; i += 1) {
    const current = order[i];
    const fn = handlers?.[current];
    if (typeof fn !== 'function') continue;

    try {
      const result = await fn(text);
      const audioParts = Array.isArray(result?.audioParts) && result.audioParts.length > 0
        ? result.audioParts
        : result?.audioBase64
          ? [result.audioBase64]
          : [];

      if (audioParts.length === 0) {
        throw new Error(`${TTS_PROVIDER_LABELS[current] || current} không trả về âm thanh.`);
      }

      const usedFallback = i > 0;
      return {
        audioBase64: null,
        audioParts,
        wavBase64: null,
        audioMime: result.audioMime || 'audio/mpeg',
        ttsMode: usedFallback ? `${current}-fallback` : current,
        usedProvider: current,
        primaryError: errors[0] || null,
        errorReason: null,
        fallbackNotice: usedFallback && errors[0]
          ? `${TTS_PROVIDER_LABELS[primary] || primary} lỗi (${errors[0]}), đã tự chuyển sang ${TTS_PROVIDER_LABELS[current] || current}.`
          : null,
      };
    } catch (err) {
      errors.push(err?.message || `Lỗi ${current}`);
    }
  }

  return {
    audioBase64: null,
    audioParts: null,
    wavBase64: null,
    audioMime: 'audio/mpeg',
    ttsMode: 'browser-fallback',
    usedProvider: 'browser',
    primaryError: errors[0] || null,
    errorReason: errors.join(' · ') || 'Tất cả dịch vụ TTS máy chủ đều thất bại.',
    fallbackNotice: null,
  };
}
