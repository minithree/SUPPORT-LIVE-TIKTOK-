import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

export const EDGE_NEURAL_VOICES = [
  { value: 'vi-VN-HoaiMyNeural', label: 'Hoài My (Nữ · Miền Bắc · Rõ & Tự nhiên)' },
  { value: 'vi-VN-NamMinhNeural', label: 'Nam Minh (Nam · Miền Bắc · Trầm ấm)' },
];

export const DEFAULT_EDGE_VOICE = 'vi-VN-HoaiMyNeural';

export function formatEdgeRatePercent(speed = 1) {
  const numeric = Number(speed);
  const clamped = Number.isFinite(numeric) ? Math.max(0.5, Math.min(2.0, numeric)) : 1.0;
  const pct = Math.round((clamped - 1) * 100);
  if (pct === 0) return '+0%';
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

/**
 * Splits long Vietnamese text ONLY at sentence/clause punctuation boundaries
 * when it exceeds `maxChars` (default 600 chars), so normal comments/gifts/donates
 * are synthesized as a single continuous stream with natural punctuation pauses only.
 */
export function splitContinuousByPunctuation(text, maxChars = 600) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const limit = Math.max(120, Math.min(1200, Number(maxChars) || 600));
  if (clean.length <= limit) {
    return [clean];
  }

  const chunks = [];
  let remaining = clean;

  while (remaining.length > limit) {
    const windowSlice = remaining.slice(0, limit + 1);
    let splitAt = -1;

    // Prefer sentence-ending punctuation first
    for (const m of windowSlice.matchAll(/[.!?。！？\n]/g)) {
      if (m.index >= 40) splitAt = m.index + 1;
    }

    // Fall back to clause punctuation (semicolon, colon, comma, ellipsis)
    if (splitAt < 0) {
      for (const m of windowSlice.matchAll(/[;:,…]/g)) {
        if (m.index >= 40) splitAt = m.index + 1;
      }
    }

    // Only if a 600+ char run-on string has zero punctuation anywhere, break at a word boundary
    if (splitAt < 0) {
      splitAt = remaining.lastIndexOf(' ', limit);
    }
    if (splitAt < 40) {
      splitAt = limit;
    }

    const part = remaining.slice(0, splitAt).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Synthesizes clear Vietnamese neural speech via Microsoft Edge Read-Aloud WebSocket
 * (no API key required).
 */
export async function synthesizeEdgeNeural({
  text,
  voice = DEFAULT_EDGE_VOICE,
  speed = 1.0,
  timeoutMs = 15000,
  ttsFactory = () => new MsEdgeTTS(),
}) {
  const cleanVoice = EDGE_NEURAL_VOICES.some((v) => v.value === voice)
    ? voice
    : DEFAULT_EDGE_VOICE;
  const chunks = splitContinuousByPunctuation(text, 600);
  if (chunks.length === 0) {
    throw new Error('Nội dung TTS trống.');
  }

  const rate = formatEdgeRatePercent(speed);
  const audioParts = [];

  for (const chunk of chunks) {
    const tts = ttsFactory();
    const timeout = Math.max(3000, Math.min(30000, Number(timeoutMs) || 15000));

    let timer = null;
    try {
      const synthesizePromise = (async () => {
        await tts.setMetadata(cleanVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const { audioStream } = tts.toStream(chunk, { rate });
        const buffers = [];
        for await (const piece of audioStream) {
          buffers.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
        }
        return Buffer.concat(buffers);
      })();

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { tts.close(); } catch {}
          reject(new Error('Edge Neural TTS quá thời gian chờ.'));
        }, timeout);
      });

      const audioBuffer = await Promise.race([synthesizePromise, timeoutPromise]);
      if (!audioBuffer || audioBuffer.length === 0) {
        throw new Error('Edge Neural TTS trả về dữ liệu âm thanh rỗng.');
      }
      audioParts.push(audioBuffer.toString('base64'));
    } finally {
      if (timer) clearTimeout(timer);
      try { tts.close(); } catch {}
    }
  }

  return {
    audioParts,
    audioBase64: audioParts[0] || null,
    wavBase64: null,
    audioMime: 'audio/mpeg',
    usedVoice: cleanVoice,
  };
}
