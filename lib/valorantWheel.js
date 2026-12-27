export const MIN_VALORANT_WHEEL_COINS = 50;
export const WHEEL_ROSE_TARGET = 50;
export const DEFAULT_VND_PER_COIN = 350;
export const WHEEL_SPIN_DURATION_MS = 10000;

export const VALORANT_AGENT_ROLES = ['Duelist', 'Initiator', 'Controller', 'Sentinel'];

export const VALORANT_AGENTS_META = [
  // Duelist
  { name: 'Jett', role: 'Duelist', color: '#38bdf8' },
  { name: 'Reyna', role: 'Duelist', color: '#c084fc' },
  { name: 'Phoenix', role: 'Duelist', color: '#fb923c' },
  { name: 'Raze', role: 'Duelist', color: '#f97316' },
  { name: 'Yoru', role: 'Duelist', color: '#60a5fa' },
  { name: 'Neon', role: 'Duelist', color: '#22d3ee' },
  { name: 'Iso', role: 'Duelist', color: '#818cf8' },
  { name: 'Waylay', role: 'Duelist', color: '#f472b6' },
  { name: 'Hush', role: 'Duelist', color: '#94a3b8' },
  // Initiator
  { name: 'Sova', role: 'Initiator', color: '#38bdf8' },
  { name: 'Breach', role: 'Initiator', color: '#f59e0b' },
  { name: 'Skye', role: 'Initiator', color: '#4ade80' },
  { name: 'KAY/O', role: 'Initiator', color: '#60a5fa' },
  { name: 'Fade', role: 'Initiator', color: '#a78bfa' },
  { name: 'Gekko', role: 'Initiator', color: '#a3e635' },
  { name: 'Tejo', role: 'Initiator', color: '#fbbf24' },
  // Controller
  { name: 'Brimstone', role: 'Controller', color: '#ea580c' },
  { name: 'Viper', role: 'Controller', color: '#22c55e' },
  { name: 'Omen', role: 'Controller', color: '#818cf8' },
  { name: 'Astra', role: 'Controller', color: '#c084fc' },
  { name: 'Harbor', role: 'Controller', color: '#2dd4bf' },
  { name: 'Clove', role: 'Controller', color: '#f472b6' },
  { name: 'Miks', role: 'Controller', color: '#38bdf8' },
  // Sentinel
  { name: 'Sage', role: 'Sentinel', color: '#2dd4bf' },
  { name: 'Cypher', role: 'Sentinel', color: '#cbd5e1' },
  { name: 'Killjoy', role: 'Sentinel', color: '#facc15' },
  { name: 'Chamber', role: 'Sentinel', color: '#fbbf24' },
  { name: 'Deadlock', role: 'Sentinel', color: '#94a3b8' },
  { name: 'Vyse', role: 'Sentinel', color: '#a78bfa' },
  { name: 'Veto', role: 'Sentinel', color: '#f87171' },
];

export const VALORANT_AGENTS = VALORANT_AGENTS_META.map((agent) => agent.name);

const AGENT_META_BY_LOWER = new Map(
  VALORANT_AGENTS_META.map((agent) => [agent.name.toLowerCase(), agent])
);

const ROLE_BY_LOWER = new Map(
  VALORANT_AGENT_ROLES.map((role) => [role.toLowerCase(), role])
);

/**
 * @param {unknown} input
 * @returns {string[]}
 */
