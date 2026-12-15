import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export const DEFAULT_GAME_TOPIC = 'VALORANT / CS2';
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const MAX_PROMPT_WORDS = 24;

/**
 * @param {unknown} rawText
 * @param {number} [maxWords]
 */
export function clampPromptWords(rawText, maxWords = MAX_PROMPT_WORDS) {
  let cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^(?:Gợi ý|Câu nói|AI|Prompt)\s*:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith('“') && cleaned.endsWith('”')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned) return '';

  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) {
    return words.join(' ');
  }

  const sliced = words.slice(0, maxWords).join(' ');
  const lastPunct = Math.max(
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('!'),
    sliced.lastIndexOf('?')
  );
  if (lastPunct >= Math.floor(sliced.length * 0.45)) {
    return sliced.slice(0, lastPunct + 1).trim();
  }
  return `${sliced.replace(/[,:;…-]+$/g, '').trim()}!`;
}

/**
 * @param {{ recentChats?: Array<{ user?: string, text?: string }>, gameTopic?: string, trigger?: string }} [opts]
 */
export function buildFpsPromptContext({
  recentChats = [],
  gameTopic = DEFAULT_GAME_TOPIC,
  trigger = 'watchdog',
} = {}) {
  const topic = String(gameTopic || DEFAULT_GAME_TOPIC).trim() || DEFAULT_GAME_TOPIC;
  const normalizedChats = Array.isArray(recentChats) ? recentChats.slice(-8) : [];

  const chatLines = normalizedChats.length > 0
    ? normalizedChats.map((c, idx) => `${idx + 1}. ${c.user || 'Khán giả'}: ${c.text}`).join('\n')
    : '(Hiện chưa có tin nhắn chat mới nào — hãy gợi ý câu bắt chuyện tự nhiên với người xem đang coi stream FPS).';

  const triggerDesc = trigger === 'manual'
    ? 'Streamer vừa bấm nút xin một câu thoại mới ngay lập tức.'
    : 'Kênh chat vừa im lặng khoảng 20 giây, cần một câu nói kéo tương tác ngay.';

  const systemInstruction = [
    `Bạn là trợ lý nhắc thoại live stream game FPS (${topic}) cho streamer người Việt.`,
    'Chỉ xuất ĐÚNG 1 câu nói tiếng Việt tự nhiên, gần gũi, dễ đọc to khi đang bắn game.',
    'BẮT BUỘC: Ngắn gọn dưới 25 từ. Không markdown, không ngoặc kép, không giải thích, không emoji.',
  ].join(' ');

  const userPrompt = [
    `Chủ đề game hiện tại: ${topic}`,
    `Tình huống: ${triggerDesc}`,
    '8 tin nhắn chat gần nhất:',
    chatLines,
    'Hãy viết 1 câu thoại dưới 25 từ để streamer nói ngay trên mic:',
  ].join('\n');

  return {
    topic,
    systemInstruction,
    userPrompt,
    chatCount: normalizedChats.length,
  };
}

/**
 * @param {{
 *   apiKey?: string,
 *   model?: string,
 *   systemInstruction: string,
 *   userPrompt: string,
 *   geminiClient?: any,
 * }} opts
 */
