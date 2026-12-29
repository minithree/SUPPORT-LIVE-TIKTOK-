import express from 'express';

/**
 * Express router for controlling the dynamic Discord Voice Bot from /setup.
 * GET /state never returns the raw Discord Bot Token.
 */
export function createDiscordBotRouter({ discordBot, onPersistConfig }) {
  const router = express.Router();

  router.get('/state', (_req, res) => {
    res.json({
      ok: true,
      ...discordBot.getState(),
    });
  });

  router.post('/config', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const state = discordBot.updateConfig({
        token: typeof body.token === 'string' ? body.token : undefined,
        clearToken: body.clearToken === true,
        channelId: body.channelId !== undefined ? body.channelId : undefined,
        sources: body.sources !== undefined ? body.sources : undefined,
      });

      if (typeof onPersistConfig === 'function') {
        onPersistConfig({
          channelId: state.channelId,
          sources: state.sources,
        });
      }

      res.json({ ok: true, ...state });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err?.message || 'Cấu hình Bot Discord không hợp lệ.',
        ...discordBot.getState(),
      });
    }
  });

  router.post('/toggle', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const wantEnabled = typeof body.enabled === 'boolean' ? body.enabled : !discordBot.enabled;

    try {
      if (wantEnabled) {
        const state = await discordBot.start({
          token: typeof body.token === 'string' && body.token.trim() ? body.token : undefined,
          channelId: body.channelId !== undefined ? body.channelId : undefined,
        });
        if (typeof onPersistConfig === 'function') {
          onPersistConfig({
            channelId: state.channelId,
            sources: state.sources,
          });
        }
        res.json({ ok: true, ...state });
      } else {
        const state = await discordBot.stop();
        res.json({ ok: true, ...state });
      }
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err?.message || 'Không thể bật/tắt Bot Discord Voice.',
        ...discordBot.getState(),
      });
    }
  });

  router.post('/skip', (_req, res) => {
    const result = discordBot.skip();
    res.json({
      ok: result.ok,
      reason: result.reason,
      ...result.state,
    });
  });

  router.post('/clear', (req, res) => {
    const stopCurrent = req.body?.stopCurrent !== false;
    const result = discordBot.clearQueue({ stopCurrent });
    res.json({
      ok: true,
      cleared: result.cleared,
      ...result.state,
    });
  });

  return router;
}
