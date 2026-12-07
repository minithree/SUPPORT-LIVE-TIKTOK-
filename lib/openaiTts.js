export function splitOpenAiChunks(text, maxChars = 260) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const limit = Math.max(100, Math.min(300, Number(maxChars) || 260));
  const chunks = [];
  let remaining = clean;

  while (remaining.length > limit) {
    let splitAt = -1;
    const slice = remaining.slice(0, limit + 1);
    for (const match of slice.matchAll(/[.!?。！？;\n]/g)) {
      if (match.index >= 80) splitAt = match.index + 1;
    }
    if (splitAt < 0) {
      splitAt = remaining.lastIndexOf(' ', limit);
    }
    if (splitAt < 80) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function buildOpenAiSpeechRequest({
  text,
  voice = 'vi-VN-HoaiMyNeural',
  speed = 1,
  model = 'vieneu-v3-turbo',
  responseFormat = 'mp3',
}) {
  const cleanSpeed = Math.max(0.25, Math.min(4, Number(speed) || 1));
  return {
    model: String(model || 'vieneu-v3-turbo'),
    input: String(text || ''),
    voice: String(voice || 'vi-VN-HoaiMyNeural'),
    speed: cleanSpeed,
    response_format: responseFormat,
  };
}

export async function synthesizeOpenAiCompatible({
  endpoint,
  apiKey,
  voice,
  speed,
  model,
  text,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  if (!endpoint) throw new Error('TTS_ENDPOINT chưa được cấu hình.');

  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Nội dung TTS trống.');

  const chunks = splitOpenAiChunks(cleanText);
  const audioParts = [];
  let audioMime = 'audio/mpeg';

  for (const chunk of chunks) {
    const body = buildOpenAiSpeechRequest({ text: chunk, voice, speed, model });
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`OpenAI-compatible TTS HTTP ${response.status}${detail ? `: ${detail.slice(0, 240)}` : ''}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType && contentType.toLowerCase().startsWith('audio/')) {
      audioMime = contentType.split(';')[0].trim();
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) throw new Error('OpenAI-compatible TTS trả về dữ liệu âm thanh rỗng.');
    audioParts.push(buffer.toString('base64'));
  }

  return { audioParts, audioMime };
}
