import express from 'express';

/**
 * @param {{
 *   songManager: import('../lib/songQueue.js').SongQueueManager,
 *   onQueueChanged: () => void,
 *   onAnnounce?: (text: string, type?: string, user?: string) => void,
 * }} deps
 */
export function createSongQueueRouter({ songManager, onQueueChanged, onAnnounce }) {
  const router = express.Router();

  router.get('/state', (_req, res) => {
    res.json({ ok: true, ...songManager.getState() });
  });

  router.post('/toggle', (req, res) => {
    const nextEnabled = typeof req.body?.enabled === 'boolean'
      ? req.body.enabled
      : !songManager.enabled;
    songManager.setEnabled(nextEnabled);
    onQueueChanged();
    res.json({ ok: true, enabled: songManager.enabled, state: songManager.getState() });
  });

  router.post('/next', (_req, res) => {
    const result = songManager.completeNext();
    if (!result.ok) {
      res.json({ ...result, state: songManager.getState() });
      return;
    }
    onQueueChanged();
    res.json({ ...result, state: songManager.getState() });
  });

  router.post('/skip', (req, res) => {
    const queueId = String(req.body?.queueId || req.query?.queueId || '').trim();
    const result = songManager.skipSlot(queueId || undefined);
    if (!result.ok) {
      res.json({ ...result, state: songManager.getState() });
      return;
    }
    onQueueChanged();
    res.json({ ...result, state: songManager.getState() });
  });

  router.post('/edit', (req, res) => {
    const queueId = String(req.body?.queueId || '').trim();
    const songName = String(req.body?.songName ?? req.body?.title ?? '').trim();
    const result = songManager.editSlotSong({ queueId, songName });
    if (!result.ok) {
      res.status(400).json({ ...result, state: songManager.getState() });
      return;
    }
    onQueueChanged();
    if (typeof onAnnounce === 'function') {
      onAnnounce(`Đã cập nhật bài hát của ${result.slot.user} thành: ${result.slot.songName}.`, 'gift', result.slot.user);
    }
    res.json({ ...result, state: songManager.getState() });
  });

  return router;
}
