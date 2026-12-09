import { splitContinuousByPunctuation } from './msedgeTts.js';

const GOOGLE_TTS_URL = 'https://translate.googleapis.com/translate_tts';
const MAX_GOOGLE_CHARS = 180;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;

export function splitGoogleTtsChunks(text, maxChars = MAX_GOOGLE_CHARS) {
  return splitContinuousByPunctuation(text, Math.max(120, Math.min(200, Number(maxChars) || MAX_GOOGLE_CHARS)));
}

async function fetchGoogleChunkAudio(chunk, { client, fetchImpl, timeoutMs }) {
  const params = new URLSearchParams({
    ie: 'UTF-8',
    tl: 'vi',
    client,
    q: chunk,
  });

  const response = await fetchImpl(`${GOOGLE_TTS_URL}?${params.toString()}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Google TTS (${client}) HTTP ${response.status}`);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.startsWith('audio/') && !contentType.includes('octet-stream')) {
    throw new Error(`Google TTS (${client}) trả về định dạng không hợp lệ (${contentType}).`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_AUDIO_BYTES) {
    throw new Error(`Google TTS (${client}) trả về âm thanh rỗng hoặc quá lớn.`);
  }
  return buffer;
}

/**
 * Synthesizes continuous Vietnamese speech via Google Translate TTS
 * (no API key required, splits only at punctuation when text exceeds 180 chars).
 */
export async function synthesizeGoogleTts(
  text,
  { timeoutMs = REQUEST_TIMEOUT_MS, fetchImpl = fetch } = {}
) {
  const chunks = splitGoogleTtsChunks(text);
  if (chunks.length === 0) {
    throw new Error('Nội dung Google TTS trống.');
  }

  const effectiveTimeout = Math.max(2000, Math.min(20000, Number(timeoutMs) || REQUEST_TIMEOUT_MS));
  const audioParts = [];

  for (const chunk of chunks) {
    let buffer = null;
    let lastError = null;
    for (const client of ['gtx', 'tw-ob']) {
      try {
        buffer = await fetchGoogleChunkAudio(chunk, {
          client,
          fetchImpl,
          timeoutMs: effectiveTimeout,
        });
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!buffer) {
      throw lastError || new Error('Google TTS không phản hồi.');
    }
    audioParts.push(buffer.toString('base64'));
  }

  return {
    audioParts,
    audioBase64: audioParts[0] || null,
    wavBase64: null,
    audioMime: 'audio/mpeg',
  };
}