export async function callGeminiPrompt({
  apiKey = '',
  model = DEFAULT_GEMINI_MODEL,
  systemInstruction,
  userPrompt,
  geminiClient = null,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!geminiClient && !cleanKey) {
    throw new Error('GEMINI_API_KEY chưa được cấu hình.');
  }

  const ai = geminiClient || new GoogleGenAI({
    apiKey: cleanKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const response = await ai.models.generateContent({
    model,
    contents: userPrompt,
    config: {
      systemInstruction,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });

  const text = clampPromptWords(response?.text || '');
  if (!text) {
    throw new Error('Gemini trả về nội dung rỗng.');
  }
  return { text, provider: 'gemini', model };
}

/**
 * @param {{
 *   apiKey?: string,
 *   model?: string,
 *   systemInstruction: string,
 *   userPrompt: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} opts
 */
export async function callOpenRouterPrompt({
  apiKey = '',
  model = DEFAULT_OPENROUTER_MODEL,
  systemInstruction,
  userPrompt,
  fetchImpl = fetch,
  timeoutMs = 12000,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('OPENROUTER_API_KEY chưa được cấu hình.');
  }
  const activeModel = String(model || DEFAULT_OPENROUTER_MODEL).trim() || DEFAULT_OPENROUTER_MODEL;

  const response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cleanKey}`,
      'X-Title': 'TikTok LIVE FPS Teleprompter',
    },
    body: JSON.stringify({
      model: activeModel,
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: 200,
      temperature: 0.85,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`OpenRouter HTTP ${response.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`);
  }

  const data = await response.json();
  const messageContent = data?.choices?.[0]?.message?.content;
  const rawContent = Array.isArray(messageContent)
    ? messageContent.map((part) => (typeof part === 'string' ? part : part?.text || '')).join(' ')
    : (messageContent || '');
  const text = clampPromptWords(rawContent);
  if (!text) {
    throw new Error('OpenRouter trả về nội dung rỗng.');
  }
  return { text, provider: 'openrouter', model: activeModel };
}

/**
 * @param {{
 *   recentChats?: Array<{ user?: string, text?: string }>,
 *   gameTopic?: string,
 *   trigger?: string,
 *   llmProvider?: string,
 *   geminiApiKey?: string,
 *   openrouterApiKey?: string,
 *   openrouterModel?: string,
 *   geminiModel?: string,
 *   geminiClient?: any,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} [opts]
 */
export async function generateFpsTeleprompterLine({
  recentChats = [],
  gameTopic = DEFAULT_GAME_TOPIC,
  trigger = 'watchdog',
  llmProvider = process.env.LLM_PROVIDER || 'auto',
  geminiApiKey = process.env.GEMINI_API_KEY || '',
  openrouterApiKey = process.env.OPENROUTER_API_KEY || '',
  openrouterModel = process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL,
  geminiModel = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  geminiClient = null,
  fetchImpl = fetch,
  timeoutMs = 12000,
} = {}) {
  const ctx = buildFpsPromptContext({ recentChats, gameTopic, trigger });
  const pref = String(llmProvider || 'auto').trim().toLowerCase();

  const hasGemini = Boolean(geminiClient || String(geminiApiKey || '').trim());
  const hasOpenRouter = Boolean(String(openrouterApiKey || '').trim());

  if (!hasGemini && !hasOpenRouter) {
    throw new Error('Chưa cấu hình GEMINI_API_KEY hoặc OPENROUTER_API_KEY trên máy chủ.');
  }

  const order = pref === 'openrouter'
    ? ['openrouter', 'gemini']
    : pref === 'gemini'
      ? ['gemini', 'openrouter']
      : hasOpenRouter
        ? ['openrouter', 'gemini']
        : ['gemini', 'openrouter'];

  /** @type {string[]} */
  const errors = [];
  for (const candidate of order) {
    if (candidate === 'gemini' && !hasGemini) continue;
    if (candidate === 'openrouter' && !hasOpenRouter) continue;
    try {
      const result = candidate === 'gemini'
        ? await callGeminiPrompt({
            apiKey: geminiApiKey,
            model: geminiModel,
            systemInstruction: ctx.systemInstruction,
            userPrompt: ctx.userPrompt,
            geminiClient,
          })
        : await callOpenRouterPrompt({
            apiKey: openrouterApiKey,
            model: openrouterModel,
            systemInstruction: ctx.systemInstruction,
            userPrompt: ctx.userPrompt,
            fetchImpl,
            timeoutMs,
          });
      return {
        ...result,
        topic: ctx.topic,
        trigger,
        chatCount: ctx.chatCount,
        wordCount: result.text.split(/\s+/).filter(Boolean).length,
      };
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : 'Lỗi gọi LLM'}`);
    }
  }

  throw new Error(errors.join(' | ') || 'Không thể gọi API LLM.');
}
