import fs from 'node:fs';
import crypto from 'node:crypto';

export const MAX_SFX_BYTES = 5 * 1024 * 1024; // 5 MB safety limit
export const MAX_SFX_ITEMS = 100;

export function clampSfxVolume(value, fallback = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0.1, Math.min(1.5, Math.round(num * 100) / 100));
}

export function isAllowedMyInstantsHost(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  return clean === 'myinstants.com' || clean.endsWith('.myinstants.com');
}

export function normalizeMyInstantsUrl(rawUrl) {
  let input = String(rawUrl || '').trim();
  if (!input) {
    throw new Error('Vui lòng dán link MyInstants.');
  }
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(input)) {
    if (/^(www\.)?myinstants\.com(\/|$)/i.test(input)) {
      input = `https://${input}`;
    }
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error('Link không đúng định dạng URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Chỉ hỗ trợ link HTTP/HTTPS từ myinstants.com.');
  }

  if (!isAllowedMyInstantsHost(parsed.hostname)) {
    throw new Error('Chỉ hỗ trợ link từ myinstants.com (vd: https://www.myinstants.com/en/instant/...).');
  }

  parsed.protocol = 'https:';
  parsed.hash = '';
  const cleanPath = parsed.pathname.toLowerCase();
  const isDirectAudio = /^\/media\/sounds\/.+\.(mp3|wav|ogg|m4a)$/i.test(cleanPath);
  const isInstantPage = /\/instant\/[^/]+/i.test(cleanPath);

  if (!isDirectAudio && !isInstantPage) {
    throw new Error('Hãy dán link trang âm thanh MyInstants (có /instant/...) hoặc link file /media/sounds/*.mp3.');
  }

  return {
    url: parsed.toString(),
    isDirectAudio,
    isInstantPage,
  };
}

export function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function cleanInstantTitle(rawTitle) {
  let title = decodeHtmlEntities(rawTitle).replace(/\s+/g, ' ').trim();
  title = title
    .replace(/\s*-\s*Instant Sound Button\s*\|\s*MyInstants.*$/i, '')
    .replace(/\s*\|\s*MyInstants.*$/i, '')
    .replace(/\s*-\s*Sound Button\s*$/i, '')
    .replace(/\s*Sound Effect\s*Button\s*$/i, '')
    .trim();
  return title.slice(0, 80);
}

