// Sistema Multi-Agente Prognostik: 5 agentes autónomos especializados, cada um com
// banca simulada própria (100€), estratégia, histórico de apostas e aprendizagem diária.
import { existsSync, readFileSync } from 'node:fs';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

export const oddTier = (o) => (o < 1.5 ? 'fav' : o < 2.15 ? 'mid' : 'dog');
export const SPECIAL_MARKETS = new Set(['corners', 'cards', 'sot', 'btts', 'team_totals']);
export const segKey = (p) => {
  const m = ['totals', 'dc', 'dnb', 'spreads', 'btts', 'team_totals', 'corners', 'cards', 'sot'].includes(p.market) ? p.market : 'h2h';
  return `${p.sport}|${m}|${oddTier(p.odd)}`;
};

const SPORT = { B: 'Basquetebol', F: 'Futebol', T: 'Ténis' };
const MKT = {
  h2h: 'Vencedor',
  totals: 'Totais',
  dc: 'Dupla Hipótese',
  dnb: 'Empate Anula',
  spreads: 'Handicap/Spread',
  btts: 'Ambas Marcam',
  team_totals: 'Golos Equipa',
  corners: 'Cantos',
  cards: 'Cartões',
  sot: 'Remates Baliza',
};
const TIER = { fav: 'favoritos <1.50', mid: 'odds 1.50–2.15', dog: 'underdogs >2.15' };
export const PILLAR_KEYS = ['form', 'off', 'def', 'home', 'inj', 'h2hRest'];
export const PILLAR_LABELS = { form: 'Forma U5', off: 'Ataque/xG', def: 'Defesa', home: 'Fator Casa', inj: 'Boletim Médico', h2hRest: 'H2H/Fadiga' };
export function segLabel(k) {
  const [s, m, t] = k.split('|');
  return `${SPORT[s] || s} · ${MKT[m] || m} · ${TIER[t] || t}`;
}

export const AGENT_PROFILES = [
  {
    id: 'conservador',
    name: 'O Conservador',
    icon: '🛡️',
    color: '#38bdf8',
    role: 'Alta probabilidade, proteção contra empate (1X/X2/DNB) e baixa variância.',
    basePillarWeights: { form: 1.15, off: 0.95, def: 1.25, home: 1.15, inj: 1.35, h2hRest: 1.20 },
    baseStrategy: {
      minProb: 0.6,
      minEdge: -0.01,
      minOdd: 1.22,
      maxOdd: 1.75,
      stakePct: 0.08,
      picksPerDay: 3,
      sports: ['B', 'F', 'T'],
      mode: 'singles',
      weights: {},
    },
  },
  {
    id: 'valor',
    name: 'Caçador de Valor',
    icon: '💎',
    color: '#10b981',
    role: 'Especialista em +EV, CLV, Steam Moves e mercados alternativos (Cantos, Cartões, BTTS, Remates).',
    basePillarWeights: { form: 0.85, off: 1.05, def: 1.00, home: 0.90, inj: 1.30, h2hRest: 1.15 },
    baseStrategy: {
      minProb: 0.34,
      minEdge: 0.012,
      minOdd: 1.45,
      maxOdd: 3.6,
      stakePct: 0.07,
      picksPerDay: 5,
      sports: ['B', 'F', 'T'],
      mode: 'singles',
      weights: {},
    },
  },
  {
    id: 'futebol',
    name: 'Especialista Futebol',
    icon: '⚽',
    color: '#22c55e',
    role: 'Foco exclusivo em futebol (1X2, 1X/X2, DNB, Golos, BTTS, Cantos, Cartões, Remates e Golos de Equipa).',
    basePillarWeights: { form: 1.05, off: 1.30, def: 1.25, home: 1.25, inj: 1.10, h2hRest: 0.95 },
    baseStrategy: {
      minProb: 0.38,
      minEdge: 0.005,
      minOdd: 1.4,
      maxOdd: 3.2,
      stakePct: 0.07,
      picksPerDay: 4,
      sports: ['F'],
      mode: 'singles',
      weights: {},
    },
  },
  {
    id: 'basket',
    name: 'Especialista Basket',
    icon: '🏀',
    color: '#f97316',
    role: 'Foco exclusivo em NBA e EuroLeague (Vencedor, Spreads NBA e Totais de pontos).',
    basePillarWeights: { form: 0.80, off: 1.30, def: 1.15, home: 1.05, inj: 1.45, h2hRest: 1.45 },
    baseStrategy: {
      minProb: 0.44,
      minEdge: 0.003,
      minOdd: 1.35,
      maxOdd: 2.85,
      stakePct: 0.07,
      picksPerDay: 3,
      sports: ['B'],
      mode: 'singles',
      weights: {},
    },
  },
  {
    id: 'combinadas',
    name: 'Estrategista Combinadas',
    icon: '🎯',
    color: '#a855f7',
    role: 'Constrói 1–2 combinadas diárias sem correlação (1X/X2, BTTS, Cantos, Golos e Totais).',
    basePillarWeights: { form: 1.10, off: 1.05, def: 1.15, home: 1.15, inj: 1.25, h2hRest: 1.15 },
    baseStrategy: {
      minProb: 0.52,
      minEdge: -0.005,
      minOdd: 1.22,
      maxOdd: 2.15,
      stakePct: 0.055,
      picksPerDay: 2,
      sports: ['B', 'F', 'T'],
      mode: 'combos',
      weights: {},
    },
  },
];

function createEmptyBrain(profile) {
  return {
    pillarWeights: { ...(profile?.basePillarWeights || { form: 1, off: 1, def: 1, home: 1, inj: 1, h2hRest: 1 }) },
    leagueWeights: {},
    marketWeights: {},
    brierModel: 0,
    brierMarket: 0,
    logLossModel: 0,
    logLossMarket: 0,
    evalCount: 0,
    ownEvalCount: 0,
    shadowEvalCount: 0,
    episodicMemory: [],
    trainedIds: [],
  };
}

function createAgentEntry(profile) {
  return {
    id: profile.id,
    name: profile.name,
    icon: profile.icon,
    color: profile.color,
    role: profile.role,
    bankStart: 100,
    bankCurrent: 100,
    stats: {
      greens: 0,
      reds: 0,
      voids: 0,
      pending: 0,
      staked: 0,
      pnl: 0,
      roi: 0,
      winRate: 0,
    },
    strategy: {
      ...profile.baseStrategy,
      sports: [...profile.baseStrategy.sports],
      weights: {},
    },
    learning: {
      highFund: { n: 0, w: 0, pnl: 0 },
      lowFund: { n: 0, w: 0, pnl: 0 },
      totalUpdates: 0,
      lastLearnedAt: null,
    },
    brain: createEmptyBrain(profile),
    bankHistory: [],
    journal: [],
  };
}

export function createEmptyAgentsState() {
  return {
    updatedAt: Date.now(),
    agents: AGENT_PROFILES.map(createAgentEntry),
  };
}

export function loadAgents(path) {
  const fresh = createEmptyAgentsState();
  if (!existsSync(path)) return fresh;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const byId = new Map(Array.isArray(raw?.agents) ? raw.agents.map((a) => [a.id, a]) : []);
    const agents = AGENT_PROFILES.map((profile) => {
      const prev = byId.get(profile.id);
      if (!prev) return createAgentEntry(profile);
      const prevStake = Number(prev.strategy?.stakePct);
      // Migrar automaticamente a escala antiga (1%–2%) para gestão 5€–10€ sem perder bancas nem histórico
      const migratedStake = Number.isFinite(prevStake) && prevStake >= 0.035 ? prevStake : profile.baseStrategy.stakePct;
      const baseLearning = createAgentEntry(profile).learning;
      const baseBrain = createEmptyBrain(profile);
      const prevBrain = prev.brain || {};
      return {
        ...createAgentEntry(profile),
        ...prev,
        id: profile.id,
        name: profile.name,
        icon: profile.icon,
        color: profile.color,
        role: profile.role,
        strategy: {
          ...profile.baseStrategy,
          ...(prev.strategy || {}),
          stakePct: migratedStake,
          picksPerDay: Math.max(Number(prev.strategy?.picksPerDay) || 0, profile.baseStrategy.picksPerDay),
          sports: [...profile.baseStrategy.sports],
          mode: profile.baseStrategy.mode,
          weights: { ...(prev.strategy?.weights || {}) },
        },
        learning: {
          ...baseLearning,
          ...(prev.learning || {}),
          highFund: { ...baseLearning.highFund, ...(prev.learning?.highFund || {}) },
          lowFund: { ...baseLearning.lowFund, ...(prev.learning?.lowFund || {}) },
        },
        brain: {
          ...baseBrain,
          ...prevBrain,
          pillarWeights: { ...baseBrain.pillarWeights, ...(prevBrain.pillarWeights || {}) },
          leagueWeights: { ...(prevBrain.leagueWeights || {}) },
          marketWeights: { ...(prevBrain.marketWeights || {}) },
          episodicMemory: Array.isArray(prevBrain.episodicMemory) ? prevBrain.episodicMemory : [],
          trainedIds: Array.isArray(prevBrain.trainedIds) ? prevBrain.trainedIds : [],
        },
        stats: { ...createAgentEntry(profile).stats, ...(prev.stats || {}) },
        bankHistory: Array.isArray(prev.bankHistory) ? prev.bankHistory : [],
        journal: Array.isArray(prev.journal) ? prev.journal : [],
      };
    });
    return { updatedAt: raw?.updatedAt || Date.now(), agents };
  } catch {
    return fresh;
  }
}

export const segWeight = (agent, p) => agent?.strategy?.weights?.[segKey(p)] ?? 1;

// Ténis: só torneios oficiais com resultados verificáveis (sem ITF nem exibições).
export const isVerifiableCandidate = (c) =>
  c.refSource !== 'Power De-Vig' &&
  !(c.sport === 'T' && c.market === 'totals') &&
  (c.sport !== 'T' ||
    (/atp|wta|united cup|grand slam|davis|billie/i.test(c.league || '') &&
      !/exhibition|itf|utr/i.test(c.league || '')));

function extractFormStr(team) {
  if (!team) return '';
  if (typeof team.form === 'string' && team.form.trim()) return team.form.trim().toUpperCase().slice(-5);
  if (Array.isArray(team.recentGames) && team.recentGames.length) {
    return team.recentGames.map((g) => String(g?.res || '')[0] || '').join('').toUpperCase().slice(-5);
  }
  if (Array.isArray(team.last5) && team.last5.length) {
    return team.last5.map((x) => String(x || '').trim()[0] || '').filter((c) => /[WDL]/.test(c)).join('').toUpperCase().slice(-5);
  }
  return '';
}

function formScoreOf(formStr) {
  if (!formStr) return null;
  const arr = [...formStr].filter((c) => c === 'W' || c === 'D' || c === 'L');
  if (!arr.length) return null;
  const pts = arr.reduce((s, c) => s + (c === 'W' ? 1 : c === 'D' ? 0.45 : 0), 0);
  return pts / arr.length;
}

const ptForm = (f) => String(f || '').replaceAll('W', 'V').replaceAll('D', 'E').replaceAll('L', 'D');

function parseWinRate(rec) {
  if (!rec || typeof rec !== 'string') return null;
  const parts = rec.split('-').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
  if (parts.length < 2) return null;
  const tot = parts.reduce((a, b) => a + b, 0);
  if (tot < 2) return null;
  const w = parts[0];
  const d = parts.length === 3 ? parts[1] : 0;
  return (w + 0.4 * d) / tot;
}

