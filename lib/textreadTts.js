const TEXTREAD_API_ORIGIN = 'https://textreadtts.com';
const MAX_FREE_CHARS = 16;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20000;

export function splitTextReadChunks(text, maxChars = MAX_FREE_CHARS) {
  const words = String(text || '').trim().split(/\s+/u).filter(Boolean);
  const chunks = [];
  let current = '';

  for (const word of words) {
    const wordChars = Array.from(word);
    if (wordChars.length > maxChars) {
      if (current) chunks.push(current);
      current = '';
      for (let offset = 0; offset < wordChars.length; offset += maxChars) {
        chunks.push(wordChars.slice(offset, offset + maxChars).join(''));
      }
      continue;
    }

    const next = current ? `${current} ${word}` : word;
    if (Array.from(next).length <= maxChars) {
      current = next;
    } else {
      chunks.push(current);
      current = word;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new Error('TextReadTTS trả về phản hồi JSON không hợp lệ.');
  }
}

export async function synthesizeTextRead(
  text,
  { speaker = 'speaker2', fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}
) {
  if (!['speaker1', 'speaker2'].includes(speaker)) {
    throw new Error('Giọng TextReadTTS không hợp lệ.');
  }

  const chunks = splitTextReadChunks(text);
  if (chunks.length === 0) {
    throw new Error('Nội dung TextReadTTS trống.');
  }
  const requestTimeoutMs = Math.max(1000, Math.min(30000, Number(timeoutMs) || REQUEST_TIMEOUT_MS));

  const audioParts = [];
  for (const chunk of chunks) {
    const params = new URLSearchParams({
      accessKey: 'FREE',
      language: 'vietnamese',
      speaker,
      text: chunk,
    });

    let result = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetchImpl(
          `${TEXTREAD_API_ORIGIN}/tts/convert?${params.toString()}`,
          { signal: AbortSignal.timeout(requestTimeoutMs), redirect: 'error' }
        );
        const parsed = await readJson(response);
        if (!response.ok || parsed?.code !== 0 || typeof parsed?.audio !== 'string') {
          const msg = parsed?.message || `TextReadTTS HTTP ${response.status}`;
          lastErr = new Error(msg);
          if (attempt === 0 && (response.status >= 500 || /server error/i.test(msg))) {
            continue;
          }
          throw lastErr;
        }
        result = parsed;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && /server error|timeout|aborted/i.test(String(err?.message || ''))) {
          continue;
        }
        throw err;
      }
    }
    if (!result) {
      throw lastErr || new Error('TextReadTTS không phản hồi.');
    }

    const audioUrl = new URL(result.audio, TEXTREAD_API_ORIGIN);
    if (audioUrl.origin !== TEXTREAD_API_ORIGIN) {
      throw new Error('TextReadTTS trả về URL âm thanh không hợp lệ.');
    }

    const audioResponse = await fetchImpl(audioUrl, {
      signal: AbortSignal.timeout(requestTimeoutMs),
      redirect: 'error',
    });
    if (!audioResponse.ok) {
      throw new Error(`Không tải được âm thanh TextReadTTS (HTTP ${audioResponse.status}).`);
    }

    const contentType = audioResponse.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('audio/')) {
      throw new Error('TextReadTTS không trả về tệp âm thanh.');
    }
    const contentLength = Number(audioResponse.headers.get('content-length') || 0);
    if (contentLength > MAX_AUDIO_BYTES) {
      throw new Error('Tệp âm thanh TextReadTTS vượt quá giới hạn.');
    }

    const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
    if (audioBuffer.length === 0 || audioBuffer.length > MAX_AUDIO_BYTES) {
      throw new Error('Tệp âm thanh TextReadTTS rỗng hoặc quá lớn.');
    }
    audioParts.push(audioBuffer.toString('base64'));
  }

  return { audioParts, audioMime: 'audio/mpeg' };
}
