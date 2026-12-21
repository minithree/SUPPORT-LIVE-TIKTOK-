/**
 * @param {any} data
 */
export function extractTikTokUser(data) {
  const u = data?.user && typeof data.user === 'object' ? data.user : data;
  const uniqueId = String(u?.uniqueId || u?.displayId || u?.username || '').trim();
  const nickname = String(u?.nickname || u?.nickName || uniqueId || 'Khán giả').trim();
  const userId = String(u?.userId || u?.id || uniqueId || nickname || 'anon').trim();
  return { uniqueId, nickname, userId };
}

/**
 * @param {any} data
 */
export function extractTikTokComment(data) {
  return String(data?.comment ?? data?.content ?? data?.text ?? '').trim();
}

/**
 * @param {any} data
 */
export function extractTikTokGift(data) {
  const giftObj = data?.gift && typeof data.gift === 'object' ? data.gift : {};
  const giftId = String(data?.giftId ?? giftObj?.id ?? '').trim();
  const giftName = String(data?.giftName ?? giftObj?.name ?? 'Quà tặng').trim();
  const giftType = Number(data?.giftType ?? giftObj?.type ?? 0);
  const repeatCount = Math.max(1, Number(data?.repeatCount ?? data?.comboCount ?? 1) || 1);
  const repeatEnd = Boolean(data?.repeatEnd);
  const diamondCount = Math.max(
    0,
    Number(
      data?.diamondCount ??
      giftObj?.diamondCount ??
      giftObj?.diamond_count ??
      data?.giftDetails?.diamondCount ??
      0
    ) || 0
  );
  return { giftId, giftName, giftType, repeatCount, repeatEnd, diamondCount };
}

/**
 * @param {any} data
 */
export function extractViewerCount(data) {
  const raw = data?.viewerCount ?? data?.total ?? data?.audienceCount ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Extract active/ranked users present in WebcastRoomUserSeqMessage (v2 & v3 shapes).
 * @param {any} data
 * @returns {Array<{ uniqueId: string, nickname: string, userId: string }>}
 */
export function extractRoomUsers(data) {
  const out = [];
  const seen = new Set();
  const buckets = [data?.ranksList, data?.ranks, data?.seatsList, data?.seats];
  for (const list of buckets) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const userObj = entry?.user && typeof entry.user === 'object' ? entry.user : null;
      if (!userObj) continue;
      const extracted = extractTikTokUser({ user: userObj });
      const dedupeKey = extracted.userId || extracted.uniqueId || extracted.nickname;
      if (!dedupeKey || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(extracted);
    }
  }
  return out;
}

