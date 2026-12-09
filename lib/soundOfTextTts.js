import { splitContinuousByPunctuation } from './msedgeTts.js';

const SOUNDOFTEXT_API = 'https://api.soundoftext.com/sounds';
const SOUNDOFTEXT_FILES_HOST = 'files.soundoftext.com';
const MAX_CHUNK_CHARS = 180;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function splitSoundOfTextChunks(text, maxChars = MAX_CHUNK_CHARS) {
  return splitContinuousByPunctuation(
    text,
    Math.max(100, Math.min(200, Number(maxChars) || MAX_CHUNK_CHARS))
  );
}

/**
 * Synthesizes continuous Vietnamese MP3 speech using SoundOfText's public API
 * (zero API key required).
 */
export async function synthesizeSoundOfText(
  text,
  { voice = 'vi-VN', timeoutMs = REQUEST_TIMEOUT_MS, fetchImpl = fetch, pollDelayMs = 220 } = {}
) {
  const chunks = splitSoundOfTextChunks(text);
  if (chunks.length === 0) {
    throw new Error('Nội dung SoundOfText trống.');
  }

  const effectiveTimeout = Math.max(2000, Math.min(20000, Number(timeoutMs) || REQUEST_TIMEOUT_MS));
  const audioParts = [];

  for (const chunk of chunks) {
    const createRes = await fetchImpl(SOUNDOFTEXT_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engine: 'Google',
        data: {
          text: chunk,
          voice: String(voice || 'vi-VN'),
        },
      }),
      signal: AbortSignal.timeout(effectiveTimeout),
    });

    const created = await createRes.json().catch(() => null);
    if (!createRes.ok || !created?.success || !created?.id) {
      throw new Error(created?.message || `SoundOfText HTTP ${createRes.status}`);
    }

    let audioLocation = '';
    const maxPolls = 14;
    for (let i = 0; i < maxPolls; i += 1) {
      const statusRes = await fetchImpl(`${SOUNDOFTEXT_API}/${encodeURIComponent(created.id)}`, {
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      const statusJson = await statusRes.json().catch(() => null);
      if (statusRes.ok && statusJson?.status === 'Done' && typeof statusJson?.location === 'string') {
        audioLocation = statusJson.location;
        break;
      }
      if (statusJson?.status === 'Error') {
        throw new Error(statusJson?.message || 'SoundOfText tạo audio thất bại.');
      }
      if (pollDelayMs > 0) await sleep(pollDelayMs);
    }

    if (!audioLocation) {
      throw new Error('SoundOfText quá thời gian chờ tạo audio.');
    }

    const parsedLocation = new URL(audioLocation);
    if (parsedLocation.protocol !== 'https:' || parsedLocation.hostname !== SOUNDOFTEXT_FILES_HOST) {
      throw new Error('SoundOfText trả về URL âm thanh không hợp lệ.');
    }

    const audioRes = await fetchImpl(parsedLocation.toString(), {
      signal: AbortSignal.timeout(effectiveTimeout),
    });
    if (!audioRes.ok) {
      throw new Error(`Không tải được MP3 từ SoundOfText (HTTP ${audioRes.status}).`);
    }

    const buffer = Buffer.from(await audioRes.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_AUDIO_BYTES) {
      throw new Error('SoundOfText trả về tệp âm thanh rỗng hoặc quá lớn.');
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