export function parseListInput(input) {
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * @param {unknown} rolesInput
 * @returns {string[]}
 */
export function normalizeAgentRoles(rolesInput) {
  const tokens = parseListInput(rolesInput);
  const out = [];
  for (const token of tokens) {
    const matched = ROLE_BY_LOWER.get(token.toLowerCase());
    if (matched && !out.includes(matched)) {
      out.push(matched);
    }
  }
  return out;
}

/**
 * @param {unknown} namesInput
 * @returns {string[]}
 */
export function normalizeAgentNames(namesInput) {
  const tokens = parseListInput(namesInput);
  const out = [];
  for (const token of tokens) {
    const meta = AGENT_META_BY_LOWER.get(token.toLowerCase());
    if (meta && !out.includes(meta.name)) {
      out.push(meta.name);
    }
  }
  return out;
}

/**
 * @param {{
 *   pool?: string | string[],
 *   roles?: string | string[],
 *   excludedAgents?: string | string[],
 * }} [opts]
 */
export function buildAgentPool({ pool = [], roles = [], excludedAgents = [] } = {}) {
  const poolTokens = parseListInput(pool);
  const explicitRoles = normalizeAgentRoles(roles);
  const explicitAgentsFromPool = [];
  const rolesFromPool = [];

  for (const token of poolTokens) {
    const roleMatch = ROLE_BY_LOWER.get(token.toLowerCase());
    if (roleMatch) {
      if (!rolesFromPool.includes(roleMatch)) rolesFromPool.push(roleMatch);
      continue;
    }
    const agentMatch = AGENT_META_BY_LOWER.get(token.toLowerCase());
    if (agentMatch && !explicitAgentsFromPool.includes(agentMatch.name)) {
      explicitAgentsFromPool.push(agentMatch.name);
    }
  }

  const activeRoles = explicitRoles.length > 0 ? explicitRoles : rolesFromPool;
  const excludedSet = new Set(normalizeAgentNames(excludedAgents));

  let candidates = VALORANT_AGENTS_META.filter((agent) => {
    if (explicitAgentsFromPool.length > 0 && !explicitAgentsFromPool.includes(agent.name)) {
      return false;
    }
    if (activeRoles.length > 0 && !activeRoles.includes(agent.role)) {
      return false;
    }
    if (excludedSet.has(agent.name)) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    candidates = VALORANT_AGENTS_META.filter((agent) => !excludedSet.has(agent.name));
  }
  if (candidates.length === 0) {
    candidates = [...VALORANT_AGENTS_META];
  }

  return candidates;
}

/**
 * @param {unknown} amountVnd
 * @param {unknown} [vndPerCoin]
 */
export function convertAmountVndToCoins(amountVnd, vndPerCoin = DEFAULT_VND_PER_COIN) {
  const vnd = Number(amountVnd);
  const rate = Math.max(1, Number(vndPerCoin) || DEFAULT_VND_PER_COIN);
  if (!Number.isFinite(vnd) || vnd <= 0) return 0;
  return Math.floor(vnd / rate);
}

/**
 * @param {string} agentName
 */
export function getAgentMeta(agentName) {
  return AGENT_META_BY_LOWER.get(String(agentName || '').trim().toLowerCase()) || VALORANT_AGENTS_META[0];
}

export class ValorantWheelManager {
  /**
   * @param {{
   *   enabled?: boolean,
   *   vndPerCoin?: number,
   *   roles?: string[],
   *   excludedAgents?: string[],
   *   minCoins?: number,
   *   rngFn?: () => number,
   *   nowFn?: () => number,
   * }} [opts]
   */
  constructor({
    enabled = false,
    vndPerCoin = DEFAULT_VND_PER_COIN,
    roles = [],
    excludedAgents = [],
    minCoins = MIN_VALORANT_WHEEL_COINS,
    rngFn = Math.random,
    nowFn = () => Date.now(),
  } = {}) {
    this.enabled = Boolean(enabled);
    this.vndPerCoin = Math.max(1, Math.round(Number(vndPerCoin) || DEFAULT_VND_PER_COIN));
    this.roles = normalizeAgentRoles(roles);
    this.excludedAgents = normalizeAgentNames(excludedAgents);
    this.minCoins = Math.max(1, Math.round(Number(minCoins) || MIN_VALORANT_WHEEL_COINS));
    this.rngFn = rngFn;
    this.nowFn = nowFn;
    /** @type {any[]} */
    this.queue = [];
    /** @type {any | null} */
    this.currentSpin = null;
    /** @type {any | null} */
    this.lastResult = null;
    this.progress = 0;
    this.target = WHEEL_ROSE_TARGET;
    this.seq = 0;
  }

  /** @param {boolean} enabled */
  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    return this.enabled;
  }

  /**
   * @param {{ vndPerCoin?: number, roles?: string[] | string, excludedAgents?: string[] | string }} [opts]
   */
  updateSettings({ vndPerCoin, roles, excludedAgents } = {}) {
    if (vndPerCoin !== undefined) {
      const num = Number(vndPerCoin);
      if (Number.isFinite(num) && num >= 1 && num <= 100000) {
        this.vndPerCoin = Math.round(num);
      }
    }
    if (roles !== undefined) {
      this.roles = normalizeAgentRoles(roles);
    }
    if (excludedAgents !== undefined) {
      this.excludedAgents = normalizeAgentNames(excludedAgents);
    }
    return this.getSettings();
  }

  getSettings() {
    return {
      enabled: this.enabled,
      vndPerCoin: this.vndPerCoin,
      roles: [...this.roles],
      excludedAgents: [...this.excludedAgents],
      minCoins: this.minCoins,
    };
  }

  /**
   * @param {{ pool?: string | string[], roles?: string | string[], exclude?: string | string[] }} [overrides]
   */
  getActivePool(overrides = {}) {
    const roles = overrides.roles !== undefined ? overrides.roles : this.roles;
    const excluded = overrides.exclude !== undefined
      ? [...this.excludedAgents, ...normalizeAgentNames(overrides.exclude)]
      : this.excludedAgents;
    return buildAgentPool({
      pool: overrides.pool,
      roles,
      excludedAgents: excluded,
    });
  }

  /**
   * @param {{
   *   donor?: string,
   *   giftName?: string,
   *   coins?: number,
   *   amount?: number,
   *   amountVnd?: number,
   *   vndPerCoin?: number,
   *   isFinalStreak?: boolean,
   *   force?: boolean,
   *   source?: string,
   *   pool?: string | string[],
   *   roles?: string | string[],
   *   exclude?: string | string[],
   * }} [payload]
   */
  trigger(payload = {}) {
    const force = Boolean(payload.force);
    const isFinalStreak = payload.isFinalStreak !== undefined ? Boolean(payload.isFinalStreak) : true;

    if (!this.enabled && !force) {
      return { ok: false, reason: 'feature_disabled' };
    }

    if (!isFinalStreak && !force) {
      return { ok: false, reason: 'streak_in_progress' };
    }

    const explicitCoins = Number(payload.coins);
    const rawVnd = Number(payload.amountVnd ?? payload.amount ?? 0);
    const rate = Number(payload.vndPerCoin) || this.vndPerCoin;
    const totalCoins = Number.isFinite(explicitCoins) && explicitCoins > 0
      ? Math.round(explicitCoins)
      : convertAmountVndToCoins(rawVnd, rate);

    if (totalCoins < this.minCoins && !force) {
      return { ok: false, reason: 'below_50_coins', totalCoins, minCoins: this.minCoins };
    }

    const poolCandidates = this.getActivePool({
      pool: payload.pool,
      roles: payload.roles,
      exclude: payload.exclude,
    });
    const rawRand = Number(this.rngFn());
    const normalizedRand = Number.isFinite(rawRand) ? Math.min(0.9999999, Math.max(0, rawRand)) : 0;
    const chosen = poolCandidates[Math.floor(normalizedRand * poolCandidates.length)] || VALORANT_AGENTS_META[0];

    const now = this.nowFn();
    this.seq += 1;
    const job = {
      id: `${now}-${this.seq}`,
      donor: String(payload.donor || 'Viewer').trim().slice(0, 80) || 'Viewer',
      giftName: String(payload.giftName || 'Gift').trim().slice(0, 100) || 'Gift',
      coins: totalCoins,
      amountVnd: Number.isFinite(rawVnd) && rawVnd > 0 ? Math.round(rawVnd) : 0,
      source: String(payload.source || 'api').trim().slice(0, 40) || 'api',
      pickedAgent: chosen.name,
      pickedRole: chosen.role,
      pickedColor: chosen.color,
      poolCount: poolCandidates.length,
      status: 'queued_next_match',
      createdAt: new Date(now).toISOString(),
    };

    this.queue.push(job);
    return { ok: true, job, queueLength: this.queue.length };
  }

  /**
   * @param {{ pool?: string | string[], roles?: string | string[], exclude?: string | string[] }} [overrides]
   */
  spinNext(overrides = {}) {
    if (this.currentSpin) {
      return { ok: false, reason: 'spin_in_progress', currentSpin: this.currentSpin };
    }
    if (this.queue.length === 0) {
      return { ok: false, reason: 'queue_empty' };
    }

    const nextJob = this.queue.shift();
    if (!nextJob) {
      return { ok: false, reason: 'queue_empty' };
    }

    // Re-roll against explicit OBS/Setup pool filters if provided
    const hasFilterOverride = Boolean(
      parseListInput(overrides.pool).length > 0 ||
      parseListInput(overrides.roles).length > 0 ||
      parseListInput(overrides.exclude).length > 0
    );
    if (hasFilterOverride) {
      const poolCandidates = this.getActivePool(overrides);
      const isStillValid = poolCandidates.some((a) => a.name === nextJob.pickedAgent);
      if (!isStillValid) {
        const rawRand = Number(this.rngFn());
        const normalizedRand = Number.isFinite(rawRand) ? Math.min(0.9999999, Math.max(0, rawRand)) : 0;
        const rePicked = poolCandidates[Math.floor(normalizedRand * poolCandidates.length)] || VALORANT_AGENTS_META[0];
        nextJob.pickedAgent = rePicked.name;
        nextJob.pickedRole = rePicked.role;
        nextJob.pickedColor = rePicked.color;
        nextJob.poolCount = poolCandidates.length;
      }
    }

    const now = this.nowFn();
    this.currentSpin = {
      ...nextJob,
      status: 'spinning',
      startedAt: new Date(now).toISOString(),
      spinDurationMs: WHEEL_SPIN_DURATION_MS,
      spinNonce: now,
    };

    return { ok: true, job: this.currentSpin, queueLength: this.queue.length };
  }

  /**
   * @param {string} [jobId]
   */
  completeSpin(jobId) {
    if (!this.currentSpin) return null;
    if (jobId && this.currentSpin.id !== jobId) return null;

    const now = this.nowFn();
    const completed = {
      ...this.currentSpin,
      status: 'completed',
      completedAt: new Date(now).toISOString(),
    };
    this.lastResult = completed;
    this.currentSpin = null;
    return completed;
  }

  /**
   * Accumulate Rose / TikTok gifts toward the 50-gift spin threshold.
   * Preserves remainder when crossing multiples of 50 (`while (progress >= 50)`).
   * @param {{
   *   donor?: string,
   *   giftName?: string,
   *   count?: number,
   *   source?: string,
   *   force?: boolean,
   * }} [payload]
   */
  addRoseProgress(payload = {}) {
    const force = Boolean(payload.force);
    if (!this.enabled && !force) {
      return { ok: false, reason: 'feature_disabled', progress: this.progress, target: this.target, addedSpins: 0, jobs: [] };
    }

    const safeCount = Math.max(1, Math.floor(Number(payload.count) || 1));
    this.progress += safeCount;

    /** @type {any[]} */
    const createdJobs = [];
    while (this.progress >= this.target) {
      this.progress -= this.target;
      const queued = this.trigger({
        donor: payload.donor || 'Viewer',
        giftName: `${payload.giftName || 'Hoa hồng'} (Đủ ${this.target})`,
        coins: this.minCoins,
        isFinalStreak: true,
        force: true,
        source: payload.source || 'rose_progress',
      });
      if (queued.ok && queued.job) {
        createdJobs.push(queued.job);
      }
    }

    return {
      ok: true,
      progress: this.progress,
      target: this.target,
      addedSpins: createdJobs.length,
      jobs: createdJobs,
      queueLength: this.queue.length,
    };
  }

  /**
   * Skip the first waiting spin job in wheelQueue (/valorant/skip).
   */
  skipNext() {
    if (this.queue.length === 0) {
      return { ok: false, reason: 'queue_empty' };
    }
    const skipped = this.queue.shift();
    return {
      ok: true,
      skipped,
      queueLength: this.queue.length,
    };
  }

  clearQueue() {
    const cleared = this.queue.length + (this.currentSpin ? 1 : 0);
    this.queue = [];
    this.currentSpin = null;
    return cleared;
  }

  /**
   * @param {{ pool?: string | string[], roles?: string | string[], exclude?: string | string[] }} [overrides]
   */
  getState(overrides = {}) {
    const activePool = this.getActivePool(overrides).map((a) => a.name);
    return {
      enabled: this.enabled,
      vndPerCoin: this.vndPerCoin,
      minCoins: this.minCoins,
      progress: this.progress,
      target: this.target,
      roles: [...this.roles],
      excludedAgents: [...this.excludedAgents],
      activePool,
      queue: [...this.queue],
      wheelQueue: [...this.queue],
      queueLength: this.queue.length,
      currentSpin: this.currentSpin ? { ...this.currentSpin } : null,
      lastResult: this.lastResult ? { ...this.lastResult } : null,
      agents: VALORANT_AGENTS_META,
    };
  }
}

const WHEEL_COUNT_GIFT_ALIASES = new Set([
  'rose',
  'hoa hong',
  'tiktok',
  'logo tiktok',
  'tiktok logo',
]);

/**
 * Strip Vietnamese diacritics, punctuation, and extra spaces for strict normalized matching.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeGiftKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strict match for Rose (Hoa hồng) or TikTok (Logo TikTok) wheel progress gifts.
 * @param {unknown} giftName
 * @returns {boolean}
 */
export function isWheelProgressGift(giftName) {
  const key = normalizeGiftKey(giftName);
  if (!key) return false;
  return WHEEL_COUNT_GIFT_ALIASES.has(key);
}

