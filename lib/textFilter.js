export const DEFAULT_BANNED_WORDS = [
  'dm',
  'dcm',
  'dkm',
  'dit me',
  'du ma',
  'du me',
  'vl',
  'vcl',
  'vai lon',
  'vai lol',
  'con cac',
  'dau buoi',
  'mat day',
  'ngu hoc',
  'oc cho',
  'cho chet',
  'chet me',
  'thang cho',
  'con cho',
  'cave',
  'pho',
  'scam',
  'lua dao',
  'co bac',
  'ca do',
  'nha cai',
  'sex',
  'khieu dam',
];

const LEET_MAP = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's',
};

/**
 * Removes Vietnamese diacritics and converts đ/Đ -> d.
 */
export function removeVietnameseTones(input = '') {
  return String(input)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/**
 * Normalizes text for robust Vietnamese profanity detection:
 * - Strips diacritics
 * - Replaces common leetspeak digits
 * - Collapses consecutive repeated characters (e.g. "dmmmmm" -> "dm")
 * - Collapses punctuation/separators between letters (e.g. "d.m" -> "dm")
 */
export function normalizeForFilter(input = '') {
  const stripped = removeVietnameseTones(input).replace(/[013457@$]/g, (ch) => LEET_MAP[ch] || ch);
  // Collapse single-letter dot/dash/underscore obfuscation like d.m or d-m-m
  const unspacedSeparators = stripped.replace(/(?<=[a-z])[._\-*+~|]+(?=[a-z])/g, '');
  // Keep letters/numbers/spaces and collapse consecutive duplicate characters
  const cleaned = unspacedSeparators
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const collapsedRepeats = cleaned.replace(/(.)\1+/g, '$1');
  return {
    normalized: cleaned,
    collapsed: collapsedRepeats,
    compact: collapsedRepeats.replace(/\s+/g, ''),
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks and filters a chat comment against banned words.
 * Supports `skip` (reject message) and `mask` (replace matched words with ***).
 */
export function filterChatText(rawText, bannedWords = DEFAULT_BANNED_WORDS, mode = 'skip') {
  const text = String(rawText || '').trim();
  if (!text) {
    return { allowed: false, reason: 'empty', filteredText: '', matchedWord: null };
  }

  const normalizedBanned = (Array.isArray(bannedWords) ? bannedWords : DEFAULT_BANNED_WORDS)
    .map((w) => normalizeForFilter(w))
    .filter((item) => item.collapsed.length > 0);

  const target = normalizeForFilter(text);

  let matched = null;
  for (const ban of normalizedBanned) {
    const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(ban.collapsed)}(?:$|\\s)`, 'i');
    const rawPattern = new RegExp(`(?:^|\\s)${escapeRegExp(ban.normalized)}(?:$|\\s)`, 'i');

    if (
      pattern.test(target.collapsed) ||
      rawPattern.test(target.normalized) ||
      (ban.compact.length >= 4 && target.compact.includes(ban.compact))
    ) {
      matched = ban.normalized;
      break;
    }
  }

  if (!matched) {
    return {
      allowed: true,
      reason: null,
      filteredText: sanitizeForSpeech(text),
      matchedWord: null,
    };
  }

  if (mode === 'mask') {
    let masked = text;
    for (const rawWord of bannedWords) {
      const cleanWord = String(rawWord || '').trim();
      if (!cleanWord) continue;
      // Mask direct case-insensitive matches in original text or fallback to general mask
      const tokens = cleanWord.split(/\s+/).map(escapeRegExp).join('[\\s._\\-*]*');
      const regex = new RegExp(tokens, 'gi');
      masked = masked.replace(regex, '***');
    }
    if (masked === text) {
      // Obfuscated match like "d.m" or "đmmm"
      masked = '[nội dung đã ẩn]';
    }
    return {
      allowed: true,
      reason: 'masked',
      filteredText: sanitizeForSpeech(masked),
      matchedWord: matched,
    };
  }

  return {
    allowed: false,
    reason: 'banned_word',
    filteredText: '',
    matchedWord: matched,
  };
}

/**
 * Cleans links, excessive symbols, and repeated characters for natural TTS reading.
 */
export function sanitizeForSpeech(text, maxLength = 220) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[^\p{L}\p{N}\s.,!?;:'"()\-*]/gu, ' ')
    .replace(/([!?.~])\1{2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