/**
 * Avalia os 6 pilares fundamentais (Forma, Ataque/Eficiência, Defesa,
 * Fator Casa/Fora, Classificação e Impacto Real do Boletim Médico) e
 * calcula o ajuste de probabilidade/EV + Score Fundamental (0–100).
 */
export function computeContextAdjustment(candidate, ctx, agent = null) {
  if (!ctx) {
    return {
      pAdj: candidate.pModel,
      evAdj: candidate.ev,
      delta: 0,
      fundScore: 50,
      formNote: null,
      backedForm: null,
      backedInjScore: 0,
      scouting: null,
    };
  }
  const h = ctx.home || {};
  const a = ctx.away || {};
  const hs = h.stats || {};
  const as = a.stats || {};
  const sp = candidate.sport;
  const side = candidate.side;
  const dir = (side === 'home' || side === 'dc1x' || side === '1x') ? 1 : (side === 'away' || side === 'dcx2' || side === 'x2') ? -1 : 0;
  const reasons = [];

  // 1) Forma recente (últimos 5 jogos)
  const hfStr = extractFormStr(h);
  const afStr = extractFormStr(a);
  const fh = formScoreOf(hfStr);
  const fa = formScoreOf(afStr);
  let formDelta = 0;
  let backedForm = null;
  if (fh != null && fa != null && dir) {
    formDelta = clamp((fh - fa) * dir * 0.04, -0.032, 0.032);
    backedForm = dir === 1 ? fh : fa;
    if (Math.abs(formDelta) >= 0.008) {
      reasons.push(`Forma U5: ${ptForm(hfStr)} vs ${ptForm(afStr)}`);
    }
  }

  // 2) Ataque & Eficiência (remates à baliza, posse, FG%, 3P%)
  let offDelta = 0;
  if (sp === 'F') {
    const hSot = Number(hs.sotF), aSot = Number(as.sotF);
    const hSh = Number(hs.shotsF), aSh = Number(as.shotsF);
    const hPoss = Number(hs.poss), aPoss = Number(as.poss);
    const hF = Number(h.avgF), aF = Number(a.avgF);
    const hA = Number(h.avgA), aA = Number(a.avgA);
    if (candidate.market === 'corners' && candidate.line != null) {
      const hC = Number(hs.corners), aC = Number(as.corners);
      const hCA = Number(hs.cornersA), aCA = Number(as.cornersA);
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hC) && Number.isFinite(aC)) {
        const est = (Number.isFinite(hCA) && Number.isFinite(aCA)) ? ((hC + aCA) / 2 + (aC + hCA) / 2) : (hC + aC);
        const diff = est - Number(candidate.line);
        const shF = Number.isFinite(hSh) && Number.isFinite(aSh) ? clamp((hSh + aSh - 25) / 14, -1, 1) * 0.010 : 0;
        offDelta = clamp((clamp(diff / 3.2, -1, 1) * 0.028 + shF) * dirO, -0.036, 0.036);
        reasons.push(`🚩 Cantos U3: Casa ${hC} + Fora ${aC} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'cards' && candidate.line != null) {
      const hCd = Number(hs.cardsF), aCd = Number(as.cardsF);
      const hCdA = Number(hs.cardsA), aCdA = Number(as.cardsA);
      const hFl = Number(hs.foulsF), aFl = Number(as.foulsF);
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hCd) && Number.isFinite(aCd)) {
        const est = (Number.isFinite(hCdA) && Number.isFinite(aCdA)) ? ((hCd + aCdA) / 2 + (aCd + hCdA) / 2) : (hCd + aCd);
        const diff = est - Number(candidate.line);
        const flSig = (Number.isFinite(hFl) && Number.isFinite(aFl)) ? clamp((hFl + aFl - 22) / 10, -1, 1) * 0.012 : 0;
        offDelta = clamp((clamp(diff / 1.8, -1, 1) * 0.026 + flSig) * dirO, -0.036, 0.036);
        reasons.push(`🟨 Cartões U3: Casa ${hCd} + Fora ${aCd} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'sot' && candidate.line != null) {
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hSot) && Number.isFinite(aSot)) {
        const hSotA = Number(hs.sotA), aSotA = Number(as.sotA);
        const est = (Number.isFinite(hSotA) && Number.isFinite(aSotA)) ? ((hSot + aSotA) / 2 + (aSot + hSotA) / 2) : (hSot + aSot);
        const diff = est - Number(candidate.line);
        offDelta = clamp(clamp(diff / 3.0, -1, 1) * 0.030 * dirO, -0.036, 0.036);
        reasons.push(`🎯 Remates baliza U3: ${hSot} + ${aSot} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'btts') {
      const hB = Number(hs.bttsRate), aB = Number(as.bttsRate);
      const hCs = Number(hs.csRate), aCs = Number(as.csRate);
      const dirY = side === 'no' ? -1 : 1;
      let sig = 0;
      if (Number.isFinite(hB) && Number.isFinite(aB)) sig += clamp(((hB + aB) / 2 - 52) / 38, -1, 1) * 0.022;
      if (Number.isFinite(hCs) && Number.isFinite(aCs)) sig += clamp((32 - (hCs + aCs) / 2) / 32, -1, 1) * 0.012;
      if (Number.isFinite(hF) && Number.isFinite(aF) && Number.isFinite(hA) && Number.isFinite(aA)) {
        sig += clamp(((hF + hA + aF + aA) / 2 - 2.65) / 2.2, -1, 1) * 0.016;
      }
      offDelta = clamp(sig * dirY, -0.036, 0.036);
      if (Number.isFinite(hB) && Number.isFinite(aB)) {
        reasons.push(`⚽ BTTS U5: ${hB}% vs ${aB}%${Number.isFinite(hF) && Number.isFinite(aF) ? ` · ${(hF + aF).toFixed(1)} g/j` : ''}`);
      }
    } else if (candidate.market === 'team_totals' && candidate.line != null) {
      const isAway = String(side || '').startsWith('away');
      const att = isAway ? aF : hF;
      const def = isAway ? hA : aA;
      const sotAtt = isAway ? aSot : hSot;
      const sotDef = isAway ? Number(hs.sotA) : Number(as.sotA);
      const dirO = String(side || '').includes('under') ? -1 : 1;
      let sig = 0;
      if (Number.isFinite(att) && Number.isFinite(def)) {
        const est = (att + def) / 2;
        sig += clamp((est - Number(candidate.line)) / 1.4, -1, 1) * 0.026;
        reasons.push(`🥅 Ataque ${att} g/j vs defesa ${def} g/j (est. ${est.toFixed(1)})`);
      }
      if (Number.isFinite(sotAtt) && Number.isFinite(sotDef)) {
        sig += clamp(((sotAtt + sotDef) / 2 - 4.2) / 3.2, -1, 1) * 0.014;
      }
      offDelta = clamp(sig * dirO, -0.036, 0.036);
    } else if (candidate.market === 'totals' && candidate.line != null) {
      let totSig = 0;
      if (Number.isFinite(hF) && Number.isFinite(hA) && Number.isFinite(aF) && Number.isFinite(aA)) {
        const est = (hF + hA + aF + aA) / 2;
        totSig += clamp((est - Number(candidate.line)) / 2.8, -1, 1) * 0.025;
      }
      if (Number.isFinite(hSot) && Number.isFinite(aSot)) {
        const sotSum = hSot + aSot;
        totSig += clamp((sotSum - 8.5) / 5.5, -1, 1) * 0.020;
        reasons.push(`Remates à baliza/j: ${(sotSum).toFixed(1)} (${hSot} + ${aSot})`);
      }
      offDelta = clamp(totSig * (side === 'over' ? 1 : -1), -0.035, 0.035);
    } else if (dir) {
      let s = 0;
      if (Number.isFinite(hSot) && Number.isFinite(aSot)) {
        s += clamp((hSot - aSot) / 5.0, -1, 1) * 0.022;
        reasons.push(`Remates à baliza: ${hSot} vs ${aSot}/j`);
      } else if (Number.isFinite(hSh) && Number.isFinite(aSh)) {
        s += clamp((hSh - aSh) / 10.0, -1, 1) * 0.015;
      }
      if (Number.isFinite(hPoss) && Number.isFinite(aPoss)) {
        s += clamp((hPoss - aPoss) / 28, -1, 1) * 0.010;
      }
      if (Number.isFinite(hF) && Number.isFinite(aF)) {
        s += clamp((hF - aF) / 2.8, -1, 1) * 0.014;
      }
      offDelta = clamp(s * dir, -0.035, 0.035);
    }
  } else if (sp === 'B') {
    const hFg = Number(hs.fgPct), aFg = Number(as.fgPct);
    const h3p = Number(hs.fg3Pct), a3p = Number(as.fg3Pct);
    const hPpg = Number(hs.ppg ?? h.avgF), aPpg = Number(as.ppg ?? a.avgF);
    const hOpp = Number(hs.oppg ?? h.avgA), aOpp = Number(as.oppg ?? a.avgA);
    if (candidate.market === 'corners' && candidate.line != null) {
      const hC = Number(hs.corners), aC = Number(as.corners);
      const hCA = Number(hs.cornersA), aCA = Number(as.cornersA);
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hC) && Number.isFinite(aC)) {
        const est = (Number.isFinite(hCA) && Number.isFinite(aCA)) ? ((hC + aCA) / 2 + (aC + hCA) / 2) : (hC + aC);
        const diff = est - Number(candidate.line);
        const shF = Number.isFinite(hSh) && Number.isFinite(aSh) ? clamp((hSh + aSh - 25) / 14, -1, 1) * 0.010 : 0;
        offDelta = clamp((clamp(diff / 3.2, -1, 1) * 0.028 + shF) * dirO, -0.036, 0.036);
        reasons.push(`🚩 Cantos U3: Casa ${hC} + Fora ${aC} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'cards' && candidate.line != null) {
      const hCd = Number(hs.cardsF), aCd = Number(as.cardsF);
      const hCdA = Number(hs.cardsA), aCdA = Number(as.cardsA);
      const hFl = Number(hs.foulsF), aFl = Number(as.foulsF);
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hCd) && Number.isFinite(aCd)) {
        const est = (Number.isFinite(hCdA) && Number.isFinite(aCdA)) ? ((hCd + aCdA) / 2 + (aCd + hCdA) / 2) : (hCd + aCd);
        const diff = est - Number(candidate.line);
        const flSig = (Number.isFinite(hFl) && Number.isFinite(aFl)) ? clamp((hFl + aFl - 22) / 10, -1, 1) * 0.012 : 0;
        offDelta = clamp((clamp(diff / 1.8, -1, 1) * 0.026 + flSig) * dirO, -0.036, 0.036);
        reasons.push(`🟨 Cartões U3: Casa ${hCd} + Fora ${aCd} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'sot' && candidate.line != null) {
      const dirO = side === 'under' ? -1 : 1;
      if (Number.isFinite(hSot) && Number.isFinite(aSot)) {
        const hSotA = Number(hs.sotA), aSotA = Number(as.sotA);
        const est = (Number.isFinite(hSotA) && Number.isFinite(aSotA)) ? ((hSot + aSotA) / 2 + (aSot + hSotA) / 2) : (hSot + aSot);
        const diff = est - Number(candidate.line);
        offDelta = clamp(clamp(diff / 3.0, -1, 1) * 0.030 * dirO, -0.036, 0.036);
        reasons.push(`🎯 Remates baliza U3: ${hSot} + ${aSot} (est. ${est.toFixed(1)} vs ${candidate.line})`);
      }
    } else if (candidate.market === 'btts') {
      const hB = Number(hs.bttsRate), aB = Number(as.bttsRate);
      const hCs = Number(hs.csRate), aCs = Number(as.csRate);
      const dirY = side === 'no' ? -1 : 1;
      let sig = 0;
      if (Number.isFinite(hB) && Number.isFinite(aB)) sig += clamp(((hB + aB) / 2 - 52) / 38, -1, 1) * 0.022;
      if (Number.isFinite(hCs) && Number.isFinite(aCs)) sig += clamp((32 - (hCs + aCs) / 2) / 32, -1, 1) * 0.012;
      if (Number.isFinite(hF) && Number.isFinite(aF) && Number.isFinite(hA) && Number.isFinite(aA)) {
        sig += clamp(((hF + hA + aF + aA) / 2 - 2.65) / 2.2, -1, 1) * 0.016;
      }
      offDelta = clamp(sig * dirY, -0.036, 0.036);
      if (Number.isFinite(hB) && Number.isFinite(aB)) {
        reasons.push(`⚽ BTTS U5: ${hB}% vs ${aB}%${Number.isFinite(hF) && Number.isFinite(aF) ? ` · ${(hF + aF).toFixed(1)} g/j` : ''}`);
      }
    } else if (candidate.market === 'team_totals' && candidate.line != null) {
      const isAway = String(side || '').startsWith('away');
      const att = isAway ? aF : hF;
      const def = isAway ? hA : aA;
      const sotAtt = isAway ? aSot : hSot;
      const sotDef = isAway ? Number(hs.sotA) : Number(as.sotA);
      const dirO = String(side || '').includes('under') ? -1 : 1;
      let sig = 0;
      if (Number.isFinite(att) && Number.isFinite(def)) {
        const est = (att + def) / 2;
        sig += clamp((est - Number(candidate.line)) / 1.4, -1, 1) * 0.026;
        reasons.push(`🥅 Ataque ${att} g/j vs defesa ${def} g/j (est. ${est.toFixed(1)})`);
      }
      if (Number.isFinite(sotAtt) && Number.isFinite(sotDef)) {
        sig += clamp(((sotAtt + sotDef) / 2 - 4.2) / 3.2, -1, 1) * 0.014;
      }
      offDelta = clamp(sig * dirO, -0.036, 0.036);
    } else if (candidate.market === 'totals' && candidate.line != null) {
      let totSig = 0;
      if (Number.isFinite(hPpg) && Number.isFinite(hOpp) && Number.isFinite(aPpg) && Number.isFinite(aOpp)) {
        const est = (hPpg + hOpp + aPpg + aOpp) / 2;
        totSig += clamp((est - Number(candidate.line)) / 24, -1, 1) * 0.026;
      }
      if (Number.isFinite(h3p) && Number.isFinite(a3p)) {
        const avg3 = (h3p + a3p) / 2;
        totSig += clamp((avg3 - 35.5) / 6, -1, 1) * 0.014;
        reasons.push(`Triplos 3P%: ${h3p}% vs ${a3p}%`);
      }
      offDelta = clamp(totSig * (side === 'over' ? 1 : -1), -0.035, 0.035);
    } else if (dir) {
      let s = 0;
      if (Number.isFinite(hFg) && Number.isFinite(aFg)) {
        s += clamp((hFg - aFg) / 9, -1, 1) * 0.018;
      }
      if (Number.isFinite(h3p) && Number.isFinite(a3p)) {
        s += clamp((h3p - a3p) / 8, -1, 1) * 0.016;
        reasons.push(`FG%/3P%: ${Number.isFinite(hFg) ? hFg + '%/' : ''}${h3p}% vs ${Number.isFinite(aFg) ? aFg + '%/' : ''}${a3p}%`);
      }
      if (Number.isFinite(hPpg) && Number.isFinite(aPpg)) {
        s += clamp((hPpg - aPpg) / 22, -1, 1) * 0.012;
      }
      if (candidate.market === 'spreads' && candidate.line != null && Number.isFinite(hPpg) && Number.isFinite(hOpp) && Number.isFinite(aPpg) && Number.isFinite(aOpp)) {
        const marginEst = (hPpg - hOpp) - (aPpg - aOpp);
        const edgeMargin = (side === 'home' ? marginEst : -marginEst) + Number(candidate.line);
        s += clamp(edgeMargin / 16, -1, 1) * 0.024;
        reasons.push(`Spread vs margem est.: ${edgeMargin >= 0 ? '+' : ''}${edgeMargin.toFixed(1)} pts`);
      }
      if (Number.isFinite(Number(hs.ast)) && Number.isFinite(Number(as.ast)) && Number.isFinite(Number(hs.tov)) && Number.isFinite(Number(as.tov))) {
        s += clamp(((Number(hs.ast) - Number(hs.tov)) - (Number(as.ast) - Number(as.tov))) / 12, -1, 1) * 0.008;
      }
      offDelta = clamp(s * (candidate.market === 'spreads' ? 1 : dir), -0.038, 0.038);
    }
  }

  // 3) Defesa (golos/pontos sofridos, remates concedidos, clean sheets, ressaltos/roubos)
  let defDelta = 0;
  if (dir) {
    if (sp === 'F') {
      let s = 0;
      const hA = Number(h.avgA), aA = Number(a.avgA);
      const hSotA = Number(hs.sotA), aSotA = Number(as.sotA);
      const hCs = Number(hs.csRate), aCs = Number(as.csRate);
      if (Number.isFinite(hA) && Number.isFinite(aA)) s += clamp((aA - hA) / 2.6, -1, 1) * 0.018;
      if (Number.isFinite(hSotA) && Number.isFinite(aSotA)) s += clamp((aSotA - hSotA) / 5.0, -1, 1) * 0.014;
      if (Number.isFinite(hCs) && Number.isFinite(aCs)) s += clamp((hCs - aCs) / 80, -1, 1) * 0.010;
      defDelta = clamp(s * dir, -0.035, 0.035);
      if (Math.abs(defDelta) >= 0.008 && Number.isFinite(hA) && Number.isFinite(aA)) {
        reasons.push(`Defesa (golos sofr./j): ${hA} vs ${aA}`);
      }
    } else if (sp === 'B') {
      let s = 0;
      const hOpp = Number(hs.oppg ?? h.avgA), aOpp = Number(as.oppg ?? a.avgA);
      if (Number.isFinite(hOpp) && Number.isFinite(aOpp)) {
        s += clamp((aOpp - hOpp) / 22, -1, 1) * 0.022;
        if (Math.abs(aOpp - hOpp) >= 4) reasons.push(`Defesa (pts sofr./j): ${hOpp} vs ${aOpp}`);
      }
      if (Number.isFinite(Number(hs.reb)) && Number.isFinite(Number(as.reb))) {
        s += clamp((Number(hs.reb) - Number(as.reb)) / 10, -1, 1) * 0.010;
      }
      if (Number.isFinite(Number(hs.stl)) && Number.isFinite(Number(as.stl))) {
        s += clamp(((Number(hs.stl) + (Number(hs.blk) || 0)) - (Number(as.stl) + (Number(as.blk) || 0))) / 5, -1, 1) * 0.008;
      }
      defDelta = clamp(s * dir, -0.035, 0.035);
    }
  }

  // 4) Fator Casa / Fora & Classificação
  let homeDelta = 0;
  if (dir) {
    const hWr = parseWinRate(h.splitRec);
    const aWr = parseWinRate(a.splitRec);
    if (hWr != null && aWr != null) {
      homeDelta += clamp((hWr - aWr) * 0.035, -0.020, 0.020) * dir;
      if (Math.abs(hWr - aWr) >= 0.25) reasons.push(`Fator casa/fora: ${h.splitRec} vs ${a.splitRec}`);
    }
    if (h.rank != null && a.rank != null) {
      homeDelta += clamp((a.rank - h.rank) / 28, -0.012, 0.012) * dir;
    }
    homeDelta = clamp(homeDelta, -0.025, 0.025);
  }

  // 5) Boletim Médico & Impacto Real de Lesões (Estrela vs Rotação vs Suplente + % da equipa em falta)
  const hInj = Number(h.injuryImpact?.score) || (h.injuries || []).filter((x) => /out|suspended/i.test(x?.status || '')).length * 0.8;
  const aInj = Number(a.injuryImpact?.score) || (a.injuries || []).filter((x) => /out|suspended/i.test(x?.status || '')).length * 0.8;
  const hMiss = Number(h.injuryImpact?.missingSharePct) || 0;
  const aMiss = Number(a.injuryImpact?.missingSharePct) || 0;
  let injDelta = 0;
  let backedInjScore = 0;
  if (dir) {
    injDelta = clamp((aInj - hInj) * 0.013 * dir, -0.050, 0.050);
    backedInjScore = dir === 1 ? hInj : aInj;
    if (hMiss + aMiss >= 8) {
      reasons.push(`Médico: casa ${Math.round(hMiss)}% vs fora ${Math.round(aMiss)}% em falta (imp. ${hInj.toFixed(1)} vs ${aInj.toFixed(1)})`);
    } else if (hInj + aInj >= 1.2) {
      reasons.push(`Médico: casa ${hInj.toFixed(1)} vs fora ${aInj.toFixed(1)} imp.`);
    }
  } else if (candidate.market === 'totals' && (hInj + aInj >= 3.5)) {
    injDelta = side === 'under' ? 0.015 : -0.015;
    reasons.push(`Baixas relevantes travam ritmo ofensivo`);
  }

  // 6) Confronto Direto (H2H) & Descanso / Fadiga (Back-to-Back NBA / Congestão Futebol)
  let h2hRestDelta = 0;
  if (ctx.h2h?.total >= 2 && dir) {
    const h2hDiff = (Number(ctx.h2h.homeWins) - Number(ctx.h2h.awayWins)) / Number(ctx.h2h.total);
    h2hRestDelta += clamp(h2hDiff * 0.018, -0.015, 0.015) * dir;
    if (Math.abs(h2hDiff) >= 0.4) {
      reasons.push(`H2H: ${ctx.h2h.homeWins}V-${ctx.h2h.draws || 0}E-${ctx.h2h.awayWins}D`);
    }
  }
  if (sp === 'B') {
    if (h.isB2B && !a.isB2B) {
      if (dir) h2hRestDelta += -0.024 * dir;
      else if (candidate.market === 'totals') h2hRestDelta += side === 'under' ? 0.010 : -0.010;
      reasons.push('⚡ Back-to-Back casa (fadiga)');
    } else if (a.isB2B && !h.isB2B) {
      if (dir) h2hRestDelta += 0.024 * dir;
      else if (candidate.market === 'totals') h2hRestDelta += side === 'under' ? 0.010 : -0.010;
      reasons.push('⚡ Back-to-Back fora (fadiga)');
    } else if (dir && h.restDays != null && a.restDays != null && Math.abs(h.restDays - a.restDays) >= 2) {
      h2hRestDelta += clamp((h.restDays - a.restDays) * 0.005, -0.012, 0.012) * dir;
    }
  } else if (sp === 'F' && dir) {
    if (h.isCongested && (a.restDays ?? 0) >= 6) {
      h2hRestDelta += -0.015 * dir;
      reasons.push(`⚡ Fadiga casa (${h.restDays}d vs ${a.restDays}d)`);
    } else if (a.isCongested && (h.restDays ?? 0) >= 6) {
      h2hRestDelta += 0.015 * dir;
      reasons.push(`⚡ Fadiga fora (${a.restDays}d vs ${h.restDays}d)`);
    }
  }
  h2hRestDelta = clamp(h2hRestDelta, -0.030, 0.030);

  const pw = agent?.brain?.pillarWeights || { form: 1, off: 1, def: 1, home: 1, inj: 1, h2hRest: 1 };
  const weightedDelta =
    formDelta * Number(pw.form ?? 1) +
    offDelta * Number(pw.off ?? 1) +
    defDelta * Number(pw.def ?? 1) +
    homeDelta * Number(pw.home ?? 1) +
    injDelta * Number(pw.inj ?? 1) +
    h2hRestDelta * Number(pw.h2hRest ?? 1);
  const rawDelta = formDelta + offDelta + defDelta + homeDelta + injDelta + h2hRestDelta;
  const dirScale = candidate.market === 'dc' ? 0.72 : candidate.market === 'dnb' ? 0.88 : candidate.market === 'spreads' ? 0.90 : 1;
  const delta = clamp(weightedDelta * dirScale, -0.10, 0.10);
  const pAdj = +clamp(Number(candidate.pModel) + delta, 0.04, 0.96).toFixed(4);
  const evAdj = +(pAdj * Number(candidate.odd) - 1).toFixed(4);
  const fundScore = Math.round(clamp(50 + clamp(weightedDelta, -0.10, 0.10) * 420, 10, 95));

  const avgTxtH = h.avgF != null && h.avgA != null ? ` (${h.avgF}-${h.avgA})` : '';
  const avgTxtA = a.avgF != null && a.avgA != null ? ` (${a.avgF}-${a.avgA})` : '';
  const injurySummary = dir === 1
    ? (h.injuryImpact?.summary || null)
    : dir === -1
      ? (a.injuryImpact?.summary || null)
      : null;
  const formNote = reasons.length
    ? `${reasons.slice(0, 3).join(' · ')} · Fund. ${fundScore}/100 (${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)}%)`
    : (hfStr || afStr)
      ? `Casa ${ptForm(hfStr) || '—'}${avgTxtH} vs Fora ${ptForm(afStr) || '—'}${avgTxtA} · Fund. ${fundScore}/100`
      : null;

  return {
    pAdj,
    evAdj,
    delta: +delta.toFixed(4),
    fundScore,
    formNote,
    backedForm,
    backedInjScore: +backedInjScore.toFixed(2),
    scouting: {
      fundScore,
      delta: +delta.toFixed(4),
      reasons: reasons.slice(0, 4),
      injurySummary,
      pillars: {
        form: +formDelta.toFixed(4),
        off: +offDelta.toFixed(4),
        def: +defDelta.toFixed(4),
        home: +homeDelta.toFixed(4),
        inj: +injDelta.toFixed(4),
        h2hRest: +h2hRestDelta.toFixed(4),
      },
    },
  };
}

/**
 * Escala proporcional da banca para stakes e volume diário de apostas de maior valor:
 * quanto maior a banca face à inicial, maiores as stakes (sem teto fixo de 10€)
 * e mais slots de alto valor são desbloqueados; em drawdown abaixo de 90%,
 * encolhe automaticamente para proteger o capital.
 */
export function computeBankrollScale(agent, bank, isCombo = false) {
  const bankStart = Math.max(20, Number(agent?.bankStart) || 100);
  const b = Math.max(10, Number(bank ?? agent?.bankCurrent) || bankStart);
  const ratio = b / bankStart;
  const basePicks = Math.max(1, Number(agent?.strategy?.picksPerDay) || (isCombo ? 2 : 3));

  let tierCode = 'base';
  let tierLabel = '⚖️ Base';
  let growthMult = 1.00;
  let minPct = isCombo ? 0.04 : 0.05;
  let maxPct = isCombo ? 0.08 : 0.10;
  let extraPicks = 0;
  let exposureCapPct = 0.55;

  if (ratio < 0.90) {
    tierCode = 'defensivo';
    tierLabel = '🛡️ Defensivo';
    growthMult = clamp(0.70 + (ratio - 0.50) * 0.75, 0.55, 0.92);
    minPct = isCombo ? 0.025 : 0.03;
    maxPct = isCombo ? 0.055 : 0.07;
    extraPicks = -1;
    exposureCapPct = 0.42;
  } else if (ratio < 1.12) {
    tierCode = 'base';
    tierLabel = '⚖️ Base';
    growthMult = 1.00;
    minPct = isCombo ? 0.04 : 0.05;
    maxPct = isCombo ? 0.08 : 0.10;
    extraPicks = 0;
    exposureCapPct = 0.55;
  } else if (ratio < 1.35) {
    tierCode = 'expansao';
    tierLabel = '📈 Expansão';
    growthMult = 1.14;
    minPct = isCombo ? 0.045 : 0.055;
    maxPct = isCombo ? 0.095 : 0.12;
    extraPicks = 1;
    exposureCapPct = 0.65;
  } else if (ratio < 1.75) {
    tierCode = 'aceleracao';
    tierLabel = '🚀 Aceleração';
    growthMult = 1.28;
    minPct = isCombo ? 0.05 : 0.06;
    maxPct = isCombo ? 0.11 : 0.14;
    extraPicks = 2;
    exposureCapPct = 0.72;
  } else {
    tierCode = 'alta';
    tierLabel = '👑 Alta Banca';
    growthMult = 1.42;
    minPct = isCombo ? 0.055 : 0.065;
    maxPct = isCombo ? 0.125 : 0.16;
    extraPicks = 3;
    exposureCapPct = 0.75;
  }

  const minEur = +Math.max(1, Math.round(b * minPct * 2) / 2).toFixed(2);
  const maxEur = +Math.max(minEur, Math.round(b * maxPct * 2) / 2).toFixed(2);
  const picksTarget = clamp(basePicks + extraPicks, 1, isCombo ? 4 : 9);
  const maxDailyExposure = +(b * exposureCapPct).toFixed(2);

  return {
    bank: b,
    bankStart,
    ratio: +ratio.toFixed(3),
    tierCode,
    tierLabel,
    growthMult: +growthMult.toFixed(3),
    minPct,
    maxPct,
    minEur,
    maxEur,
    basePicks,
    extraPicks,
    picksTarget,
    maxDailyExposure,
  };
}

/**
 * Gestão dinâmica proporcional à banca atual (sem teto fixo de 10€):
 * aumenta a stake e o volume quando a banca cresce e há +EV/fundamento forte,
 * e protege a banca automaticamente em drawdown.
 */
export function computeDynamicStake(agent, candidate, bank = 100, isCombo = false) {
  const scale = computeBankrollScale(agent, bank, isCombo);
  const b = scale.bank;
  const rawBase = Number(agent?.strategy?.stakePct) || (isCombo ? 0.055 : 0.07);
  const basePct = rawBase >= 0.025 ? rawBase : (isCombo ? 0.055 : 0.07);
  const ev = Number(candidate?.ev) || 0;
  const edgeMult = ev >= 0.05 ? 1.25 : ev >= 0.025 ? 1.12 : ev >= 0 ? 1.0 : 0.85;
  const fs = Number(candidate?.fundScore ?? 55);
  const fundMult = fs >= 68 ? 1.2 : fs >= 58 ? 1.08 : fs < 48 ? 0.82 : 1.0;
  const w = clamp(Number(candidate?._w ?? 1), 0.55, 1.35);
  const peak = Math.max(
    Number(agent?.bankStart) || 100,
    b,
    ...(agent?.bankHistory || []).map((h) => Number(h.bank) || 0)
  );
  const dd = peak > 0 ? (peak - b) / peak : 0;
  const ddMult = dd > 0.2 ? 0.72 : dd > 0.12 ? 0.85 : 1.0;

  const effPct = clamp(basePct * scale.growthMult * edgeMult * fundMult * Math.sqrt(w) * ddMult, scale.minPct, scale.maxPct);
  const rawEur = Math.round(b * effPct * 2) / 2;
  const stake = +clamp(rawEur, scale.minEur, scale.maxEur).toFixed(2);
  const pos = (effPct - scale.minPct) / Math.max(0.001, scale.maxPct - scale.minPct);
  const tier = pos >= 0.70 ? 'alta' : pos >= 0.35 ? 'media' : 'moderada';
  const tierPt = tier === 'media' ? 'média' : tier;
  const stakeReason = `Convicção ${tierPt} (${(effPct * 100).toFixed(1)}% de ${b.toFixed(0)}€ · ${scale.tierLabel} · Fund. ${fs})`;
  return { stake, stakePctEff: +effPct.toFixed(4), tier, stakeReason, scale };
}

export function computeAgentMerit(agent) {
  const b = agent?.brain || {};
  const st = agent?.stats || {};
  let merit = 1.0;
  if ((st.greens || 0) + (st.reds || 0) >= 3) merit += clamp((Number(st.roi) || 0) * 0.8, -0.20, 0.25);
  if ((st.clvCount || 0) >= 3) merit += clamp((Number(st.clvAvg) || 0) * 2.5, -0.10, 0.15);
  if ((b.evalCount || 0) >= 8 && b.brierMarket > 0) {
    const bss = 1 - b.brierModel / b.brierMarket;
    merit += clamp(bss * 1.5, -0.15, 0.20);
  }
  return +clamp(merit, 0.75, 1.50).toFixed(3);
}

/**
 * Seleciona apostas (simples ou combinadas) para um único agente,
 * avaliando os 7 pilares com pesos próprios aprendidos (brain.pillarWeights),
 * afinidade por liga/mercado e deteção de Steam Moves.
 */
/**
 * Indica se um jogo pertence à jornada do dia em hora de Lisboa
 * (inclui madrugada NBA/US até às 05:30 do dia seguinte).
 */
export function isMatchForTodaySlate(iso, now = Date.now()) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return false;
  try {
    const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' });
    const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit', hour12: false });
    const matchDay = dayFmt.format(new Date(ms));
    const todayDay = dayFmt.format(new Date(now));
    if (matchDay === todayDay) return true;
    const tomorrowDay = dayFmt.format(new Date(now + 864e5));
    if (matchDay === tomorrowDay) {
      const [hh, mm] = timeFmt.format(new Date(ms)).split(':').map(Number);
      return hh < 5 || (hh === 5 && mm <= 30);
    }
    return false;
  } catch {
    return ms >= now - 3 * 36e5 && ms <= now + 24 * 36e5;
  }
}

export function collectClaimedEventIds(sim) {
  const claimed = new Set();
  for (const p of sim?.picks || []) {
    if (!p || p.legacy || !p.eventId) continue;
    claimed.add(String(p.eventId));
  }
  for (const tk of sim?.tickets || []) {
    if (!tk || tk.legacy) continue;
    for (const l of tk.legs || []) {
      if (l?.eventId) claimed.add(String(l.eventId));
    }
  }
  return claimed;
}

export function selectAgentPicks(agent, candidates, existingPendingEvents = new Set(), now = Date.now(), contextMatches = {}, shadowOpenMap = {}, options = {}) {
  const s = agent.strategy;
  const max72 = now + 72 * 36e5;
  const max96 = now + 96 * 36e5;
  const bank = Math.max(10, Number(agent.bankCurrent) || Number(agent.bankStart) || 100);
  const bankScale = computeBankrollScale(agent, bank, s.mode === 'combos');
  const onlySpecial = Boolean(options?.onlySpecialMarkets);
  const todayOnly = Boolean(options?.todayOnly);
  const maxPicksCap = Number.isFinite(Number(options?.maxPicks)) && Number(options.maxPicks) > 0 ? Number(options.maxPicks) : bankScale.picksTarget;
  const priorCount = Math.max(0, Number(options?.priorCount) || 0);
  const priorStake = Math.max(0, Number(options?.priorStake) || 0);
  const priorMktCounts = options?.priorMktCounts && typeof options.priorMktCounts === 'object' ? options.priorMktCounts : {};
  const maxNew = Number.isFinite(Number(options?.maxNew)) && Number(options.maxNew) > 0 ? Number(options.maxNew) : Infinity;

  const enriched = candidates.map((c) => {
    const ctx = contextMatches?.[c.eventId];
    const adj = computeContextAdjustment(c, ctx, agent);
    const openOdd = shadowOpenMap?.[c.key];
    const steamDrop = openOdd > 1.01 && c.odd > 1.01 ? (openOdd / c.odd - 1) : 0;
    const reasons = [...(adj.scouting?.reasons || [])];
    if (steamDrop >= 0.04) reasons.push(`📉 Steam ${(steamDrop * 100).toFixed(1)}% (${openOdd.toFixed(2)}→${c.odd.toFixed(2)})`);
    return {
      ...c,
      pModel: adj.pAdj,
      ev: adj.evAdj,
      ctxDelta: adj.delta,
      fundScore: adj.fundScore,
      scouting: adj.scouting ? { ...adj.scouting, reasons: reasons.slice(0, 4) } : null,
      formNote: adj.formNote,
      _steamDrop: steamDrop,
      _backedForm: adj.backedForm,
      _backedInjScore: adj.backedInjScore,
      _hasCtx: Boolean(ctx),
    };
  });

  const baseFilter = (c, horizon) => {
    const startMs = Date.parse(c.commenceTime);
    if (!Number.isFinite(startMs) || startMs > horizon || startMs < now + 20 * 60 * 1000) return false;
    if (!s.sports.includes(c.sport)) return false;
    if (!isVerifiableCandidate(c)) return false;
    if (onlySpecial && !SPECIAL_MARKETS.has(c.market)) return false;
    // Spreads são especialidade do Basket (e Valor se tiver forte +EV)
    if (c.market === 'spreads' && agent.id !== 'basket' && !(agent.id === 'valor' && c.ev >= 0.03)) return false;
    if (c.odd < s.minOdd || c.odd > s.maxOdd) return false;
    if (c.pModel < s.minProb) return false;
    if (c.ev < s.minEdge) return false;
    if (existingPendingEvents.has(String(c.eventId)) || existingPendingEvents.has(c.eventId)) return false;
    if (c._hasCtx) {
      if (agent.id === 'conservador') {
        if (c.fundScore < 52) return false;
        if (c._backedForm != null && c._backedForm < 0.25) return false;
        if (c._backedInjScore >= 3.2) return false;
      } else if (agent.id === 'futebol' || agent.id === 'basket') {
        if (c.fundScore < 48) return false;
        if (c._backedInjScore >= 4.2) return false;
      } else if (agent.id === 'combinadas') {
        if (c.fundScore < 50) return false;
        if (c._backedInjScore >= 3.5) return false;
      } else if (agent.id === 'valor') {
        if (c.fundScore < 42) return false;
      }
    }
    return true;
  };

  const todayPool = enriched.filter((c) => baseFilter(c, max72) && isMatchForTodaySlate(c.commenceTime, now));
  let pool = todayOnly ? todayPool : (todayPool.length ? todayPool : enriched.filter((c) => baseFilter(c, max72)));
  if (!todayOnly && pool.length === 0 && s.sports.includes('F') && s.sports.length === 1) {
    pool = enriched.filter((c) => baseFilter(c, max96));
  }

  const lwMap = agent?.brain?.leagueWeights || {};
  const mwMap = agent?.brain?.marketWeights || {};
  const ranked = pool
    .map((c) => {
      const w = segWeight(agent, c);
      const lw = clamp(Number(lwMap[c.league] ?? 1), 0.70, 1.35);
      const mw = clamp(Number(mwMap[`${c.sport}|${c.market}`] ?? 1), 0.70, 1.35);
      const steamBonus = agent.id === 'valor' && c._steamDrop >= 0.04 ? Math.min(0.06, c._steamDrop * 0.5) : 0;
      const specBonus = (SPECIAL_MARKETS.has(c.market) && c.fundScore >= 56 && c.ev >= 0.008 && (agent.id === 'futebol' || agent.id === 'valor' || agent.id === 'combinadas')) ? 0.016 : 0;
      const fundBonus = (c.fundScore - 50) / 500;
      let score = (c.ev * 1.1 + fundBonus * 1.5 + c.pModel * 0.14 + steamBonus + specBonus) * w * lw * mw;
      if (agent.id === 'conservador') score = (c.pModel * 0.65 + c.ev * 0.45 + fundBonus * 1.4 + (c.market === 'dc' || c.market === 'dnb' ? 0.02 : 0)) * w * lw * mw;
      if (agent.id === 'valor') score = (c.ev * 1.7 + fundBonus * 1.1 + c.pModel * 0.08 + steamBonus + specBonus) * w * lw * mw;
      if (agent.id === 'futebol' || agent.id === 'basket') score = (c.ev * 1.0 + fundBonus * 1.8 + c.pModel * 0.18 + (agent.id === 'futebol' ? specBonus : 0)) * w * lw * mw;
      if (agent.id === 'combinadas') score = (c.pModel * 0.55 + c.ev * 0.6 + fundBonus * 1.3 + (c.market === 'dc' ? 0.015 : 0) + specBonus) * w * lw * mw;
      return { ...c, _w: w, _score: score };
    })
    .filter((c) => c._w >= 0.35)
    .sort((a, b) => b._score - a._score);

  const strip = ({ _w, _score, _steamDrop, _backedForm, _backedInjScore, _hasCtx, ...rest }) => rest;

  if (s.mode === 'combos') {
    const uniqueLegs = [];
    const seenEv = new Set();
    for (const c of ranked) {
      if (seenEv.has(String(c.eventId))) continue;
      seenEv.add(String(c.eventId));
      uniqueLegs.push(c);
      if (uniqueLegs.length >= 9) break;
    }
    const tickets = [];
    let usedExposure = priorStake;
    const pushCombo = (idx, title, legs, bankFactor, minEv = -Infinity, minFund = 0) => {
      if (tickets.length >= maxNew || priorCount + tickets.length >= maxPicksCap) return;
      const comboEv = legs.reduce((a, l) => a * l.pModel, 1) * legs.reduce((a, l) => a * l.odd, 1) - 1;
      const comboFund = Math.round(legs.reduce((a, l) => a + (l.fundScore ?? 55), 0) / legs.length);
      if (comboEv < minEv || comboFund < minFund) return;
      const stk = computeDynamicStake(agent, { ev: comboEv, fundScore: comboFund, _w: legs.reduce((a, l) => a + l._w, 0) / legs.length }, bank * bankFactor, true);
      const remaining = bankScale.maxDailyExposure - usedExposure;
      let finalStake = stk.stake;
      if (priorCount + tickets.length >= 1 && remaining < bankScale.minEur) return;
      if (finalStake > remaining) {
        finalStake = +Math.max(bankScale.minEur, Math.floor(remaining * 2) / 2).toFixed(2);
      }
      usedExposure = +(usedExposure + finalStake).toFixed(2);
      tickets.push({
        id: `tk_${agent.id}_${now}_${idx}`,
        agentId: agent.id,
        title,
        odd: +legs.reduce((a, l) => a * l.odd, 1).toFixed(2),
        pModel: +legs.reduce((a, l) => a * l.pModel, 1).toFixed(4),
        stake: finalStake,
        stakeTier: stk.tier,
        stakeReason: stk.stakeReason,
        fundScore: comboFund,
        createdAt: now,
        status: 'PENDING',
        settledAt: null,
        pnl: 0,
        legs: legs.map((l) => ({ ...strip(l), status: 'PENDING', score: null })),
      });
    };
    const slots = [
      { idx: 1, title: `Dupla ${agent.name}`, need: 2, bankFactor: 1.0, minEv: -Infinity, minFund: 0 },
      { idx: 2, title: `Tripla ${agent.name}`, need: 3, bankFactor: 0.88, minEv: -Infinity, minFund: 0 },
      { idx: 3, title: `Dupla Expansão ${agent.name}`, need: 2, bankFactor: 0.90, minEv: 0, minFund: 54 },
      { idx: 4, title: `Dupla Alta Banca ${agent.name}`, need: 2, bankFactor: 0.92, minEv: 0.01, minFund: 56 },
    ];
    let offset = 0;
    for (const sl of slots) {
      if (sl.idx <= priorCount) continue;
      if (tickets.length >= maxNew || priorCount + tickets.length >= maxPicksCap) break;
      if (uniqueLegs.length - offset < sl.need) break;
      const before = tickets.length;
      pushCombo(sl.idx, sl.title, uniqueLegs.slice(offset, offset + sl.need), sl.bankFactor, sl.minEv, sl.minFund);
      if (tickets.length > before) offset += sl.need;
    }
    return { picks: [], tickets };
  }

  const picks = [];
  const usedEvents = new Set();
  const mktCounts = { ...priorMktCounts };
  const maxPerMkt = onlySpecial ? 1 : 2;
  let usedStake = priorStake;
  const pickLoop = (enforceMktCap) => {
    for (const c of ranked) {
      if (picks.length >= maxNew || priorCount + picks.length >= maxPicksCap) break;
      if (usedEvents.has(String(c.eventId))) continue;
      if (enforceMktCap && (mktCounts[c.market] || 0) >= maxPerMkt) continue;
      // Slots extra desbloqueados pela banca exigem valor + fundamento sólidos
      if (!onlySpecial && priorCount + picks.length >= bankScale.basePicks) {
        if (c.ev < Math.max(0.005, s.minEdge) || c.fundScore < 52) continue;
      }
      const stk = computeDynamicStake(agent, c, bank, false);
      let finalStake = stk.stake;
      if (usedStake + finalStake > bankScale.maxDailyExposure) {
        const rem = bankScale.maxDailyExposure - usedStake;
        if (priorCount + picks.length >= 1 && rem < bankScale.minEur) break;
        finalStake = +Math.max(bankScale.minEur, Math.floor(rem * 2) / 2).toFixed(2);
      }
      usedEvents.add(String(c.eventId));
      mktCounts[c.market] = (mktCounts[c.market] || 0) + 1;
      usedStake = +(usedStake + finalStake).toFixed(2);
      picks.push({
        id: `sim_${agent.id}_${now}_${Math.random().toString(36).slice(2, 6)}`,
        agentId: agent.id,
        ...strip(c),
        stake: finalStake,
        stakeTier: stk.tier,
        stakeReason: stk.stakeReason,
        createdAt: now,
        status: 'PENDING',
        score: null,
        settledAt: null,
        pnl: 0,
      });
    }
  };
  pickLoop(true);
  if (picks.length < maxNew && priorCount + picks.length < maxPicksCap && !onlySpecial) pickLoop(false);
  return { picks, tickets: [] };
}

/**
 * Revisão diária para todos os agentes: atualiza bancas próprias, estatísticas,
 * aprendizagem por segmento, calibração global, gestão de drawdown e diário.
 */
export function reviewAllAgents(agentsState, sim, settledNow = [], now = Date.now(), opts = {}) {
  const day = new Date(now).toISOString().slice(0, 10);
  const allPicks = Array.isArray(sim?.picks) ? sim.picks : [];
  const allTickets = Array.isArray(sim?.tickets) ? sim.tickets : [];
  const shadowList = Array.isArray(opts?.shadow) ? opts.shadow : [];
  const ctxMap = opts?.contextMatches || {};
  const brier = (p, y) => (clamp(p, 0.02, 0.98) - y) ** 2;
  const logLoss = (p, y) => {
    const q = clamp(p, 0.02, 0.98);
    return -(y * Math.log(q) + (1 - y) * Math.log(1 - q));
  };

  for (const agent of agentsState.agents) {
    const profile = AGENT_PROFILES.find((p) => p.id === agent.id) || AGENT_PROFILES[0];
    const brain = (agent.brain ||= createEmptyBrain(profile));
    brain.pillarWeights = { ...(profile.basePillarWeights || {}), ...(brain.pillarWeights || {}) };
    brain.leagueWeights = brain.leagueWeights || {};
    brain.marketWeights = brain.marketWeights || {};
    brain.episodicMemory = Array.isArray(brain.episodicMemory) ? brain.episodicMemory : [];
    const trainedSet = new Set(Array.isArray(brain.trainedIds) ? brain.trainedIds : []);
    const basePW = profile.basePillarWeights || { form: 1, off: 1, def: 1, home: 1, inj: 1, h2hRest: 1 };

    const myItems = [
      ...allPicks.filter((p) => (p.agentId || (p.legacy ? null : 'valor')) === agent.id),
      ...allTickets.filter((t) => (t.agentId || (t.legacy ? null : 'combinadas')) === agent.id),
    ];
    const done = myItems.filter((x) => x.status === 'GREEN' || x.status === 'RED');
    const voids = myItems.filter((x) => x.status === 'VOID').length;
    const pending = myItems.filter((x) => x.status === 'PENDING').length;
    const greens = done.filter((x) => x.status === 'GREEN').length;
    const reds = done.length - greens;
    const staked = +done.reduce((a, x) => a + (Number(x.stake) || 0), 0).toFixed(2);
    const pnl = +done.reduce((a, x) => a + (Number(x.pnl) || 0), 0).toFixed(2);
    const roi = staked > 0 ? +(pnl / staked).toFixed(4) : 0;
    const winRate = done.length > 0 ? +(greens / done.length).toFixed(4) : 0;

    agent.bankCurrent = +(Number(agent.bankStart || 100) + pnl).toFixed(2);
    // CLV (Closing Line Value) por agente — mede se aposta antes da odd descer
    const clvItems = [];
    for (const x of myItems) {
      if (Array.isArray(x.legs)) {
        for (const l of x.legs) if (Number.isFinite(Number(l.clv))) clvItems.push(Number(l.clv));
      } else if (Number.isFinite(Number(x.clv))) clvItems.push(Number(x.clv));
    }
    const clvCount = clvItems.length;
    const clvAvg = clvCount ? +(clvItems.reduce((a, v) => a + v, 0) / clvCount).toFixed(4) : 0;
    const clvBeatRate = clvCount ? +(clvItems.filter((v) => v > 0).length / clvCount).toFixed(4) : 0;
    agent.stats = { greens, reds, voids, pending, staked, pnl, roi, winRate, clvAvg, clvCount, clvBeatRate };

    // Aprendizagem diária ativa (online + gradiente L2 + Shadow Learning + últimos 30 dias)
    const s = agent.strategy;
    const isCombo = s.mode === 'combos';
    const recent = done.filter((x) => (x.settledAt || 0) > now - 30 * 864e5);
    const lessons = [];
    const changes = [];

    const mySettledNow = settledNow.filter(
      (x) => !x.legacy && (x.agentId || (x.legs ? 'combinadas' : 'valor')) === agent.id
    );

    let ownTrainedThisRun = 0;
    let shadowTrainedThisRun = 0;

    const trainOneSample = (sample, sampleId, lrWeight, isShadow) => {
      if (trainedSet.has(sampleId)) return false;
      const y = sample.status === 'GREEN' ? 1 : 0;
      const pMod = clamp(Number(sample.pModel) || 0.5, 0.03, 0.97);
      const pMkt = clamp(Number(sample.pBase) || (Number(sample.odd) > 1.01 ? 1 / Number(sample.odd) : pMod), 0.03, 0.97);
      const err = y - pMod; // gradiente da regressão logística: (y - pHat) * feature

      // Atualizar Brier & Log-Loss acumulados (IA vs Mercado)
      brain.brierModel = +(brain.brierModel + brier(pMod, y)).toFixed(6);
      brain.brierMarket = +(brain.brierMarket + brier(pMkt, y)).toFixed(6);
      brain.logLossModel = +(brain.logLossModel + logLoss(pMod, y)).toFixed(6);
      brain.logLossMarket = +(brain.logLossMarket + logLoss(pMkt, y)).toFixed(6);
      brain.evalCount = (brain.evalCount || 0) + 1;
      if (isShadow) brain.shadowEvalCount = (brain.shadowEvalCount || 0) + 1;
      else brain.ownEvalCount = (brain.ownEvalCount || 0) + 1;

      // Descida de gradiente nos pesos dos 7 pilares com regularização L2 em direção ao prior especialista
      const pillars = sample.scouting?.pillars || (sample.eventId && ctxMap[sample.eventId] ? computeContextAdjustment(sample, ctxMap[sample.eventId], agent).scouting?.pillars : null);
      if (pillars) {
        const etaP = 0.22 * lrWeight;
        const l2 = 0.03 * lrWeight;
        for (const k of PILLAR_KEYS) {
          const xk = clamp((Number(pillars[k]) || 0) * 18, -1, 1);
          const wOld = Number(brain.pillarWeights[k] ?? basePW[k] ?? 1);
          const wPrior = Number(basePW[k] ?? 1);
          const wNew = +clamp(wOld + etaP * err * xk - l2 * (wOld - wPrior), 0.45, 1.85).toFixed(3);
          brain.pillarWeights[k] = wNew;
        }
      }

      // Afinidade por liga e por tipo de mercado (com regularização L2 para 1.0)
      const eta = 0.08 * lrWeight;
      const l2m = 0.015 * lrWeight;
      if (sample.league) {
        const oldL = Number(brain.leagueWeights[sample.league] ?? 1);
        brain.leagueWeights[sample.league] = +clamp(oldL + eta * err - l2m * (oldL - 1), 0.70, 1.35).toFixed(3);
      }
      if (sample.sport && sample.market) {
        const mk = `${sample.sport}|${sample.market}`;
        const oldM = Number(brain.marketWeights[mk] ?? 1);
        brain.marketWeights[mk] = +clamp(oldM + eta * err - l2m * (oldM - 1), 0.70, 1.35).toFixed(3);
      }

      trainedSet.add(sampleId);
      return true;
    };

    // 1) Treino próprio completo (inclui backfill imediato das apostas já fechadas!)
    for (const p of done) {
      if (p.legs) {
        if (trainOneSample(p, `tk:${p.id}`, 0.7, false)) {
          ownTrainedThisRun++;
          for (const sl of p.legs) {
            if (sl.status === 'GREEN' || sl.status === 'RED') {
              const sk = segKey(sl);
              const old = Number(s.weights[sk] ?? 1);
              s.weights[sk] = +clamp(old + (sl.status === 'GREEN' ? 0.04 : -0.05), 0.40, 1.55).toFixed(3);
            }
          }
        }
        continue;
      }
      const pId = `own:${p.id}`;
      if (!trainOneSample(p, pId, 1.0, false)) continue;
      ownTrainedThisRun++;
      const k = segKey(p);
      const old = Number(s.weights[k] ?? 1);
      const nw = +clamp(old + (p.status === 'GREEN' ? 0.04 : -0.05), 0.40, 1.55).toFixed(3);
      if (Math.abs(nw - old) > 0.001) {
        s.weights[k] = nw;
        changes.push(`${segLabel(k)}: peso ${old.toFixed(2)} → ${nw.toFixed(2)} ${nw > old ? '↑' : '↓'} (${p.status})`);
      }
      // Memória episódica estruturada (RED inesperado ou forte GREEN fundamentado)
      const pEst = Number(p.pModel) || 0.5;
      if ((p.status === 'RED' && pEst >= 0.55) || (p.status === 'GREEN' && (p.fundScore || 0) >= 60)) {
        const why = (p.scouting?.reasons || []).slice(0, 2).join(' · ') || `${p.league || p.sport} · odd @${(+p.odd).toFixed(2)}`;
        const lesson = p.status === 'RED'
          ? `Atenção em ${p.league || SPORT[p.sport]} (${MKT[p.market] || p.market}): falhou com prob. ${Math.round(pEst * 100)}% (${why}).`
          : `Padrão validado em ${p.league || SPORT[p.sport]} (${MKT[p.market] || p.market}): acerto com Fund. ${p.fundScore} (${why}).`;
        brain.episodicMemory.unshift({
          date: day,
          status: p.status,
          league: p.league || SPORT[p.sport],
          market: MKT[p.market] || p.market,
          match: `${p.home || ''} - ${p.away || ''}`.trim(),
          odd: +Number(p.odd || 0).toFixed(2),
          lesson,
        });
      }
    }

    // 2) Aprendizagem Observacional (Shadow Learning — peso 0.25, sem tocar na banca)
    for (const sh of shadowList) {
      if (!sh || (sh.status !== 'GREEN' && sh.status !== 'RED')) continue;
      if (!s.sports.includes(sh.sport)) continue;
      if (agent.id === 'conservador' && Number(sh.odd) > 1.85) continue;
      if (agent.id === 'valor' && Number(sh.ev || 0) < -0.01) continue;
      const shId = `sh:${sh.key || `${sh.eventId}:${sh.market}:${sh.side}`}`;
      if (trainOneSample(sh, shId, 0.25, true)) shadowTrainedThisRun++;
    }

    if (ownTrainedThisRun || shadowTrainedThisRun) {
      changes.push(`🧠 Gradiente IA: +${ownTrainedThisRun} aposta(s) própria(s) e +${shadowTrainedThisRun} observada(s) (shadow)`);
    }
    brain.episodicMemory = brain.episodicMemory.slice(0, 10);
    brain.trainedIds = [...trainedSet].slice(-800);

    // 3) Reforço por ROI do segmento nos últimos 30 dias (a partir de 4 apostas)
    const seg = {};
    for (const p of recent) {
      if (p.legs) continue;
      const k = segKey(p);
      const g = (seg[k] ||= { n: 0, w: 0, pnl: 0, st: 0 });
      g.n++;
      if (p.status === 'GREEN') g.w++;
      g.pnl += Number(p.pnl) || 0;
      g.st += Number(p.stake) || 1;
    }
    for (const [k, g] of Object.entries(seg)) {
      if (g.n < 4) continue;
      const segRoi = g.st > 0 ? g.pnl / g.st : 0;
      const old = Number(s.weights[k] ?? 1);
      let nw = old;
      if (segRoi < -0.10) nw = clamp(old * 0.90, 0.40, 1.55);
      else if (segRoi > 0.08) nw = clamp(old * 1.06, 0.40, 1.55);
      if (Math.abs(nw - old) > 0.005) {
        s.weights[k] = +nw.toFixed(3);
        changes.push(`${segLabel(k)}: ajuste ROI (${pct(segRoi)} em ${g.n}j) → peso ${nw.toFixed(2)}`);
      }
    }

    // 4) Calibração global do agente (a partir de 4 apostas)
    if (recent.length >= 4) {
      const exp = recent.reduce((a, p) => a + (Number(p.pModel) || 0.5), 0);
      const act = recent.filter((p) => p.status === 'GREEN').length;
      const gap = (act - exp) / recent.length;
      if (gap < -0.07) {
        const oe = s.minEdge;
        const op = s.minProb;
        s.minEdge = +clamp(s.minEdge + 0.003, -0.02, 0.06).toFixed(3);
        s.minProb = +clamp(s.minProb + 0.01, 0.3, 0.72).toFixed(2);
        lessons.push(`Calibração: ${act}G vs ${exp.toFixed(1)} esperados em ${recent.length} apostas — filtro reforçado.`);
        changes.push(`EV mín. ${pct(oe)} → ${pct(s.minEdge)} · Prob. mín. ${pct(op)} → ${pct(s.minProb)}`);
      } else if (gap > 0.07) {
        const oe = s.minEdge;
        s.minEdge = +clamp(s.minEdge - 0.003, -0.02, 0.06).toFixed(3);
        lessons.push(`Calibração: ${act}G vs ${exp.toFixed(1)} esperados em ${recent.length} apostas — desempenho acima do modelo.`);
        changes.push(`EV mín. ${pct(oe)} → ${pct(s.minEdge)}`);
      } else {
        lessons.push(`Calibração: ${act}G vs ${exp.toFixed(1)} esperados em ${recent.length} apostas (equilibrado).`);
      }
    } else {
      lessons.push(`${recent.length}/4 apostas resolvidas nos últimos 30 dias para recalibração global.`);
    }
    if (brain.evalCount >= 4 && brain.brierMarket > 0) {
      const bm = (brain.brierModel / brain.evalCount).toFixed(3);
      const bp = (brain.brierMarket / brain.evalCount).toFixed(3);
      lessons.push(`Brier IA ${bm} vs Mercado ${bp} (${brain.ownEvalCount} próprias + ${brain.shadowEvalCount} observadas).`);
    }
    if (clvCount >= 2) {
      lessons.push(`CLV médio: ${clvAvg >= 0 ? '+' : ''}${(clvAvg * 100).toFixed(1)}% em ${clvCount} apostas (${Math.round(clvBeatRate * 100)}% acima do fecho).`);
    }

    // 5) Gestão dinâmica proporcional à banca: protege em drawdown (>12%) e escala em lucro consistente
    const scale = computeBankrollScale(agent, agent.bankCurrent, isCombo);
    const peak = Math.max(
      agent.bankStart,
      agent.bankCurrent,
      ...agent.bankHistory.map((h) => Number(h.bank) || 0)
    );
    const dd = peak > 0 ? (peak - agent.bankCurrent) / peak : 0;
    const minSp = scale.minPct;
    const maxSp = scale.maxPct;
    const oldStake = s.stakePct;
    if (dd > 0.12) {
      s.stakePct = +clamp(s.stakePct * 0.85, minSp, maxSp).toFixed(4);
      lessons.push(`Drawdown de ${(dd * 100).toFixed(1)}%: stake reduzida para proteger banca.`);
    } else if (agent.bankCurrent >= peak * 0.99 && roi > 0.04 && recent.length >= 3) {
      s.stakePct = +clamp(s.stakePct * 1.06, minSp, maxSp).toFixed(4);
      if (s.stakePct > oldStake) lessons.push(`Banca em lucro (+${(roi * 100).toFixed(1)}% ROI): stake aumentada para maximizar retorno.`);
    }
    if (scale.tierCode !== 'base') {
      lessons.push(`Gestão de banca ${scale.tierLabel} (${agent.bankCurrent.toFixed(2)}€): stakes ${scale.minEur.toFixed(2)}€–${scale.maxEur.toFixed(2)}€ · até ${scale.picksTarget} apostas/dia.`);
    }
    if (Math.abs(s.stakePct - oldStake) > 1e-6) {
      changes.push(`Stake base ${(oldStake * 100).toFixed(1)}% → ${(s.stakePct * 100).toFixed(1)}% (${scale.tierLabel})`);
    }

    // 6) Memória de aprendizagem por Fundamento (alto vs baixo)
    const highFund = { n: 0, w: 0, pnl: 0 };
    const lowFund = { n: 0, w: 0, pnl: 0 };
    for (const x of done) {
      const bucket = Number(x.fundScore ?? 55) >= 60 ? highFund : lowFund;
      bucket.n++;
      if (x.status === 'GREEN') bucket.w++;
      bucket.pnl = +(bucket.pnl + (Number(x.pnl) || 0)).toFixed(2);
    }
    agent.learning = {
      highFund,
      lowFund,
      totalUpdates: (agent.learning?.totalUpdates || 0) + (ownTrainedThisRun + shadowTrainedThisRun > 0 ? 1 : 0),
      lastLearnedAt: ownTrainedThisRun + shadowTrainedThisRun > 0 ? now : (agent.learning?.lastLearnedAt || null),
    };

    // 6) Resumo das apostas resolvidas nesta execução (sem apagar o histórico real do mesmo dia!)
    const ng = mySettledNow.filter((x) => x.status === 'GREEN').length;
    const nr = mySettledNow.filter((x) => x.status === 'RED').length;
    const nv = mySettledNow.filter((x) => x.status === 'VOID').length;
    const npnl = +mySettledNow.reduce((a, x) => a + (Number(x.pnl) || 0), 0).toFixed(2);
    lessons.unshift(
      mySettledNow.length
        ? `${mySettledNow.length} resolvidas agora: ${ng}G / ${nr}R${nv ? ` / ${nv}V` : ''} (${npnl >= 0 ? '+' : ''}${npnl.toFixed(2)}€).`
        : 'Sem apostas liquidadas desde a última verificação.'
    );
    if (!changes.length) changes.push('Estratégia mantida.');

    const entry = {
      date: day,
      at: now,
      settled: mySettledNow.length,
      greens: ng,
      reds: nr,
      voids: nv,
      pnl: npnl,
      bank: agent.bankCurrent,
      lessons,
      changes,
    };
    if (agent.journal[0]?.date === day) {
      const prev = agent.journal[0];
      entry.settled += prev.settled;
      entry.greens += prev.greens;
      entry.reds += prev.reds;
      entry.voids += prev.voids;
      entry.pnl = +(entry.pnl + prev.pnl).toFixed(2);
      const isQuietLesson = (l) => /Sem apostas liquidadas/i.test(l);
      const isDynamicSnapshot = (l) => /^(Calibração:|\d+\/\d+ apostas resolvidas|Brier IA |CLV médio:|Gestão de banca )/i.test(l);
      const isQuietChange = (c) => /^Estratégia mantida\.$/i.test(c);
      const prevReal = (prev.lessons || []).filter((l) => !isQuietLesson(l) && !isDynamicSnapshot(l));
      const mergedLessons = [...new Set([...lessons.filter((l) => !isQuietLesson(l)), ...prevReal])];
      const mergedChanges = [...new Set([...changes.filter((c) => !isQuietChange(c)), ...(prev.changes || []).filter((c) => !isQuietChange(c))])];
      entry.lessons = mergedLessons.length ? mergedLessons.slice(0, 8) : ['Sem apostas liquidadas hoje ainda.'];
      entry.changes = mergedChanges.length ? mergedChanges.slice(0, 8) : ['Estratégia mantida.'];
      agent.journal[0] = entry;
    } else {
      agent.journal.unshift(entry);
    }
    agent.journal = agent.journal.slice(0, 60);

    const histEntry = { date: day, bank: agent.bankCurrent, greens, reds };
    if (agent.bankHistory[agent.bankHistory.length - 1]?.date === day) {
      agent.bankHistory[agent.bankHistory.length - 1] = histEntry;
    } else {
      agent.bankHistory.push(histEntry);
    }
    agent.bankHistory = agent.bankHistory.slice(-60);
  }

  agentsState.updatedAt = now;
  return agentsState;
}

/**
 * Re-confirma apostas pendentes (simples e combinadas) antes dos jogos começarem:
 * verifica alterações no onze inicial, novas baixas médicas e deriva da odd.
 *  - Baixa crítica / colapso fundamental / deriva grave contra -> ANULA (VOID)
 *  - Mudança relevante de stake, fundamento, odd ou onze -> AJUSTA
 *  - Tudo estável -> CONFIRMA
 */
export function recheckUpcomingAgentBets(sim, agentsState, events = [], contextMatches = {}, shadow = [], now = Date.now(), opts = {}) {
  const horizonMs = (Number(opts?.horizonHours) || 48) * 36e5;
  const minStart = now + 20 * 60 * 1000;
  const maxStart = now + horizonMs;
  const agById = new Map((agentsState?.agents || []).map((a) => [a.id, a]));

  // Mapa rápido de odds atuais (events + shadow)
  const liveOddMap = new Map();
  const keyFull = (eid, mk, side, line) => `${eid}:${mk}:${side}:${line ?? ''}`;
  const keyNoLn = (eid, mk, side) => `${eid}:${mk}:${side}`;
  for (const s of shadow || []) {
    const o = Number(s?.close ?? s?.odd);
    if (!(o > 1.01) || !s?.eventId || !s?.market || !s?.side) continue;
    liveOddMap.set(keyFull(s.eventId, s.market, s.side, s.line), o);
    if (!liveOddMap.has(keyNoLn(s.eventId, s.market, s.side))) {
      liveOddMap.set(keyNoLn(s.eventId, s.market, s.side), o);
    }
  }
  for (const ev of events || []) {
    const eid = String(ev?.id || '');
    if (!eid) continue;
    for (const bk of ev?.bookmakers || []) {
      for (const mk of bk?.markets || []) {
        const mkKey = mk.key;
        for (const out of mk?.outcomes || []) {
          const price = Number(out?.price);
          if (!(price > 1.01)) continue;
          const side = mkKey === 'h2h'
            ? (out.name === 'Draw' ? 'draw' : out.name === ev.away_team ? 'away' : 'home')
            : mkKey === 'spreads'
              ? (out.name === ev.away_team ? 'away' : 'home')
              : (out.name === 'Over' ? 'over' : 'under');
          const pt = out.point != null ? Number(out.point) : null;
          const kf = keyFull(eid, mkKey, side, pt);
          const prev = liveOddMap.get(kf);
          if (!prev || price > prev) liveOddMap.set(kf, price);
          const kn = keyNoLn(eid, mkKey, side);
          if (!liveOddMap.has(kn) || price > liveOddMap.get(kn)) liveOddMap.set(kn, price);
        }
      }
    }
  }

  const evalItem = (item, agent) => {
    const ctx = contextMatches?.[String(item.eventId)] || null;
    const marketOdd = liveOddMap.get(keyFull(item.eventId, item.market, item.side, item.line))
      ?? (item.line == null ? liveOddMap.get(keyNoLn(item.eventId, item.market, item.side)) : null)
      ?? null;
    const oddUse = marketOdd && marketOdd > 1.01 ? marketOdd : Number(item.odd) || 1.5;
    const adj = computeContextAdjustment({ ...item, odd: oddUse }, ctx, agent);
    const backedSide = (item.side === 'away' || item.side === 'dcx2') ? 'away' : 'home';
    const curStarters = Array.isArray(ctx?.[backedSide]?.starters) ? ctx[backedSide].starters : [];
    const prevSnap = Array.isArray(item.startersSnap) ? item.startersSnap : [];
    let droppedStarters = 0;
    if (prevSnap.length >= 3 && curStarters.length >= 3) {
      const curSet = new Set(curStarters.map((n) => String(n).toLowerCase()));
      droppedStarters = prevSnap.filter((n) => !curSet.has(String(n).toLowerCase())).length;
    }
    const oldOdd = Number(item.odd) || oddUse;
    const oddDrift = marketOdd && oldOdd > 1.01 ? (marketOdd / oldOdd - 1) : 0;
    const injLimit = agent?.id === 'conservador' ? 3.2 : agent?.id === 'combinadas' ? 3.5 : 4.2;
    const fundFloor = agent?.id === 'conservador' ? 50 : agent?.id === 'valor' ? 40 : 46;
    const hasSevereInj = Boolean(ctx) && adj.backedInjScore >= injLimit;
    const fundCollapsed = Boolean(ctx) && adj.fundScore < fundFloor;
    const severeAdverseOdd = Boolean(marketOdd) && oddDrift >= 0.14 && adj.evAdj < -0.04;
    return { ctx, marketOdd, adj, curStarters, droppedStarters, oddDrift, hasSevereInj, fundCollapsed, severeAdverseOdd };
  };

  const confirmed = [];
  const adjusted = [];
  const cancelled = [];

  for (const p of sim?.picks || []) {
    if (p.legacy || p.status !== 'PENDING') continue;
    const startMs = Date.parse(p.commenceTime || '');
    if (!Number.isFinite(startMs) || startMs < minStart || startMs > maxStart) continue;
    const agent = agById.get(p.agentId || 'valor');
    if (!agent) continue;

    const r = evalItem(p, agent);
    if (r.hasSevereInj || r.fundCollapsed || r.severeAdverseOdd) {
      const reasons = [];
      if (r.hasSevereInj) reasons.push('nova baixa crítica no onze');
      if (r.fundCollapsed) reasons.push(`fundamentos caíram (${r.adj.fundScore}/100)`);
      if (r.severeAdverseOdd) reasons.push(`odd derivou +${(r.oddDrift * 100).toFixed(0)}% contra`);
      const note = reasons.join(' · ');
      p.status = 'VOID';
      p.pnl = 0;
      p.settledAt = now;
      p.recheckAt = now;
      p.recheckStatus = 'CANCELLED';
      p.recheckNote = note;
      p.score = `Anulada na revisão (${note})`;
      cancelled.push({
        id: p.id,
        agentId: agent.id,
        label: p.label,
        home: p.home,
        away: p.away,
        odd: Number(p.odd),
        stake: Number(p.stake),
        reason: note,
        commenceTime: p.commenceTime,
      });
      continue;
    }

    const oldStake = Number(p.stake) || 0;
    const oldFund = Number(p.fundScore ?? 55);
    const stk = computeDynamicStake(agent, { ...p, ev: r.adj.evAdj, fundScore: r.adj.fundScore, _w: segWeight(agent, p) }, agent.bankCurrent, false);
    const notes = [];
    if (r.droppedStarters >= 2) notes.push(`${r.droppedStarters} alterações no onze`);
    if (Math.abs(r.adj.fundScore - oldFund) >= 6) notes.push(`Fund. ${oldFund}→${r.adj.fundScore}`);
    if (r.marketOdd && Math.abs(r.oddDrift) >= 0.08) notes.push(`odd ${Number(p.odd).toFixed(2)}→${r.marketOdd.toFixed(2)}`);
    if (Math.abs(stk.stake - oldStake) >= 1.0) notes.push(`stake ${oldStake.toFixed(2)}€→${stk.stake.toFixed(2)}€`);

    if (r.curStarters.length) p.startersSnap = r.curStarters.slice(0, 11);
    p.recheckAt = now;
    if (notes.length) {
      p.pModel = r.adj.pAdj;
      p.ev = r.adj.evAdj;
      p.fundScore = r.adj.fundScore;
      p.scouting = r.adj.scouting;
      p.stake = stk.stake;
      p.stakeTier = stk.tier;
      p.stakeReason = stk.stakeReason;
      p.recheckStatus = 'ADJUSTED';
      p.recheckNote = notes.join(' · ');
      adjusted.push({
        id: p.id,
        agentId: agent.id,
        label: p.label,
        home: p.home,
        away: p.away,
        odd: Number(p.odd),
        oldStake,
        newStake: stk.stake,
        fundScore: r.adj.fundScore,
        reason: p.recheckNote,
        commenceTime: p.commenceTime,
      });
    } else {
      p.recheckStatus = 'CONFIRMED';
      p.recheckNote = 'Confirmada (onze, lesões e odd estáveis)';
      confirmed.push({ id: p.id, agentId: agent.id, label: p.label, home: p.home, away: p.away });
    }
  }

  for (const tk of sim?.tickets || []) {
    if (tk.legacy || tk.status !== 'PENDING') continue;
    const legs = tk.legs || [];
    const upcomingLegs = legs.filter((l) => {
      if (l.status !== 'PENDING') return false;
      const startMs = Date.parse(l.commenceTime || '');
      return Number.isFinite(startMs) && startMs >= minStart && startMs <= maxStart;
    });
    if (!upcomingLegs.length) continue;
    const agent = agById.get(tk.agentId || 'combinadas');
    if (!agent) continue;

    let voidedAny = 0;
    const legNotes = [];
    for (const l of upcomingLegs) {
      const r = evalItem(l, agent);
      if (r.curStarters.length) l.startersSnap = r.curStarters.slice(0, 11);
      if (r.hasSevereInj || r.fundCollapsed || r.severeAdverseOdd) {
        l.status = 'VOID';
        const rs = r.hasSevereInj ? 'baixa crítica' : r.fundCollapsed ? `Fund. ${r.adj.fundScore}` : 'odd adversa';
        l.score = `Anulada (${rs})`;
        voidedAny++;
        legNotes.push(`${l.label}: ${rs}`);
      } else if (r.droppedStarters >= 2) {
        legNotes.push(`${l.home}: ${r.droppedStarters} trocas no onze`);
      }
    }

    tk.recheckAt = now;
    const activeLegs = legs.filter((l) => l.status !== 'VOID');
    if (!activeLegs.length) {
      tk.status = 'VOID';
      tk.pnl = 0;
      tk.settledAt = now;
      tk.recheckStatus = 'CANCELLED';
      tk.recheckNote = legNotes.join(' · ') || 'Todas as pernas anuladas';
      cancelled.push({ id: tk.id, agentId: agent.id, label: tk.title, odd: Number(tk.odd), stake: Number(tk.stake), reason: tk.recheckNote });
      continue;
    }

    const oldOdd = Number(tk.odd) || 1;
    const oldStake = Number(tk.stake) || 0;
    const newOdd = +activeLegs.reduce((pr, l) => pr * (Number(l.odd) || 1), 1).toFixed(2);
    const newProb = +activeLegs.reduce((pr, l) => pr * (Number(l.pModel) || 0.5), 1).toFixed(4);
    const avgFund = Math.round(activeLegs.reduce((s, l) => s + (Number(l.fundScore) || 55), 0) / activeLegs.length);
    const stk = computeDynamicStake(agent, { ev: newProb * newOdd - 1, fundScore: avgFund, _w: 1 }, agent.bankCurrent, true);

    if (voidedAny > 0 || Math.abs(stk.stake - oldStake) >= 1.0 || legNotes.length) {
      tk.odd = newOdd;
      tk.pModel = newProb;
      tk.stake = stk.stake;
      tk.stakeTier = stk.tier;
      tk.stakeReason = stk.stakeReason;
      tk.recheckStatus = 'ADJUSTED';
      const bits = [...legNotes];
      if (voidedAny > 0) bits.push(`odd ${oldOdd.toFixed(2)}→${newOdd.toFixed(2)}`);
      if (Math.abs(stk.stake - oldStake) >= 1.0) bits.push(`stake ${oldStake.toFixed(2)}€→${stk.stake.toFixed(2)}€`);
      tk.recheckNote = bits.join(' · ');
      adjusted.push({ id: tk.id, agentId: agent.id, label: tk.title, odd: newOdd, oldStake, newStake: stk.stake, reason: tk.recheckNote });
    } else {
      tk.recheckStatus = 'CONFIRMED';
      tk.recheckNote = 'Confirmada (onzes, lesões e odds estáveis)';
      confirmed.push({ id: tk.id, agentId: agent.id, label: tk.title });
    }
  }

  return {
    totalChecked: confirmed.length + adjusted.length + cancelled.length,
    confirmed,
    adjusted,
    cancelled,
    checkedAt: now,
  };
}

/**
 * Constrói a retrospetiva consolidada de fim do dia (resultados, banca, aprendizagens e revisão do dia seguinte).
 */
export function buildDailyRetrospective(agentsState, sim, combosHistory = null, recheck = null, now = Date.now()) {
  let day;
  try {
    day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  } catch {
    day = new Date(now).toISOString().slice(0, 10);
  }
  const dayOf = (ms) => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString().slice(0, 10);
    }
  };
  const allItems = [
    ...(sim?.picks || []).filter((p) => !p.legacy),
    ...(sim?.tickets || []).filter((t) => !t.legacy),
  ];
  const dayDone = allItems.filter((x) => {
    if (x.status !== 'GREEN' && x.status !== 'RED' && x.status !== 'VOID') return false;
    const ms = Number(x.settledAt) || 0;
    return ms > 0 && dayOf(ms) === day;
  });

  const byAgent = [];
  let totG = 0, totR = 0, totV = 0, totStk = 0, totPnl = 0, totalBank = 0;
  for (const ag of agentsState?.agents || []) {
    const mine = dayDone.filter((x) => (x.agentId || (Array.isArray(x.legs) ? 'combinadas' : 'valor')) === ag.id);
    const g = mine.filter((x) => x.status === 'GREEN').length;
    const r = mine.filter((x) => x.status === 'RED').length;
    const v = mine.filter((x) => x.status === 'VOID').length;
    const st = mine.filter((x) => x.status === 'GREEN' || x.status === 'RED').reduce((a, x) => a + (Number(x.stake) || 0), 0);
    const pnl = +mine.reduce((a, x) => a + (Number(x.pnl) || 0), 0).toFixed(2);
    const bank = Number(ag.bankCurrent) || 100;
    const scale = computeBankrollScale(ag, bank, ag.strategy?.mode === 'combos');
    const j0 = ag.journal?.[0] || {};
    const topLesson = (j0.lessons || []).find((l) => !/Sem apostas liquidadas|^\d+\/\d+ apostas resolvidas/i.test(l)) || '';
    const topChange = (j0.changes || []).find((c) => !/^Estratégia mantida\.$/i.test(c)) || '';
    totG += g; totR += r; totV += v; totStk += st; totPnl += pnl; totalBank += bank;
    byAgent.push({
      id: ag.id,
      icon: ag.icon,
      name: ag.name,
      greens: g,
      reds: r,
      voids: v,
      pnl,
      bankCurrent: +bank.toFixed(2),
      tierLabel: scale.tierLabel,
      topLesson,
      topChange,
    });
  }
  const bestAgent = [...byAgent].filter((a) => a.greens + a.reds > 0).sort((a, b) => b.pnl - a.pnl)[0] || null;
  const goldDay = (combosHistory?.days || []).find((d) => d.date === day)?.gold || null;
  const retro = {
    date: day,
    at: now,
    greens: totG,
    reds: totR,
    voids: totV,
    staked: +totStk.toFixed(2),
    pnl: +totPnl.toFixed(2),
    roi: totStk > 0 ? +(totPnl / totStk).toFixed(4) : 0,
    totalBank: +totalBank.toFixed(2),
    bestAgent: bestAgent ? { id: bestAgent.id, icon: bestAgent.icon, name: bestAgent.name, pnl: bestAgent.pnl, greens: bestAgent.greens, reds: bestAgent.reds } : null,
    gold: goldDay ? {
      ouroStatus: goldDay.ouro?.status || null,
      ouroLabel: goldDay.ouro?.label || null,
      dobStatus: goldDay.dobradinha?.status || null,
      dobOdd: goldDay.dobradinha?.odd || null,
      euroStatus: goldDay.euromilhoes?.status || null,
      euroOdd: goldDay.euromilhoes?.odd || null,
    } : null,
    agents: byAgent,
    recheck: recheck ? {
      totalChecked: recheck.totalChecked || 0,
      confirmedCount: (recheck.confirmed || []).length,
      adjusted: (recheck.adjusted || []).slice(0, 8),
      cancelled: (recheck.cancelled || []).slice(0, 8),
    } : null,
  };

  agentsState.lastRetrospective = retro;
  const prevList = Array.isArray(agentsState.retrospectives) ? agentsState.retrospectives : [];
  agentsState.retrospectives = [retro, ...prevList.filter((r) => r.date !== day)].slice(0, 14);
  return retro;
}
