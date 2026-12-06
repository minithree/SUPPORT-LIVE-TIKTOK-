/**
 * Normalizes event payloads from both tiktok-live-connector v2 (protobuf) and v1 (legacy).
 */

export function extractTikTokUser(data) {
  const uniqueId = String(
    data?.user?.uniqueId ||
      data?.user?.displayId ||
      data?.uniqueId ||
      'khách'
  ).trim();

  const nickname = String(
    data?.user?.nickname ||
      data?.nickname ||
      uniqueId ||
      'khách'
  ).trim();

  const userId = String(
    data?.user?.userId ||
      data?.user?.id ||
      data?.userId ||
      uniqueId ||
      nickname
  ).trim();

  return { uniqueId, nickname, userId };
}

export function extractTikTokComment(data) {
  return String(data?.content ?? data?.comment ?? data?.text ?? '').trim();
}

export function extractTikTokGift(data) {
  const giftId =
    data?.giftId ??
    data?.gift?.id ??
    data?.giftDetails?.giftId ??
    data?.extendedGiftInfo?.id ??
    null;

  const giftName = String(
    data?.gift?.name ||
      data?.giftDetails?.giftName ||
      data?.extendedGiftInfo?.name ||
      data?.giftName ||
      'Gift'
  ).trim();

  const giftType = Number(
    data?.gift?.type ??
      data?.giftDetails?.giftType ??
      data?.extendedGiftInfo?.type ??
      data?.giftType ??
      0
  );

  const repeatCount = Math.max(1, Number(data?.repeatCount) || 1);
  const repeatEnd = Boolean(data?.repeatEnd);

  return { giftId, giftName, giftType, repeatCount, repeatEnd };
}

export function extractViewerCount(data) {
  const count = Number(data?.viewerCount ?? data?.total ?? data?.totalUser ?? 0);
  return Number.isFinite(count) ? count : 0;
}
