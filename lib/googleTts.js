const GOOGLE_TTS_MAX_CHARS = 180;

/**
 * @param {string} text
 * @param {number} [maxChars]
 */
export function splitGoogleTtsChunks(text, maxChars = GOOGLE_TTS_MAX_CHARS) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  /** @type {string[]} */
  const chunks = [];
  const sentences = normalized.split(/(?<=[.!?;:,\n])\s+/);
  let current = '';

  for (const rawPart of sentences) {
    const part = rawPart.trim();
    if (!part) continue;

    if (part.length <= maxChars) {
      const candidate = current ? `${current} ${part}` : part;
      if (candidate.length <= maxChars) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = part;
      }
      continue;
    }

    if (current) {
      chunks.push(current);
      current = '';
    }

    const words = part.split(/\s+/);
    let line = '';
    for (const word of words) {
      if (word.length > maxChars) {
        if (line) {
          chunks.push(line);
          line = '';
        }
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
        continue;
      }
      const next = line ? `${line} ${word}` : word;
      if (next.length <= maxChars) {
        line = next;
      } else {
        if (line) chunks.push(line);
        line = word;
      }
    }
    if (line) current = line;
  }

  if (current) chunks.push(current);
  return chunks;
}

/**
 * @param {string} chunk
 * @param {{ client?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} [opts]
 */
async function fetchGoogleChunkAudio(chunk, { client = 'gtx', timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const url = new URL('https://translate.googleapis.com/translate_tts');
  url.searchParams.set('ie', 'UTF-8');
  url.searchParams.set('tl', 'vi');
  url.searchParams.set('client', client);
  url.searchParams.set('q', chunk);

  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      Referer: 'https://translate.google.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Google TTS HTTP ${response.status}`);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('audio') && !contentType.includes('mpeg') && !contentType.includes('octet-stream')) {
    throw new Error(`Google TTS trả về kiểu nội dung không hợp lệ (${contentType})`);
  }

  const audioBuffer = Buffer.from(await response.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new Error('Google TTS trả về audio rỗng.');
  }
  return audioBuffer.toString('base64');
}

/**
 * @param {string} text
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [opts]
 */
export async function synthesizeGoogleTts(text, { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const chunks = splitGoogleTtsChunks(text);
  if (chunks.length === 0) {
    throw new Error('Không có văn bản hợp lệ để đọc.');
  }

  /** @type {string[]} */
  const audioParts = [];
  for (const chunk of chunks) {
    let part = null;
    try {
      part = await fetchGoogleChunkAudio(chunk, { client: 'gtx', timeoutMs, fetchImpl });
    } catch {
      part = await fetchGoogleChunkAudio(chunk, { client: 'tw-ob', timeoutMs, fetchImpl });
    }
    audioParts.push(part);
  }

  return {
    audioParts,
    audioMime: 'audio/mpeg',
    chunksCount: chunks.length,
  };
}