function titleFromAudioUrl(audioUrl) {
  try {
    const pathname = new URL(audioUrl).pathname;
    const base = pathname.split('/').pop() || 'Sound Effect';
    return base
      .replace(/\.(mp3|wav|ogg|m4a)$/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Sound Effect';
  } catch {
    return 'Sound Effect';
  }
}

function resolveValidatedAudioUrl(rawAudioPath, pageUrl) {
  const candidate = String(rawAudioPath || '').trim();
  if (!candidate) return '';
  try {
    const resolved = new URL(candidate, pageUrl || 'https://www.myinstants.com/');
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return '';
    if (!isAllowedMyInstantsHost(resolved.hostname)) return '';
    resolved.protocol = 'https:';
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return '';
  }
}

export function extractMyInstantsMetadata(html, pageUrl = 'https://www.myinstants.com/') {
  const source = String(html || '');

  // 1. Extract primary audio URL (prioritize primary instant markers over related buttons)
  const audioCandidates = [];

  const ogAudioMatch1 = source.match(/<meta[^>]+property=["']og:audio["'][^>]+content=["']([^"']+)["']/i);
  const ogAudioMatch2 = source.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:audio["']/i);
  if (ogAudioMatch1?.[1]) audioCandidates.push(ogAudioMatch1[1]);
  if (ogAudioMatch2?.[1]) audioCandidates.push(ogAudioMatch2[1]);

  const preloadMatch = source.match(/preloadAudioUrl\s*=\s*["']([^"']+)["']/i);
  if (preloadMatch?.[1]) audioCandidates.push(preloadMatch[1]);

  const mainBtnMatch = source.match(/<button[^>]+id=["']instant-page-button-element["'][^>]*>/i);
  if (mainBtnMatch?.[0]) {
    const dataUrl = mainBtnMatch[0].match(/data-url=["']([^"']+)["']/i);
    const onclickPlay = mainBtnMatch[0].match(/play\(\s*["']([^"']+)["']/i);
    if (dataUrl?.[1]) audioCandidates.push(dataUrl[1]);
    if (onclickPlay?.[1]) audioCandidates.push(onclickPlay[1]);
  }

  const downloadHrefMatch = source.match(/<a[^>]+href=["'](\/media\/sounds\/[^"']+\.(?:mp3|wav|ogg|m4a))["'][^>]*download/i);
  if (downloadHrefMatch?.[1]) audioCandidates.push(downloadHrefMatch[1]);

  const genericPlayMatch = source.match(/play\(\s*["'](\/media\/sounds\/[^"']+)["']/i);
  if (genericPlayMatch?.[1]) audioCandidates.push(genericPlayMatch[1]);

  let mp3Url = '';
  for (const candidate of audioCandidates) {
    const validated = resolveValidatedAudioUrl(decodeHtmlEntities(candidate), pageUrl);
    if (validated) {
      mp3Url = validated;
      break;
    }
  }

  if (!mp3Url) {
    throw new Error('Không tìm thấy file âm thanh trên trang MyInstants này.');
  }

  // 2. Extract title
  let rawTitle = '';
  const h1IdMatch = source.match(/<h1[^>]+id=["']instant-page-title["'][^>]*>([\s\S]*?)<\/h1>/i);
  const ogTitleMatch1 = source.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const ogTitleMatch2 = source.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const h1AnyMatch = source.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const titleTagMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  rawTitle = (
    h1IdMatch?.[1] ||
    ogTitleMatch1?.[1] ||
    ogTitleMatch2?.[1] ||
    h1AnyMatch?.[1] ||
    titleTagMatch?.[1] ||
    ''
  ).replace(/<[^>]+>/g, '');

  const title = cleanInstantTitle(rawTitle) || titleFromAudioUrl(mp3Url);

  return {
    title,
    mp3Url,
  };
}

function hasValidAudioSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const ascii4 = buffer.toString('ascii', 0, 4);
  if (ascii4 === 'ID3\x02' || ascii4 === 'ID3\x03' || ascii4 === 'ID3\x04' || ascii4.startsWith('ID3')) return true;
  if (ascii4 === 'RIFF' || ascii4 === 'OggS' || ascii4 === 'fLaC') return true;
  // MP3 frame sync (11 bits set: 0xFF and top 3 bits of byte 1 are 111)
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true;
  // MP4 / M4A ftyp box
  if (buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp') return true;
  return false;
}

export async function fetchMyInstantsAudio({
  mp3Url,
  fetchImpl = fetch,
  maxBytes = MAX_SFX_BYTES,
  timeoutMs = 15000,
}) {
  const resolved = resolveValidatedAudioUrl(mp3Url, 'https://www.myinstants.com/');
  if (!resolved) {
    throw new Error('Link file âm thanh MyInstants không hợp lệ.');
  }

  let response;
  try {
    response = await fetchImpl(resolved, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TikTokLiveVoiceStudio/1.0)',
        Accept: 'audio/*,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Không tải được âm thanh từ MyInstants: ${err?.message || 'lỗi mạng'}`);
  }

  if (!response?.ok) {
    throw new Error(`MyInstants trả về HTTP ${response?.status || 502} khi tải âm thanh.`);
  }

  const contentLength = Number(response.headers?.get?.('content-length') || 0);
  if (contentLength > maxBytes) {
    throw new Error('File âm thanh vượt quá giới hạn 5 MB.');
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error('File âm thanh MyInstants rỗng.');
  }
  if (buffer.length > maxBytes) {
    throw new Error('File âm thanh vượt quá giới hạn 5 MB.');
  }

  const contentType = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
  const isAudioMime = contentType.startsWith('audio/') || contentType === 'application/octet-stream';
  if (!isAudioMime && !hasValidAudioSignature(buffer)) {
    throw new Error('Dữ liệu tải về từ MyInstants không phải tệp âm thanh hợp lệ.');
  }

  let finalMime = 'audio/mpeg';
  if (contentType.startsWith('audio/')) {
    finalMime = contentType;
  } else if (resolved.toLowerCase().endsWith('.wav')) {
    finalMime = 'audio/wav';
  } else if (resolved.toLowerCase().endsWith('.ogg')) {
    finalMime = 'audio/ogg';
  }

  return {
    buffer,
    contentType: finalMime,
    mp3Url: resolved,
  };
}

export async function resolveMyInstantsSound({
  url,
  name = '',
  volume = 1,
  fetchImpl = fetch,
  timeoutMs = 12000,
}) {
  const normalized = normalizeMyInstantsUrl(url);
  let extractedTitle = '';
  let mp3Url = '';

  if (normalized.isDirectAudio) {
    mp3Url = normalized.url;
    extractedTitle = titleFromAudioUrl(mp3Url);
  } else {
    let pageResponse;
    try {
      pageResponse = await fetchImpl(normalized.url, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; TikTokLiveVoiceStudio/1.0)',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`Không truy cập được trang MyInstants: ${err?.message || 'lỗi mạng'}`);
    }

    if (!pageResponse?.ok) {
      if (pageResponse?.status === 404) {
        throw new Error('Link MyInstants này không tồn tại (404).');
      }
      throw new Error(`MyInstants phản hồi HTTP ${pageResponse?.status || 502}.`);
    }

    const html = await pageResponse.text();
    const meta = extractMyInstantsMetadata(html, normalized.url);
    extractedTitle = meta.title;
    mp3Url = meta.mp3Url;
  }

  const audio = await fetchMyInstantsAudio({ mp3Url, fetchImpl });
  const customName = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80);

  const item = {
    id: crypto.randomUUID().slice(0, 12),
    name: customName || extractedTitle || 'Sound Effect',
    sourceUrl: normalized.url,
    mp3Url: audio.mp3Url,
    contentType: audio.contentType,
    volume: clampSfxVolume(volume, 1),
    createdAt: new Date().toISOString(),
  };

  return {
    item,
    buffer: audio.buffer,
    contentType: audio.contentType,
  };
}

export function sanitizeStoredSoundEffects(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const seenIds = new Set();
  const clean = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    const name = String(raw.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const sourceUrl = String(raw.sourceUrl || '').trim();
    const mp3Url = resolveValidatedAudioUrl(raw.mp3Url, 'https://www.myinstants.com/');
    if (!id || !name || !mp3Url || seenIds.has(id)) continue;
    seenIds.add(id);

    clean.push({
      id,
      name,
      sourceUrl: sourceUrl || mp3Url,
      mp3Url,
      contentType: String(raw.contentType || 'audio/mpeg').trim() || 'audio/mpeg',
      volume: clampSfxVolume(raw.volume, 1),
      createdAt: String(raw.createdAt || new Date().toISOString()),
    });

    if (clean.length >= MAX_SFX_ITEMS) break;
  }

  return clean;
}

export function loadSoundEffectsStore(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return sanitizeStoredSoundEffects(Array.isArray(parsed) ? parsed : parsed?.items);
  } catch {
    return [];
  }
}

export function saveSoundEffectsStore(filePath, items) {
  const sanitized = sanitizeStoredSoundEffects(items);
  fs.writeFileSync(filePath, `${JSON.stringify({ items: sanitized }, null, 2)}\n`, 'utf8');
  return sanitized;
}

export function toPublicSoundEffect(item) {
  return {
    id: item.id,
    name: item.name,
    sourceUrl: item.sourceUrl,
    audioUrl: `/api/sfx/${encodeURIComponent(item.id)}/audio`,
    volume: item.volume,
    createdAt: item.createdAt,
  };
}
