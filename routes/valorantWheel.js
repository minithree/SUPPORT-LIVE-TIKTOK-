import express from 'express';

/**
 * @param {{
 *   getState: () => any,
 *   setEnabled: (enabled: boolean) => any,
 *   triggerSpin: (overrides?: any) => any,
 *   skipNext: () => any,
 *   addProgress: (payload: any) => any,
 * }} deps
 */
export function createValorantWheelRouter({
  getState,
  setEnabled,
  triggerSpin,
  skipNext,
  addProgress,
}) {
  const router = express.Router();

  router.get('/state', (_req, res) => {
    res.json({ ok: true, ...getState() });
  });

  router.post('/toggle', (req, res) => {
    const current = getState();
    const nextEnabled = typeof req.body?.enabled === 'boolean'
      ? req.body.enabled
      : !current.enabled;
    const state = setEnabled(nextEnabled);
    res.json({ ok: true, enabled: state.enabled, state });
  });

  router.post('/trigger', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = triggerSpin({
      pool: body.pool,
      roles: body.roles,
      exclude: body.exclude,
    });
    res.json({ ...result, state: getState() });
  });

  router.post('/skip', (_req, res) => {
    const result = skipNext();
    res.json({ ...result, state: getState() });
  });

  router.post('/progress', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = addProgress({
      donor: body.donor || 'Viewer',
      giftName: body.giftName || 'Hoa hồng',
      count: Math.max(1, Number(body.count ?? body.repeatCount ?? 1) || 1),
      source: 'api_progress',
      force: Boolean(body.force),
    });
    res.json({ ...result, state: getState() });
  });

  return router;
}
