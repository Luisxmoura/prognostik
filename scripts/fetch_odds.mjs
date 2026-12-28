import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadAgents, collectClaimedEventIds, selectAgentPicks, reviewAllAgents, computeContextAdjustment, computeAgentMerit, recheckUpcomingAgentBets, buildDailyRetrospective } from './agents.mjs';
import { buildAlertMessages, buildTelegramMessages, sendTelegramAlert } from './notify_telegram.mjs';

// Modos:
//   node scripts/fetch_odds.mjs                  -> manhã: fecha resultados, recolhe odds+contexto e cria apostas dos 5 agentes
//   node scripts/fetch_odds.mjs --settle         -> fim do dia: verifica resultados, atualiza banca e agentes aprendem
//   node scripts/fetch_odds.mjs --refresh-context -> atualiza context.json (ESPN + EuroLeague, 0 créditos API)
//   node scripts/fetch_odds.mjs --refresh-context --topup-specials -> também permite aos agentes adicionar apostas nos novos mercados (0 créditos)
const SETTLE_ONLY = process.argv.includes('--settle');
const EOD_MODE = process.argv.includes('--eod');
const REFRESH_CONTEXT_ONLY = process.argv.includes('--refresh-context');
const TOPUP_SPECIALS = process.argv.includes('--topup-specials');
const FORCE_ALL = process.argv.includes('--force-all') || process.env.FORCE_ALL === 'true';
const EUROLEAGUE_GAMES_URL =
  'https://feeds.incrowdsports.com/provider/euroleague-feeds/v2/competitions/E/seasons/E2026/games?limit=400';

const API_BASE = 'https://api.the-odds-api.com/v4/sports';
const KAMBI_TENNIS_URL =
  'https://eu-offering-api.kambicdn.com/offering/v2018/ubse/listView/tennis.json?lang=en_GB&market=ZZ';

const BASKETBALL_LEAGUES = ['basketball_nba', 'basketball_euroleague'];
const PRIMARY_SOCCER_LEAGUES = [
  'soccer_portugal_primeira_liga',
  'soccer_epl',
  'soccer_efl_champ',
  'soccer_spain_la_liga',
  'soccer_germany_bundesliga',
  'soccer_italy_serie_a',
  'soccer_belgium_first_div',
  'soccer_france_ligue_one',
  'soccer_netherlands_eredivisie',
];
const FALLBACK_SOCCER_LEAGUES = ['soccer_uefa_champs_league'];
const UEFA_EUROPEAN_LEAGUES = ['soccer_uefa_champs_league', 'soccer_uefa_europa_league'];

export const ESPN_MAP = {
  basketball_nba: ['basketball/nba'],
  soccer_portugal_primeira_liga: ['soccer/por.1'],
  soccer_epl: ['soccer/eng.1'],
  soccer_efl_champ: ['soccer/eng.2'],
  soccer_spain_la_liga: ['soccer/esp.1'],
  soccer_italy_serie_a: ['soccer/ita.1'],
  soccer_germany_bundesliga: ['soccer/ger.1'],
  soccer_belgium_first_div: ['soccer/bel.1'],
  soccer_france_ligue_one: ['soccer/fra.1'],
  soccer_netherlands_eredivisie: ['soccer/ned.1'],
  soccer_uefa_champs_league: ['soccer/uefa.champions'],
  soccer_uefa_europa_league: ['soccer/uefa.europa'],
};

const SPORTSGAMBLER_MAP = {
  soccer_epl: 'https://www.sportsgambler.com/injuries/football/england-premier-league/',
  soccer_efl_champ: 'https://www.sportsgambler.com/injuries/football/england-championship/',
  soccer_spain_la_liga: 'https://www.sportsgambler.com/injuries/football/spain-la-liga/',
  soccer_germany_bundesliga: 'https://www.sportsgambler.com/injuries/football/germany-bundesliga/',
  soccer_italy_serie_a: 'https://www.sportsgambler.com/injuries/football/italy-serie-a/',
  soccer_france_ligue_one: 'https://www.sportsgambler.com/injuries/football/france-ligue-1/',
  soccer_netherlands_eredivisie: 'https://www.sportsgambler.com/injuries/football/netherlands-eredivisie/',
  soccer_portugal_primeira_liga: 'https://www.sportsgambler.com/injuries/football/portugal-primeira-liga/',
  soccer_belgium_first_div: 'https://www.sportsgambler.com/injuries/football/belgium-first-division-a/',
  soccer_uefa_champs_league: 'https://www.sportsgambler.com/injuries/football/uefa-champions-league/',
  soccer_uefa_europa_league: 'https://www.sportsgambler.com/injuries/football/uefa-europa-league/',
};

const BOOK_NAMES = {
  betclic_fr: 'Betclic',
  pinnacle: 'Pinnacle',
  unibet_fr: 'Unibet',
  onexbet: '1xBet',
  betsson: 'Betsson',
  williamhill: 'William Hill',
  winamax_fr: 'Winamax',
  marathonbet: 'Marathonbet',
};

const apiKey = (process.env.ODDS_API_KEY || '').trim();
function requireKey() {
  if (apiKey) return;
  console.error('Erro: A variável de ambiente ODDS_API_KEY não está definida.');
  process.exit(1);
}

const redact = (value) =>
  String(value ?? '')
    .replaceAll(apiKey, '[REDACTED]')
    .replace(/apiKey=[^&\s]+/gi, 'apiKey=[REDACTED]');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const normName = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(fc|sc|cf|ac|cd|ud|afc|club|de|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

let requestsUsed = null;
let requestsRemaining = null;
let requestsLast = null;

function captureQuotaHeaders(headers) {
  const used = headers.get('x-requests-used');
  const remaining = headers.get('x-requests-remaining');
  const last = headers.get('x-requests-last');
  if (used !== null) requestsUsed = used;
  if (remaining !== null) requestsRemaining = remaining;
  if (last !== null) requestsLast = last;
}

async function apiGet(pathname, params = {}) {
  const search = new URLSearchParams({ ...params, apiKey });
  const res = await fetch(`${API_BASE}${pathname}?${search.toString()}`, {
    headers: { Accept: 'application/json' },
  });
  captureQuotaHeaders(res.headers);
  if (!res.ok) throw new Error(`HTTP ${res.status} (${res.statusText || 'erro da API'})`);
  return res.json();
}

const isoWindow = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 19) + 'Z';

function writeJsonAtomic(path, data, indent = 2) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, indent) + '\n', 'utf8');
  renameSync(tmp, path);
}

// ---------- Modelo de calibração (aprende com GREEN/RED) ----------
function createEmptySim() {
  return {
    updatedAt: Date.now(),
    bankStart: 100,
    bankCurrent: 100,
    model: { version: 1, settledCount: 0, greens: 0, reds: 0, voids: 0, brierSum: 0, brierBaseSum: 0, slope: 1, buckets: {} },
    picks: [],
    tickets: [],
  };
}

function loadSim(simPath) {
  if (!existsSync(simPath)) return createEmptySim();
  try {
    const raw = JSON.parse(readFileSync(simPath, 'utf8'));
    const base = createEmptySim();
    return {
      ...base,
      ...raw,
      model: { ...base.model, ...(raw?.model || {}), buckets: { ...(raw?.model?.buckets || {}) } },
      picks: Array.isArray(raw?.picks) ? raw.picks : [],
      tickets: Array.isArray(raw?.tickets) ? raw.tickets : [],
    };
  } catch {
    return createEmptySim();
  }
}

const oddTier = (o) => (o < 1.5 ? 'fav' : o < 2.15 ? 'mid' : 'dog');
function bucketKeysFor(m) {
  const mk = m.market === 'totals'
    ? `${m.sport}_totals_${m.side}`
    : m.market === 'dc'
      ? `${m.sport}_dc`
      : m.market === 'dnb'
        ? `${m.sport}_dnb`
        : m.market === 'spreads'
          ? `${m.sport}_spreads`
          : m.market === 'btts'
            ? `${m.sport}_btts_${m.side}`
            : m.market === 'team_totals'
              ? `${m.sport}_team_totals`
              : m.market === 'corners'
                ? `${m.sport}_corners_${m.side}`
                : m.market === 'cards'
                  ? `${m.sport}_cards_${m.side}`
                  : m.market === 'sot'
                    ? `${m.sport}_sot_${m.side}`
                    : `${m.sport}_h2h`;
  return [`sp:${m.sport}`, `sm:${mk}`, `od:${oddTier(m.odd)}`];
}

function calibrateProb(model, pBase, meta) {
  const p0 = clamp(pBase, 0.03, 0.97);
  if (!(model?.settledCount >= 100)) return { p: p0, confAdj: 0 };
  const z = Math.log(p0 / (1 - p0));
  const slope = clamp(Number(model.slope) || 1, 0.7, 1.35);
  const bk = model.buckets || {};
  const [a, b, c] = bucketKeysFor(meta);
  const zCal = slope * z + 0.25 * (bk[a]?.bias || 0) + 0.5 * (bk[b]?.bias || 0) + 0.25 * (bk[c]?.bias || 0);
  const p = 1 / (1 + Math.exp(-zCal));
  const sm = bk[b];
  const roi = sm && sm.staked > 0 ? sm.pnl / sm.staked : 0;
  return { p, confAdj: Math.round(clamp((p - p0) * 120 + roi * 15, -12, 12)) };
}

function learnFromSettledPick(model, pick) {
  if (pick.status === 'VOID') {
    model.voids = (model.voids || 0) + 1;
    return;
  }
  if (pick.status !== 'GREEN' && pick.status !== 'RED') return;
  const y = pick.status === 'GREEN' ? 1 : 0;
  const pBase = clamp(Number(pick.pBase) || 0.5, 0.03, 0.97);
  const pModel = clamp(Number(pick.pModel) || pBase, 0.03, 0.97);
  model.settledCount = (model.settledCount || 0) + 1;
  if (y) model.greens = (model.greens || 0) + 1;
  else model.reds = (model.reds || 0) + 1;
  model.brierBaseSum = +((model.brierBaseSum || 0) + (pBase - y) ** 2).toFixed(6);
  model.brierSum = +((model.brierSum || 0) + (pModel - y) ** 2).toFixed(6);
  const z = Math.log(pBase / (1 - pBase));
  const sl = clamp(Number(model.slope) || 1, 0.7, 1.35);
  const pHat = 1 / (1 + Math.exp(-sl * z));
  const eta = 0.08 / Math.sqrt(1 + model.settledCount / 10);
  model.slope = +clamp(sl - eta * ((pHat - y) * z + 0.05 * (sl - 1)), 0.7, 1.35).toFixed(4);
  for (const key of bucketKeysFor(pick)) {
    const b = model.buckets[key] || { n: 0, w: 0, e: 0, pnl: 0, staked: 0, bias: 0 };
    b.n += 1;
    b.w += y;
    b.e = +(b.e + pBase).toFixed(4);
    b.pnl = +(b.pnl + (Number(pick.pnl) || 0)).toFixed(2);
    b.staked = +(b.staked + (Number(pick.stake) || 1)).toFixed(2);
    const pm = clamp(b.e / b.n, 0.08, 0.92);
    b.bias = +clamp((b.w - b.e) / (b.n * pm * (1 - pm) + 1.6), -0.45, 0.45).toFixed(4);
    model.buckets[key] = b;
  }
}

// ---------- Verificação de resultados ----------
export function gradeOutcome(leg, hs, as, stats = null) {
  // ténis: só temos o vencedor, não o total de jogos
  if (leg.sport === 'T' && leg.market === 'totals') return 'VOID';
  if (leg.market === 'corners') {
    const val = stats && Number.isFinite(Number(stats.cornersTotal)) ? Number(stats.cornersTotal) : NaN;
    const line = Number(leg.line);
    if (!Number.isFinite(val) || !Number.isFinite(line)) return null;
    if (val === line) return 'VOID';
    return leg.side === 'under' ? (val < line ? 'GREEN' : 'RED') : (val > line ? 'GREEN' : 'RED');
  }
  if (leg.market === 'cards') {
    const val = stats && Number.isFinite(Number(stats.cardsTotal)) ? Number(stats.cardsTotal) : NaN;
    const line = Number(leg.line);
    if (!Number.isFinite(val) || !Number.isFinite(line)) return null;
    if (val === line) return 'VOID';
    return leg.side === 'under' ? (val < line ? 'GREEN' : 'RED') : (val > line ? 'GREEN' : 'RED');
  }
  if (leg.market === 'sot') {
    const val = stats && Number.isFinite(Number(stats.sotTotal)) ? Number(stats.sotTotal) : NaN;
    const line = Number(leg.line);
    if (!Number.isFinite(val) || !Number.isFinite(line)) return null;
    if (val === line) return 'VOID';
    return leg.side === 'under' ? (val < line ? 'GREEN' : 'RED') : (val > line ? 'GREEN' : 'RED');
  }
  if (!Number.isFinite(hs) || !Number.isFinite(as)) return null;
  if (leg.market === 'h2h') {
    if (leg.side === 'draw') return hs === as ? 'GREEN' : 'RED';
    if (hs === as) return leg.threeWay ? 'RED' : 'VOID';
    if (leg.side === 'home') return hs > as ? 'GREEN' : 'RED';
    if (leg.side === 'away') return as > hs ? 'GREEN' : 'RED';
  }
  if (leg.market === 'spreads') {
    const line = Number(leg.line);
    if (!Number.isFinite(line)) return null;
    if (leg.side === 'home') {
      const diff = hs + line - as;
      return diff === 0 ? 'VOID' : diff > 0 ? 'GREEN' : 'RED';
    }
    if (leg.side === 'away') {
      const diff = as + line - hs;
      return diff === 0 ? 'VOID' : diff > 0 ? 'GREEN' : 'RED';
    }
  }
  if (leg.market === 'totals') {
    const total = hs + as;
    const line = Number(leg.line);
    if (!Number.isFinite(line)) return null;
    if (total === line) return 'VOID';
    if (leg.side === 'over') return total > line ? 'GREEN' : 'RED';
    if (leg.side === 'under') return total < line ? 'GREEN' : 'RED';
  }
  if (leg.market === 'dc') {
    if (leg.side === 'dc1x' || leg.side === '1x') return hs >= as ? 'GREEN' : 'RED';
    if (leg.side === 'dcx2' || leg.side === 'x2') return as >= hs ? 'GREEN' : 'RED';
    if (leg.side === 'dc12' || leg.side === '12') return hs !== as ? 'GREEN' : 'RED';
  }
  if (leg.market === 'dnb') {
    if (hs === as) return 'VOID';
    if (leg.side === 'home') return hs > as ? 'GREEN' : 'RED';
    if (leg.side === 'away') return as > hs ? 'GREEN' : 'RED';
  }
  if (leg.market === 'btts') {
    const yes = hs > 0 && as > 0;
    return (leg.side === 'no' ? !yes : yes) ? 'GREEN' : 'RED';
  }
  if (leg.market === 'team_totals') {
    const val = String(leg.side || '').startsWith('away') ? as : hs;
    const line = Number(leg.line);
    if (!Number.isFinite(line)) return null;
    if (val === line) return 'VOID';
    return String(leg.side || '').includes('under') ? (val < line ? 'GREEN' : 'RED') : (val > line ? 'GREEN' : 'RED');
  }
  return null;
}

export function namesMatch(a, b, tennis = false) {
  const na = normName(a);
  const nb = normName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const A = na.split(' '), B = nb.split(' ');
  if (tennis) return A.at(-1) === B.at(-1) && A[0][0] === B[0][0];
  const [s, l] = A.length < B.length ? [A, B] : [B, A];
  return s.join('').length > 3 && s.every((w) => l.includes(w));
  
  
  
  
}

async function fetchEspnScores(espnPath, yyyymmdd) {
  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/scoreboard?dates=${yyyymmdd}`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const ev of data?.events || []) {
      const comps = [...(ev?.competitions || []), ...(ev?.groupings || []).flatMap((g) => g?.competitions || [])];
      for (const comp of comps) {
        if (!comp?.status?.type?.completed) continue;
        const cs = comp?.competitors || [];
        if (cs.length !== 2) continue;
        const home = cs.find((c) => c.homeAway === 'home') || cs[0];
        const away = cs.find((c) => c.homeAway === 'away') || cs[1];
        const nameOf = (c) => c?.team?.displayName || c?.athlete?.displayName || c?.athlete?.fullName || '';
        const scoreOf = (c) => {
          const n = Number(c?.score);
          if (Number.isFinite(n) && c?.score !== '' && c?.score != null) return n;
          if (typeof c?.winner === 'boolean') return c.winner ? 1 : 0; // ténis: só interessa o vencedor
          return NaN;
        };
        const hName = nameOf(home);
        const aName = nameOf(away);
        const hs = scoreOf(home);
        const as = scoreOf(away);
        if (hName && aName && Number.isFinite(hs) && Number.isFinite(as)) {
          out.push({
            date: Date.parse(comp.date || ev.date),
            eventId: String(ev.id || comp.id || ''),
            espnPath,
            home: hName,
            away: aName,
            homeScore: hs,
            awayScore: as,
            tennis: espnPath.startsWith('tennis'),
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

const espnBoxStatsCache = new Map();
async function fetchEspnBoxStats(espnPath, eventId) {
  if (!espnPath || !eventId || espnPath.startsWith('tennis')) return null;
  const key = `${espnPath}:${eventId}`;
  if (espnBoxStatsCache.has(key)) return espnBoxStatsCache.get(key);
  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/summary?event=${encodeURIComponent(eventId)}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7000) }
    );
    if (!res.ok) { espnBoxStatsCache.set(key, null); return null; }
    const sum = await res.json();
    const teams = sum?.boxscore?.teams || [];
    if (teams.length < 2) { espnBoxStatsCache.set(key, null); return null; }
    const read = (tb, nm) => {
      const v = Number(tb?.statistics?.find((s) => s.name === nm)?.displayValue);
      return Number.isFinite(v) ? v : null;
    };
    const [t0, t1] = teams;
    const c0 = read(t0, 'wonCorners'), c1 = read(t1, 'wonCorners');
    const y0 = read(t0, 'yellowCards'), y1 = read(t1, 'yellowCards');
    const r0 = read(t0, 'redCards'), r1 = read(t1, 'redCards');
    const s0 = read(t0, 'shotsOnTarget'), s1 = read(t1, 'shotsOnTarget');
    const obj = {
      team0: String(t0?.team?.displayName || ''),
      corners0: c0, corners1: c1,
      cornersTotal: c0 != null && c1 != null ? c0 + c1 : null,
      cards0: (y0 != null || r0 != null) ? (y0 || 0) + (r0 || 0) : null,
      cards1: (y1 != null || r1 != null) ? (y1 || 0) + (r1 || 0) : null,
      cardsTotal: (y0 != null || y1 != null || r0 != null || r1 != null) ? (y0 || 0) + (y1 || 0) + (r0 || 0) + (r1 || 0) : null,
      sot0: s0, sot1: s1,
      sotTotal: s0 != null && s1 != null ? s0 + s1 : null,
    };
    espnBoxStatsCache.set(key, obj);
    return obj;
  } catch {
    espnBoxStatsCache.set(key, null);
    return null;
  }
}

async function fetchEuroleagueScores() {
  try {
    const res = await fetch(EUROLEAGUE_GAMES_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const g of data?.data || []) {
      const st = String(g?.status || '').toLowerCase();
      if (!(st === 'result' || Boolean(g?.played))) continue;
      if (!g?.home?.name || !g?.away?.name || !g?.date) continue;
      const hs = Number(g.home.score);
      const as = Number(g.away.score);
      if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
      out.push({
        date: Date.parse(g.date),
        home: String(g.home.name),
        away: String(g.away.name),
        homeScore: hs,
        awayScore: as,
        tennis: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function settlePendingSimulations(sim) {
  const cutoff = Date.now() - 95 * 60 * 1000; // jogo começou há pelo menos 1h35 (só fecha se concluído)
  const staleVoidCutoff = Date.now() - 96 * 3600 * 1000;
  const items = [];
  for (const p of sim.picks) if (p.status === 'PENDING' && Date.parse(p.commenceTime) < cutoff) items.push(p);
  for (const tk of sim.tickets)
    if (tk.status === 'PENDING')
      for (const l of tk.legs || []) if (l.status === 'PENDING' && Date.parse(l.commenceTime) < cutoff) items.push(l);
  if (!items.length) return [];

  // 0) EuroLeague oficial (gratuito, 0 créditos)
  let euroGames = null;
  for (const it of items) {
    if (it.sportKey !== 'basketball_euroleague') continue;
    if (euroGames === null) euroGames = await fetchEuroleagueScores();
    const t = Date.parse(it.commenceTime);
    const hit = euroGames.find(
      (g) =>
        !(Math.abs(g.date - t) > 24 * 36e5) &&
        ((euroNamesMatch(g.home, it.home) && euroNamesMatch(g.away, it.away)) ||
          (euroNamesMatch(g.home, it.away) && euroNamesMatch(g.away, it.home)))
    );
    if (hit) {
      const swapped = !(euroNamesMatch(hit.home, it.home) && euroNamesMatch(hit.away, it.away));
      it._res = {
        hs: swapped ? hit.awayScore : hit.homeScore,
        as: swapped ? hit.homeScore : hit.awayScore,
        tennis: false,
      };
    }
  }

  // 1) Placar final via ESPN (gratuito). Procura no dia UTC do jogo e no anterior (fusos dos EUA).
  const cache = new Map();
  for (const it of items) {
    if (it._res) continue;
    const paths = ESPN_MAP[it.sportKey] || (it.sport === 'T' ? ['tennis/atp', 'tennis/wta'] : []);
    const t = Date.parse(it.commenceTime);
    const days = [t, t - 864e5].map((x) => new Date(x).toISOString().slice(0, 10).replace(/-/g, ''));
    outer: for (const p of paths) {
      for (const d of days) {
        const key = `${p}:${d}`;
        if (!cache.has(key)) cache.set(key, await fetchEspnScores(p, d));
        const hit = (cache.get(key) || []).find(
          (g) =>
            !(Math.abs(g.date - t) > 12 * 36e5) &&
            ((namesMatch(g.home, it.home, it.sport === 'T') && namesMatch(g.away, it.away, it.sport === 'T')) ||
              (namesMatch(g.home, it.away, it.sport === 'T') && namesMatch(g.away, it.home, it.sport === 'T')))
        );
        if (hit) {
          const swapped = !(namesMatch(hit.home, it.home, it.sport === 'T') && namesMatch(hit.away, it.away, it.sport === 'T'));
          let boxStats = null;
          if ((it.market === 'corners' || it.market === 'cards' || it.market === 'sot') && hit.eventId) {
            boxStats = await fetchEspnBoxStats(hit.espnPath || p, hit.eventId);
          }
          it._res = {
            hs: swapped ? hit.awayScore : hit.homeScore,
            as: swapped ? hit.homeScore : hit.awayScore,
            tennis: hit.tennis,
            stats: boxStats,
          };
          break outer;
        }
      }
    }
  }

  // 2) Restantes ligas da The Odds API: endpoint /scores (custa créditos, só se necessário)
  const sports = SETTLE_ONLY ? [] : [...new Set(items.filter((x) => !x._res && x.sportKey && x.sportKey !== 'tennis_live').map((x) => x.sportKey))];
  const apiScores = new Map();
  for (const sk of sports) {
    try {
      const list = await apiGet(`/${encodeURIComponent(sk)}/scores`, { daysFrom: '3' });
      if (Array.isArray(list)) apiScores.set(sk, list);
    } catch (err) {
      console.warn(`[AVISO] Sem resultados da API para ${sk}: ${redact(err.message || err)}`);
    }
  }
  for (const it of items) {
    if (it._res) continue;
    const hit = (apiScores.get(it.sportKey) || []).find(
      (ev) =>
        ev?.completed &&
        Array.isArray(ev?.scores) &&
        (ev.id === it.eventId || (namesMatch(ev.home_team, it.home) && namesMatch(ev.away_team, it.away)))
    );
    if (hit) {
      const hs = Number(hit.scores.find((s) => s.name === hit.home_team)?.score);
      const as = Number(hit.scores.find((s) => s.name === hit.away_team)?.score);
      if (Number.isFinite(hs) && Number.isFinite(as)) it._res = { hs, as };
    }
  }

  const settled = [];
  const label = (r, leg) => {
    if (r.tennis) return r.hs > r.as ? 'Vitória do 1.º jogador' : 'Vitória do 2.º jogador';
    const base = `${r.hs} - ${r.as}`;
    if (leg?.market === 'corners' && Number.isFinite(r.stats?.cornersTotal)) return `${r.stats.cornersTotal} cantos (${r.stats.corners0}-${r.stats.corners1}) · ${base}`;
    if (leg?.market === 'cards' && Number.isFinite(r.stats?.cardsTotal)) return `${r.stats.cardsTotal} cartões (${r.stats.cards0}-${r.stats.cards1}) · ${base}`;
    if (leg?.market === 'sot' && Number.isFinite(r.stats?.sotTotal)) return `${r.stats.sotTotal} rem. baliza (${r.stats.sot0}-${r.stats.sot1}) · ${base}`;
    return base;
  };

  for (const p of sim.picks) {
    if (p.status !== 'PENDING') continue;
    let res = null;
    if (p._res) {
      res = gradeOutcome(p, p._res.hs, p._res.as, p._res.stats || null);
      if (res) p.score = label(p._res, p);
    } else if (Date.parse(p.commenceTime) < (p.agentId ? staleVoidCutoff : Date.now() - 48 * 3600 * 1000)) {
      res = 'VOID';
      p.score = 'Sem resultado oficial disponível (stake devolvida)';
    }
    delete p._res;
    if (!res) continue;
    p.status = res;
    p.settledAt = Date.now();
    p.pnl = res === 'GREEN' ? +(p.stake * (p.odd - 1)).toFixed(2) : res === 'RED' ? -p.stake : 0;
    sim.bankCurrent = +(sim.bankCurrent + p.pnl).toFixed(2);
    learnFromSettledPick(sim.model, p);
    settled.push(p);
  }

  for (const tk of sim.tickets) {
    if (tk.status !== 'PENDING') continue;
    for (const l of tk.legs || []) {
      if (l.status !== 'PENDING') continue;
      if (l._res) {
        const r = gradeOutcome(l, l._res.hs, l._res.as, l._res.stats || null);
        if (r) {
          l.status = r;
          l.score = label(l._res, l);
        }
      } else if (Date.parse(l.commenceTime) < staleVoidCutoff) {
        l.status = 'VOID';
        l.score = 'Sem resultado oficial';
      }
      delete l._res;
    }
    const legs = tk.legs || [];
    if (legs.some((l) => l.status === 'RED')) {
      tk.status = 'RED';
      tk.pnl = -tk.stake;
    } else if (legs.length && legs.every((l) => l.status === 'GREEN' || l.status === 'VOID')) {
      const eo = legs.reduce((a, l) => a * (l.status === 'GREEN' ? l.odd : 1), 1);
      tk.status = eo > 1 ? 'GREEN' : 'VOID';
      tk.pnl = tk.status === 'GREEN' ? +(tk.stake * (eo - 1)).toFixed(2) : 0;
    } else continue;
    tk.settledAt = Date.now();
    sim.bankCurrent = +(sim.bankCurrent + tk.pnl).toFixed(2);
    settled.push(tk);
  }
  return settled;
}

// ---------- Seleções candidatas (melhor odd EU vs probabilidade sem margem) ----------
function powerDevig(prices) {
  const inv = prices.reduce((s, x) => s + 1 / x, 0);
  if (inv <= 1.0001) return prices.map((x) => 1 / x / inv);
  let lo = 0.5;
  let hi = 1.5;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (prices.reduce((a, x) => a + x ** -mid, 0) > 1) lo = mid;
    else hi = mid;
  }
  const k = (lo + hi) / 2;
  const tot = prices.reduce((a, x) => a + x ** -k, 0);
  return prices.map((x) => x ** -k / tot);
}

function poissonOverP(lambda, line) {
  const maxK = Math.floor(line);
  if (!(lambda > 0)) return 0;
  let cdf = 0;
  let term = Math.exp(-lambda);
  for (let k = 0; k <= maxK; k++) {
    cdf += term;
    term *= lambda / (k + 1);
  }
  return clamp(1 - cdf, 0.02, 0.98);
}

function solveSoccerLambdas(pH, pA, pO25) {
  let lo = 1.4, hi = 4.2;
  for (let it = 0; it < 14; it++) {
    const mid = (lo + hi) / 2;
    if (poissonOverP(mid, 2.5) < pO25) lo = mid;
    else hi = mid;
  }
  const totLam = (lo + hi) / 2;
  const ratio = clamp(pH / Math.max(0.05, pH + pA), 0.18, 0.82);
  const lh = totLam * ratio;
  const la = totLam - lh;
  const p00 = Math.exp(-(lh + la)) * (1 - lh * la * -0.08);
  const pH0 = Math.exp(-la);
  const p0A = Math.exp(-lh);
  const pBtts = clamp(1 - pH0 - p0A + p00, 0.12, 0.88);
  return { lh, la, pBtts, pHomeO15: poissonOverP(lh, 1.5), pAwayO15: poissonOverP(la, 1.5) };
}

export function extractCandidateLegs(events, model, contextMatches = {}) {
  const out = [];
  const now = Date.now();
  for (const g of events) {
    const startMs = Date.parse(g.commence_time);
    if (!Number.isFinite(startMs) || startMs < now + 30 * 60 * 1000) continue;
    const sport = g.sport_key[0] === 's' ? 'F' : g.sport_key[0] === 'b' ? 'B' : 'T';
    const h2hBySide = {};
    let pOver25 = null;
    const marketsList = g.sport_key === 'basketball_nba' ? ['h2h', 'totals', 'spreads'] : ['h2h', 'totals'];
    for (const mk of marketsList) {
      const books = (g.bookmakers || [])
        .map((b) => ({ k: b.key, t: b.title || BOOK_NAMES[b.key] || b.key, o: b.markets?.find((m) => m.key === mk)?.outcomes }))
        .filter((b) => Array.isArray(b.o) && b.o.length >= 2);
      if (!books.length) continue;
      const sig = (o) => o.map((q) => `${q.name}:${q.point ?? ''}`).sort().join('|');
      const cnt = {};
      for (const b of books) cnt[sig(b.o)] = (cnt[sig(b.o)] || 0) + 1;
      const topSig = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
      const lineBooks = books.filter((b) => sig(b.o) === topSig);
      const mine = lineBooks[0];
      let ref = lineBooks.filter((b) => b.k === 'pinnacle');
      const pin = ref.length > 0;
      if (!pin) ref = lineBooks;
      const solo = lineBooks.length === 1;
      const refProbs = ref.map((b) => ({ b, probs: powerDevig(b.o.map((x) => x.price)) }));

      mine.o.forEach((o, idx) => {
        let bestPrice = o.price;
        let bestBook = mine.t;
        for (const b of lineBooks) {
          const q = b.o.find((x) => x.name === o.name);
          if (q && q.price > bestPrice) {
            bestPrice = q.price;
            bestBook = b.t;
          }
        }
        let pSum = 0;
        let pCnt = 0;
        for (const rp of refProbs) {
          const qi = rp.b.o.findIndex((x) => x.name === o.name);
          if (qi !== -1 && rp.probs[qi] > 0) {
            pSum += rp.probs[qi];
            pCnt += 1;
          }
        }
        const pBase = pCnt ? pSum / pCnt : 0;
        if (!(pBase > 0) || !(bestPrice > 1.02)) return;

        let side = 'home';
        let line = null;
        let label;
        if (mk === 'h2h') {
          if (o.name === 'Draw') {
            side = 'draw';
            label = 'Empate';
          } else if (o.name === g.away_team) {
            side = 'away';
            label = `Vencedor ${g.away_team}`;
          } else label = `Vencedor ${g.home_team}`;
        } else if (mk === 'spreads') {
          side = o.name === g.away_team ? 'away' : 'home';
          line = Number(o.point);
          const sg = line > 0 ? `+${line}` : String(line);
          label = `${o.name} ${sg}`;
        } else {
          side = o.name === 'Over' ? 'over' : 'under';
          line = Number(o.point);
          const unit = sport === 'F' ? 'golos' : sport === 'B' ? 'pontos' : 'jogos';
          label = `${side === 'over' ? 'Mais de' : 'Menos de'} ${line} ${unit}`;
        }
        const cal = calibrateProb(model, pBase, { sport, market: mk, side, odd: bestPrice });
        const baseConf = pin ? 82 : solo ? 62 : Math.min(76, 44 + 4 * ref.length);
        const legObj = {
          key: `${g.id}:${mk}:${side}:${line ?? ''}`,
          eventId: String(g.id),
          sport,
          sportKey: g.sport_key,
          league: g.sport_title || g.sport_key,
          home: g.home_team,
          away: g.away_team,
          commenceTime: g.commence_time,
          threeWay: sport === 'F' && mk === 'h2h',
          market: mk,
          side,
          line,
          label,
          odd: +Number(bestPrice).toFixed(2),
          bookmaker: bestBook,
          refSource: pin ? 'Pinnacle' : solo ? 'Power De-Vig' : `Consenso ${ref.length} casas`,
          pBase: +pBase.toFixed(4),
          pModel: +cal.p.toFixed(4),
          ev: +(cal.p * bestPrice - 1).toFixed(4),
          conf: clamp(baseConf + cal.confAdj, 35, 95),
        };
        out.push(legObj);
        if (mk === 'h2h' && sport === 'F') h2hBySide[side] = legObj;
        if (mk === 'totals' && sport === 'F' && side === 'over' && Math.abs((line || 0) - 2.5) < 0.2) pOver25 = pBase;
      });
    }
    if (sport === 'F') {
      const hLeg = h2hBySide.home;
      const dLeg = h2hBySide.draw;
      const aLeg = h2hBySide.away;
      if (hLeg && dLeg && aLeg && hLeg.pBase > 0 && dLeg.pBase > 0 && aLeg.pBase > 0 && hLeg.odd > 1.02 && dLeg.odd > 1.02 && aLeg.odd > 1.02) {
        const pushSynthetic = (mk, side, label, pRaw, oddRaw, bookmaker) => {
          const pBase = clamp(pRaw, 0.03, 0.97);
          const odd = +Number(oddRaw).toFixed(2);
          const cal = calibrateProb(model, pBase, { sport, market: mk, side, odd });
          out.push({
            key: `${g.id}:${mk}:${side}:`,
            eventId: String(g.id),
            sport,
            sportKey: g.sport_key,
            league: g.sport_title || g.sport_key,
            home: g.home_team,
            away: g.away_team,
            commenceTime: g.commence_time,
            threeWay: false,
            market: mk,
            side,
            line: null,
            label,
            odd,
            bookmaker,
            refSource: hLeg.refSource,
            pBase: +pBase.toFixed(4),
            pModel: +cal.p.toFixed(4),
            ev: +(cal.p * odd - 1).toFixed(4),
            conf: clamp((hLeg.conf - 2) + cal.confAdj, 35, 93),
          });
        };
        const odd1X = 1 / (1 / hLeg.odd + 1 / dLeg.odd);
        const p1X = hLeg.pBase + dLeg.pBase;
        if (odd1X >= 1.15 && odd1X <= 4.5 && p1X <= 0.92) {
          pushSynthetic('dc', 'dc1x', `Dupla Hipótese ${g.home_team} ou Empate (1X)`, p1X, odd1X, 'Mercado EU (1X/X2)');
        }
        const oddX2 = 1 / (1 / dLeg.odd + 1 / aLeg.odd);
        const pX2 = dLeg.pBase + aLeg.pBase;
        if (oddX2 >= 1.15 && oddX2 <= 4.5 && pX2 <= 0.92) {
          pushSynthetic('dc', 'dcx2', `Dupla Hipótese Empate ou ${g.away_team} (X2)`, pX2, oddX2, 'Mercado EU (1X/X2)');
        }
        if (dLeg.odd > 1.05 && (hLeg.pBase + aLeg.pBase) > 0.05) {
          const oddDnbH = hLeg.odd * (1 - 1 / dLeg.odd);
          const pDnbH = hLeg.pBase / (hLeg.pBase + aLeg.pBase);
          if (oddDnbH >= 1.18 && oddDnbH <= 4.5) {
            pushSynthetic('dnb', 'home', `DNB ${g.home_team} (Empate Anula)`, pDnbH, oddDnbH, 'Mercado EU (DNB)');
          }
          const oddDnbA = aLeg.odd * (1 - 1 / dLeg.odd);
          const pDnbA = aLeg.pBase / (hLeg.pBase + aLeg.pBase);
          if (oddDnbA >= 1.18 && oddDnbA <= 4.5) {
            pushSynthetic('dnb', 'away', `DNB ${g.away_team} (Empate Anula)`, pDnbA, oddDnbA, 'Mercado EU (DNB)');
          }
        }

        // Novos mercados de futebol (0 créditos API — verificáveis oficialmente na ESPN)
        const estOdd = (p) => +Math.max(1.05, 0.945 / clamp(p, 0.05, 0.94)).toFixed(2);
        const pushProp = (mk, side, line, label, pMkt, pMod, bookmaker, refSource, confBase = 66) => {
          const odd = estOdd(pMkt);
          if (odd < 1.25 || odd > 3.60) return;
          const pB = clamp(pMkt, 0.05, 0.95);
          const pRaw = clamp(pMod, 0.05, 0.95);
          const cal = calibrateProb(model, pRaw, { sport, market: mk, side, odd });
          out.push({
            key: `${g.id}:${mk}:${side}:${line ?? ''}`,
            eventId: String(g.id),
            sport,
            sportKey: g.sport_key,
            league: g.sport_title || g.sport_key,
            home: g.home_team,
            away: g.away_team,
            commenceTime: g.commence_time,
            threeWay: false,
            market: mk,
            side,
            line,
            label,
            odd,
            bookmaker,
            refSource,
            pBase: +pB.toFixed(4),
            pModel: +cal.p.toFixed(4),
            ev: +(cal.p * odd - 1).toFixed(4),
            conf: clamp(confBase + cal.confAdj, 40, 90),
          });
        };

        // 1) BTTS (Ambas Marcam) & Golos de Equipa via Dixon-Coles calibrado ao mercado real
        const lam = solveSoccerLambdas(hLeg.pBase, aLeg.pBase, pOver25 ?? 0.52);
        const ctx = contextMatches?.[String(g.id)];
        const hs = ctx?.home?.stats || {};
        const as = ctx?.away?.stats || {};
        let pBttsMod = lam.pBtts;
        if (hs.bttsRate != null && as.bttsRate != null) {
          const histBtts = (Number(hs.bttsRate) + Number(as.bttsRate)) / 200;
          pBttsMod = clamp(lam.pBtts * 0.65 + histBtts * 0.35, lam.pBtts - 0.09, lam.pBtts + 0.09);
        }
        pushProp('btts', 'yes', null, 'Ambas Marcam: Sim (BTTS)', lam.pBtts, pBttsMod, 'Mercado EU (BTTS)', 'Dixon-Coles EU', 68);
        pushProp('btts', 'no', null, 'Ambas Marcam: Não (BTTS)', 1 - lam.pBtts, 1 - pBttsMod, 'Mercado EU (BTTS)', 'Dixon-Coles EU', 68);

        // 2) Golos de Equipa (+1.5 golos)
        let pH15Mod = lam.pHomeO15, pA15Mod = lam.pAwayO15;
        if (ctx?.home?.avgF != null && ctx?.away?.avgA != null) {
          const lhHist = clamp((Number(ctx.home.avgF) + Number(ctx.away.avgA)) / 2, 0.3, 3.6);
          pH15Mod = clamp(lam.pHomeO15 * 0.62 + poissonOverP(lhHist, 1.5) * 0.38, lam.pHomeO15 - 0.09, lam.pHomeO15 + 0.09);
        }
        if (ctx?.away?.avgF != null && ctx?.home?.avgA != null) {
          const laHist = clamp((Number(ctx.away.avgF) + Number(ctx.home.avgA)) / 2, 0.3, 3.6);
          pA15Mod = clamp(lam.pAwayO15 * 0.62 + poissonOverP(laHist, 1.5) * 0.38, lam.pAwayO15 - 0.09, lam.pAwayO15 + 0.09);
        }
        pushProp('team_totals', 'home_over', 1.5, `${g.home_team} +1.5 golos`, lam.pHomeO15, pH15Mod, 'Mercado EU (Golos Equipa)', 'Dixon-Coles EU', 66);
        pushProp('team_totals', 'away_over', 1.5, `${g.away_team} +1.5 golos`, lam.pAwayO15, pA15Mod, 'Mercado EU (Golos Equipa)', 'Dixon-Coles EU', 66);

        // 3) Cantos, Cartões e Remates à Baliza (modelo Poisson sobre boxscores reais da ESPN)
        const hasSample = (Number(hs.sample) || 0) >= 2 && (Number(as.sample) || 0) >= 2;
        if (hasSample && hs.corners != null && as.corners != null) {
          const hC = Number(hs.corners), aC = Number(as.corners);
          const rawLam = (hs.cornersA != null && as.cornersA != null)
            ? ((hC + Number(as.cornersA)) / 2 + (aC + Number(hs.cornersA)) / 2)
            : (hC + aC);
          const lamMkt = 9.7 + clamp(Math.abs(hLeg.pBase - aLeg.pBase) * 0.7, 0, 0.45);
          const lamMod = clamp(rawLam * 0.62 + 9.7 * 0.38, 6.2, 13.8);
          for (const ln of [8.5, 9.5, 10.5]) {
            const pM = poissonOverP(lamMkt, ln);
            const pMd = clamp(poissonOverP(lamMod, ln), pM - 0.10, pM + 0.10);
            pushProp('corners', 'over', ln, `Mais de ${ln} cantos`, pM, pMd, 'Mercado EU (Cantos)', 'Modelo ESPN (Cantos)', 65);
            pushProp('corners', 'under', ln, `Menos de ${ln} cantos`, 1 - pM, 1 - pMd, 'Mercado EU (Cantos)', 'Modelo ESPN (Cantos)', 65);
          }
        }
        if (hasSample && hs.cardsF != null && as.cardsF != null) {
          const hCd = Number(hs.cardsF), aCd = Number(as.cardsF);
          const rawLam = (hs.cardsA != null && as.cardsA != null)
            ? ((hCd + Number(as.cardsA)) / 2 + (aCd + Number(hs.cardsA)) / 2)
            : (hCd + aCd);
          const lamMkt = 4.1;
          const lamMod = clamp(rawLam * 0.60 + 4.1 * 0.40, 2.2, 6.8);
          for (const ln of [3.5, 4.5]) {
            const pM = poissonOverP(lamMkt, ln);
            const pMd = clamp(poissonOverP(lamMod, ln), pM - 0.10, pM + 0.10);
            pushProp('cards', 'over', ln, `Mais de ${ln} cartões`, pM, pMd, 'Mercado EU (Cartões)', 'Modelo ESPN (Cartões)', 62);
            pushProp('cards', 'under', ln, `Menos de ${ln} cartões`, 1 - pM, 1 - pMd, 'Mercado EU (Cartões)', 'Modelo ESPN (Cartões)', 62);
          }
        }
        if (hasSample && hs.sotF != null && as.sotF != null) {
          const hS = Number(hs.sotF), aS = Number(as.sotF);
          const rawLam = (hs.sotA != null && as.sotA != null)
            ? ((hS + Number(as.sotA)) / 2 + (aS + Number(hs.sotA)) / 2)
            : (hS + aS);
          const lamMkt = 8.2;
          const lamMod = clamp(rawLam * 0.60 + 8.2 * 0.40, 5.0, 12.2);
          for (const ln of [7.5, 8.5]) {
            const pM = poissonOverP(lamMkt, ln);
            const pMd = clamp(poissonOverP(lamMod, ln), pM - 0.10, pM + 0.10);
            pushProp('sot', 'over', ln, `Mais de ${ln} remates à baliza`, pM, pMd, 'Mercado EU (Remates)', 'Modelo ESPN (Remates)', 64);
            pushProp('sot', 'under', ln, `Menos de ${ln} remates à baliza`, 1 - pM, 1 - pMd, 'Mercado EU (Remates)', 'Modelo ESPN (Remates)', 64);
          }
        }
      }
    }
  }
  return out;
}

// Ténis: só torneios com resultados verificáveis (ATP/WTA/United Cup). Exibições e ITF ficam de fora.
const tennisVerifiable = (c) => c.sport !== 'T' || (/atp|wta|united cup|grand slam|davis|billie/i.test(c.league) && !/exhibition|itf|utr/i.test(c.league));

const AGENT_LEAD_WINDOW_MS = 3 * 36e5;    // lança cada agente até 3h antes do seu 1.º jogo (apanha boletim médico fresco)
const AGENT_PICK_COOLDOWN_MS = 16 * 36e5; // evita duplo lançamento no mesmo dia/noite (ex.: NBA 22h15 → 00h15 UTC)
const AGENT_MIN_LEAD_MS = 20 * 60 * 1000; // alinha com selectAgentPicks (não aposta em jogos quase a começar)

function eventSportCode(ev) {
  const sk = String(ev?.sport_key || '');
  if (sk.startsWith('basketball_')) return 'B';
  if (sk.startsWith('tennis_')) return 'T';
  return 'F';
}

function fmtLeadTime(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

export function getAgentLaunchStatus(agent, sim, events = [], now = Date.now()) {
  const sports = agent?.strategy?.sports || ['B', 'F', 'T'];
  let lastCreated = 0;
  for (const p of sim?.picks || []) {
    if (!p.legacy && p.agentId === agent.id && Number(p.createdAt) > lastCreated) lastCreated = Number(p.createdAt);
  }
  for (const tk of sim?.tickets || []) {
    if (!tk.legacy && tk.agentId === agent.id && Number(tk.createdAt) > lastCreated) lastCreated = Number(tk.createdAt);
  }
  if (lastCreated > 0 && (now - lastCreated) < AGENT_PICK_COOLDOWN_MS) {
    return { due: false, reason: 'cooldown', lastCreated, nextGameMs: null, leadMs: null, firstMatch: null };
  }

  let firstEv = null;
  let nextGameMs = Infinity;
  for (const ev of events || []) {
    const sp = eventSportCode(ev);
    if (!sports.includes(sp)) continue;
    if (!tennisVerifiable({ sport: sp, league: ev?.sport_title || ev?.sport_key || '' })) continue;
    const startMs = Date.parse(ev?.commence_time || '');
    if (!Number.isFinite(startMs) || startMs < now + AGENT_MIN_LEAD_MS) continue;
    if (startMs < nextGameMs) {
      nextGameMs = startMs;
      firstEv = ev;
    }
  }
  if (!firstEv) {
    return { due: false, reason: 'no_upcoming_games', nextGameMs: null, leadMs: null, firstMatch: null };
  }
  const leadMs = nextGameMs - now;
  const firstMatch = `${firstEv.home_team} - ${firstEv.away_team}`;
  if (leadMs > AGENT_LEAD_WINDOW_MS) {
    return { due: false, reason: 'waiting_window', nextGameMs, leadMs, firstMatch };
  }
  return { due: true, reason: 'pre_game_window', nextGameMs, leadMs, firstMatch };
}

export function addDailySimulations(sim, agentsState, events, contextMatches = {}, shadow = [], now = Date.now(), opts = {}) {
  const jitOnly = opts?.jitOnly !== false;
  const onlyAgentIds = opts?.onlyAgentIds || null;
  const candidates = extractCandidateLegs(events, sim.model, contextMatches);
  const shadowOpenMap = {};
  for (const s of shadow || []) {
    if (s?.key && Number(s.odd) > 1.01 && !shadowOpenMap[s.key]) {
      shadowOpenMap[s.key] = Number(s.odd);
    }
  }
  let totalPicks = 0;
  let totalTickets = 0;
  const newPicks = [];
  const newTickets = [];
  const perAgentLog = [];

  // Regra global: 1 jogo = máx. 1 aposta no total (entre TODOS os agentes e combinadas)
  const claimedEvents = collectClaimedEventIds(sim);
  const RR_ORDER = ['futebol', 'basket', 'conservador', 'valor', 'combinadas'];
  const dueAgents = [];
  const session = new Map();

  for (const agent of agentsState.agents) {
    if (onlyAgentIds && !onlyAgentIds.has(agent.id)) continue;
    const st = getAgentLaunchStatus(agent, sim, events, now);
    if (st.reason === 'cooldown') {
      perAgentLog.push(`${agent.icon} ${agent.name}: já lançou neste ciclo (cooldown 16h)`);
      continue;
    }
    if (jitOnly && !st.due) {
      if (st.reason === 'waiting_window') {
        perAgentLog.push(`${agent.icon} ${agent.name}: aguarda boletim médico (1.º jogo ${st.firstMatch} em ${fmtLeadTime(st.leadMs)} — lança ≤3h antes)`);
      } else {
        perAgentLog.push(`${agent.icon} ${agent.name}: sem jogos elegíveis em breve`);
      }
      continue;
    }
    dueAgents.push(agent);
    session.set(agent.id, { picks: [], tickets: [], count: 0, stake: 0, mktCounts: {}, st });
  }

  dueAgents.sort((a, b) => {
    const ia = RR_ORDER.indexOf(a.id);
    const ib = RR_ORDER.indexOf(b.id);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });

  // Alocação justa em round-robin: nenhum agente monopoliza os melhores jogos
  for (let round = 0; round < 10; round++) {
    let addedInRound = 0;
    for (const agent of dueAgents) {
      const ses = session.get(agent.id);
      const { picks, tickets } = selectAgentPicks(
        agent,
        candidates,
        claimedEvents,
        now,
        contextMatches,
        shadowOpenMap,
        {
          ...(jitOnly ? { todayOnly: true } : {}),
          priorCount: ses.count,
          priorStake: ses.stake,
          priorMktCounts: ses.mktCounts,
          maxNew: 1,
        }
      );
      if (picks.length) {
        const p = picks[0];
        claimedEvents.add(String(p.eventId));
        ses.picks.push(p);
        ses.count++;
        ses.stake = +(ses.stake + (Number(p.stake) || 0)).toFixed(2);
        ses.mktCounts[p.market] = (ses.mktCounts[p.market] || 0) + 1;
        sim.picks.unshift(p);
        newPicks.push(p);
        totalPicks++;
        addedInRound++;
      } else if (tickets.length) {
        const tk = tickets[0];
        for (const l of tk.legs || []) if (l?.eventId) claimedEvents.add(String(l.eventId));
        ses.tickets.push(tk);
        ses.count++;
        ses.stake = +(ses.stake + (Number(tk.stake) || 0)).toFixed(2);
        sim.tickets.unshift(tk);
        newTickets.push(tk);
        totalTickets++;
        addedInRound++;
      }
    }
    if (!addedInRound) break;
  }

  for (const agent of dueAgents) {
    const ses = session.get(agent.id);
    const leadInfo = ses.st.leadMs != null ? ` (pré-jogo · 1.º jogo em ${fmtLeadTime(ses.st.leadMs)})` : '';
    perAgentLog.push(`${agent.icon} ${agent.name}: +${ses.picks.length} simples, +${ses.tickets.length} combinadas${leadInfo}`);
  }

  sim.picks = sim.picks.slice(0, 500);
  sim.tickets = sim.tickets.slice(0, 150);
  return { addedPicks: totalPicks, addedTickets: totalTickets, newPicks, newTickets, perAgentLog };
}

// ---------- Rastreador de CLV (Closing Line Value) por Agente ----------
export function updateAgentClosingLines(sim, events = [], shadow = [], now = Date.now()) {
  const closeMap = new Map();
  const keyNoLine = (x) => `${x.eventId}:${x.market}:${x.side}:${x.line ?? ''}`;
  for (const s of shadow || []) {
    const o = Number(s?.close ?? s?.odd);
    if (!(o > 1.01)) continue;
    if (s.key) closeMap.set(s.key, o);
    closeMap.set(keyNoLine(s), o);
  }
  if (Array.isArray(events) && events.length) {
    for (const c of extractCandidateLegs(events, sim?.model || { buckets: {} })) {
      if (!(Number(c.odd) > 1.01)) continue;
      if (Date.parse(c.commenceTime || '') > now - 15 * 60 * 1000) {
        if (c.key) closeMap.set(c.key, Number(c.odd));
        closeMap.set(keyNoLine(c), Number(c.odd));
      }
    }
  }
  const apply = (item) => {
    if (!item || item.legacy || !(Number(item.odd) > 1.01)) return;
    const isPending = item.status === 'PENDING';
    if (!isPending && item.closeOdd != null && item.clv != null) return;
    const co = (item.key && closeMap.get(item.key)) || closeMap.get(keyNoLine(item));
    if (!(co > 1.01)) return;
    item.closeOdd = +Number(co).toFixed(2);
    item.clv = +(Number(item.odd) / Number(co) - 1).toFixed(4);
  };
  for (const p of sim?.picks || []) apply(p);
  for (const tk of sim?.tickets || []) {
    if (tk.legacy) continue;
    for (const l of tk.legs || []) apply(l);
  }
}

// ---------- Ténis complementar (Unibet/Kambi) ----------
async function fetchKambiTennisFallback() {
  try {
    const res = await fetch(KAMBI_TENNIS_URL, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const minStart = Date.now() + 20 * 60 * 1000;
    const tier = (names) => {
      const j = names.join(' ').toLowerCase();
      if (/atp|wta|grand slam|united cup|davis cup|billie jean/.test(j)) return 0;
      if (/exhibition|six kings|challenger/.test(j)) return 1;
      if (/itf/.test(j)) return 2;
      return 3;
    };
    const parsed = [];
    for (const item of data?.events || []) {
      const ev = item?.event;
      if (!ev?.homeName || !ev?.awayName || !ev?.start) continue;
      const startMs = Date.parse(ev.start);
      if (!Number.isFinite(startMs) || startMs < minStart) continue;
      const names = (ev.path || []).map((p) => p?.name).filter(Boolean);
      if (names.some((n) => /tournament bets/i.test(n))) continue;
      const offer = (item.betOffers || []).find(
        (b) => b?.outcomes?.length === 2 && (b.betOfferType?.name === 'Match' || /match/i.test(b.criterion?.label || ''))
      );
      if (!offer) continue;
      const oh = offer.outcomes.find((o) => o.type === 'OT_ONE') || offer.outcomes[0];
      const oa = offer.outcomes.find((o) => o.type === 'OT_TWO') || offer.outcomes[1];
      const ph = Number(oh?.odds) / 1000;
      const pa = Number(oa?.odds) / 1000;
      if (!(ph > 1.01) || !(pa > 1.01)) continue;
      parsed.push({
        tier: tier(names),
        startMs,
        event: {
          id: `kambi_${ev.id}`,
          sport_key: 'tennis_live',
          sport_title: names.slice(1).join(' · ') || ev.group || 'Ténis',
          commence_time: ev.start,
          home_team: String(ev.homeName),
          away_team: String(ev.awayName),
          bookmakers: [
            {
              key: 'unibet_fr',
              title: 'Unibet',
              markets: [{ key: 'h2h', outcomes: [{ name: String(ev.homeName), price: +ph.toFixed(2) }, { name: String(ev.awayName), price: +pa.toFixed(2) }] }],
            },
          ],
        },
      });
    }
    parsed.sort((a, b) => a.tier - b.tier || a.startMs - b.startMs);
    return parsed.slice(0, 24).map((x) => x.event);
  } catch (err) {
    console.warn(`[AVISO] Ténis complementar indisponível: ${redact(err.message || err)}`);
    return [];
  }
}

async function fetchOdds(existingEvents = []) {
  const sports = await apiGet('');
  if (!Array.isArray(sports)) throw new Error('Resposta inválida ao listar desportos.');
  const active = sports.filter((s) => s?.active && !s.has_outrights).map((s) => s.key);
  const bball = BASKETBALL_LEAGUES.filter((k) => active.includes(k));
  const soccer = PRIMARY_SOCCER_LEAGUES.filter((k) => active.includes(k));
  const tennis = active.filter((k) => k.startsWith('tennis_')).slice(0, 2);

  // Poupança automática para ficar abaixo dos 500 créditos/mês (0€):
  // em dias UTC ímpares, reaproveita jogos de futebol ainda válidos e só refresca basket/ténis,
  // salvo se FORCE_ALL (--force-all / workflow manual full) ou houver poucos jogos de futebol.
  const now = Date.now();
  const keptSoccer = existingEvents.filter((e) => e?.sport_key?.startsWith('soccer_') && Date.parse(e.commence_time) > now - 36e5);
  const skipSoccerFetch = !FORCE_ALL && new Date(now).getUTCDate() % 2 === 1 && keptSoccer.length >= 25;

  const events = [];
  const pulledKeys = new Set();
  let attempted = 0;
  let failed = 0;
  let soccerCount = 0;
  let tennisCount = 0;
  const pull = async (k, days) => {
    if (pulledKeys.has(k)) return;
    pulledKeys.add(k);
    attempted++;
    try {
      // NBA: h2h,spreads,totals (3 créditos). Futebol e EuroLeague: h2h,totals (2 créditos — DC/DNB/BTTS calculados no site).
      const markets = k === 'basketball_nba' ? 'h2h,spreads,totals' : 'h2h,totals';
      const data = await apiGet(`/${encodeURIComponent(k)}/odds`, {
        regions: 'eu',
        markets,
        oddsFormat: 'decimal',
        commenceTimeTo: isoWindow(days),
      });
      if (!Array.isArray(data)) throw new Error('Formato inesperado');
      events.push(...data);
      if (k.startsWith('soccer_')) soccerCount += data.length;
      if (k.startsWith('tennis_')) tennisCount += data.length;
      console.log(`[OK] ${k} (${days}d, ${markets}): ${data.length} jogos`);
    } catch (err) {
      failed++;
      console.warn(`[FALHA] ${k}: ${redact(err.message || err)}`);
    }
  };
  for (const k of bball) await pull(k, 7);
  if (skipSoccerFetch) {
    events.push(...keptSoccer);
    soccerCount = keptSoccer.length;
    console.log(`[POUPANÇA] Mantidos ${keptSoccer.length} jogos de futebol válidos (0 créditos API; próxima atualização completa amanhã ou via --force-all).`);
  } else {
    for (const k of soccer) await pull(k, 10);
    // Champions League & Europa League: verifica primeiro /events (0 créditos!) para só gastar se houver jogos europeus em 4 dias
    for (const k of UEFA_EUROPEAN_LEAGUES.filter((x) => active.includes(x))) {
      try {
        const upEv = await apiGet(`/${encodeURIComponent(k)}/events`, { commenceTimeTo: isoWindow(4) });
        if (Array.isArray(upEv) && upEv.length > 0) {
          console.log(`[UEFA] ${k}: ${upEv.length} jogos nos próximos 4d — a recolher odds.`);
          await pull(k, 7);
        } else {
          console.log(`[UEFA] ${k}: sem jogos nos próximos 4d (0 créditos gastos).`);
        }
      } catch (err) {
        console.warn(`[UEFA] falha ao verificar ${k}: ${redact(err.message || err)}`);
      }
    }
    if (soccerCount < 10)
      for (const k of FALLBACK_SOCCER_LEAGUES.filter((x) => active.includes(x) && !pulledKeys.has(x))) {
        if (soccerCount >= 15) break;
        await pull(k, 10);
      }
  }
  for (const k of tennis) await pull(k, 14);
  if (attempted > 0 && failed === attempted) throw new Error('Todas as competições falharam. odds.json anterior preservado.');
  if (tennisCount === 0) {
    const extra = await fetchKambiTennisFallback();
    events.push(...extra);
    console.log(`[OK] Ténis complementar (Unibet EU): ${extra.length} jogos`);
  }
  return events;
}

// ---------- Contexto real via ESPN + EuroLeague oficial (0 créditos na The Odds API) ----------
function fmtShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function euroNorm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/milano/g, 'milan')
    .replace(/munich/g, 'munchen')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(kk|bc|fc|cb|as|sk|bk|saski|pallacanestro|basketball|basket|club|de|the|meridianbet|mozzart|bet|fuzul|aktor|playtika|rapyd|ea7|emporio|armani|vitoria|gasteiz|belgrade|istanbul|athens|piraeus|kaunas|tel|aviv|munich|munchen|bologna|madrid|barcelona|lyon|villeurbanne)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function euroNamesMatch(a, b) {
  if (namesMatch(a, b)) return true;
  const na = euroNorm(a);
  const nb = euroNorm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const A = na.split(' ').filter((w) => w.length >= 3);
  const B = nb.split(' ').filter((w) => w.length >= 3);
  return A.some((w) => B.includes(w));
}

// ---------- Helpers de nomes e impacto médico ----------
function sgNorm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/m'gladbach|monchengladbach/g, 'gladbach')
    .replace(/psg|paris saint[- ]germain/g, 'paris')
    .replace(/st\.?\s*gilloise|union sg|royale union/g, 'gilloise')
    .replace(/wolfsburg|vfl/g, (m) => (m === 'vfl' ? '' : m))
    .replace(/wolverhampton/g, 'wolves')
    .replace(/manchester utd|man utd/g, 'manchester united')
    .replace(/manchester city|man city/g, 'manchester city')
    .replace(/nottm forest|nottingham/g, 'nottingham forest')
    .replace(/brighton/g, 'brighton')
    .replace(/tottenham hotspur/g, 'tottenham')
    .replace(/west bromwich/g, 'west brom')
    .replace(/sheffield utd/g, 'sheffield united')
    .replace(/queens park rangers/g, 'qpr')
    .replace(/ath\.?\s*bilbao|athletic club/g, 'athletic bilbao')
    .replace(/atl\.?\s*madrid|atletico de madrid/g, 'atletico madrid')
    .replace(/r\.?\s*sociedad/g, 'real sociedad')
    .replace(/man\s*utd|man\s*united/g, 'manchester united')
    .replace(/man\s*city/g, 'manchester city')
    .replace(/nott(?:'?m|ingham)?\s*forest/g, 'nottingham forest')
    .replace(/\bspurs\b/g, 'tottenham')
    .replace(/r\.?\s*betis/g, 'real betis')
    .replace(/inter milan|internazionale/g, 'inter')
    .replace(/ac milan/g, 'milan')
    .replace(/bayer 04|bayer leverkusen/g, 'leverkusen')
    .replace(/eintracht frankfurt/g, 'frankfurt')
    .replace(/rb leipzig/g, 'leipzig')
    .replace(/borussia dortmund/g, 'dortmund')
    .replace(/sporting cp|sporting lisbon/g, 'sporting')
    .replace(/fc porto/g, 'porto')
    .replace(/sl benfica/g, 'benfica')
    .replace(/sc braga|sporting braga/g, 'braga')
    .replace(/vitoria guimaraes|vitoria sc/g, 'vitoria')
    .replace(/standard liege/g, 'standard')
    .replace(/club brugge|fc brujas/g, 'club brugge')
    .replace(/feyenoord rotterdam/g, 'feyenoord')
    .replace(/psv eindhoven/g, 'psv')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(fc|sc|cf|ac|cd|ud|afc|sv|tsg|fsv|vfb|rkc|vvv|as|ogc|rc|kv|krc|kaa|rsc|sk|club|de|the|ca|real|b|kv)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_TEAM_WORDS = new Set([
  'united', 'city', 'town', 'rovers', 'wanderers', 'albion', 'athletic', 'atletico',
  'sporting', 'olympique', 'saint', 'royal', 'union', 'racing', 'manchester',
  'milan', 'madrid', 'sheffield', 'bristol', 'stade', 'borussia', 'eintracht',
  'county', 'forest', 'villa', 'hotspur', 'olympic', 'inter', 'real', 'red',
  'west', 'east', 'north', 'south', 'new', 'old', 'portivo', 'deportivo',
]);
const CONFLICT_SUFFIXES = ['united', 'city', 'rovers', 'wanderers', 'county', 'town', 'albion', 'wednesday'];

export function sgTeamMatch(a, b) {
  const na = sgNorm(a);
  const nb = sgNorm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const A = na.split(' ').filter(Boolean);
  const B = nb.split(' ').filter(Boolean);
  // Evitar colisões entre equipas da mesma cidade com sufixos distintos (ex.: Man United vs Man City, Hull City vs Man City)
  for (const sfx of CONFLICT_SUFFIXES) {
    const ha = A.includes(sfx);
    const hb = B.includes(sfx);
    if (ha && !hb && B.some((w) => CONFLICT_SUFFIXES.includes(w))) return false;
    if (hb && !ha && A.some((w) => CONFLICT_SUFFIXES.includes(w))) return false;
  }
  const [sh, lg] = A.length <= B.length ? [A, B] : [B, A];
  if (sh.length >= 2 && sh.every((w) => lg.includes(w))) return true;
  if (sh.length === 1) {
    const w = sh[0];
    if (w.length >= 4 && !GENERIC_TEAM_WORDS.has(w) && lg.includes(w)) {
      // Garantir que não é um falso positivo curto dentro de outro clube muito diferente se o nome longo tiver sufixo de cidade conflituoso
      return true;
    }
    return false;
  }
  // Para nomes compostos diferentes, exigir pelo menos 1 palavra distintiva (não genérica, >=5 letras) em comum
  // e nenhuma colisão de cidade/identidade
  const distA = A.filter((w) => w.length >= 5 && !GENERIC_TEAM_WORDS.has(w));
  const distB = B.filter((w) => w.length >= 5 && !GENERIC_TEAM_WORDS.has(w));
  if (distA.length && distB.length) {
    const shared = distA.filter((w) => distB.includes(w));
    if (shared.length > 0 && shared.length === Math.min(distA.length, distB.length)) return true;
  }
  return false;
}

export function sortLastFiveNewest(events) {
  return [...(Array.isArray(events) ? events : [])].sort(
    (a, b) => (Date.parse(b?.gameDate || 0) || 0) - (Date.parse(a?.gameDate || 0) || 0)
  );
}

export function normalizeMatchScore(ev) {
  const gr = String(ev?.gameResult || '').toUpperCase();
  const sc = String(ev?.score || '').trim();
  const m = sc.match(/(\d+)\s*-\s*(\d+)/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const hi = Math.max(a, b), lo = Math.min(a, b);
      const myG = gr === 'W' ? hi : gr === 'L' ? lo : a;
      const opG = gr === 'W' ? lo : gr === 'L' ? hi : b;
      return { myG, opG, score: `${myG}-${opG}`, gr: gr || (myG > opG ? 'W' : myG < opG ? 'L' : 'D') };
    }
  }
  return { myG: null, opG: null, score: sc, gr: gr || 'D' };
}

export function computeSoccerPlayerShare({ gp = 0, goals = 0, assists = 0, minutes = 0, pos = '', teamGoals = null, teamGp = null, starts = 0, startsTotal = 0 }) {
  const g = Math.max(0, Number(gp) || 0);
  const mins = Math.max(0, Number(minutes) || 0);
  const ga = Math.max(0, (Number(goals) || 0) + (Number(assists) || 0));
  const tGp = Math.max(1, Number(teamGp) || Math.max(12, g || 12));
  const tGoals = Math.max(1, Number(teamGoals) || tGp * 1.45);
  const gaSharePct = Math.min(60, Math.round((ga / tGoals) * 100));
  const minSharePct = mins > 0
    ? Math.min(100, Math.round((mins / (tGp * 90)) * 100))
    : Math.min(100, Math.round((g / tGp) * 100));
  const startSharePct = startsTotal > 0 ? Math.round((starts / startsTotal) * 100) : null;
  const stPart = startSharePct ?? minSharePct;
  const p = String(pos || '').toUpperCase();
  let teamSharePct = 1;
  if (p.startsWith('G')) {
    teamSharePct = Math.round(clamp(minSharePct * 0.20 + stPart * 0.05, 1, 24));
  } else if (p.startsWith('D')) {
    teamSharePct = Math.round(clamp(minSharePct * 0.14 + gaSharePct * 0.35 + stPart * 0.04, 1, 26));
  } else {
    teamSharePct = Math.round(clamp(gaSharePct * 0.72 + minSharePct * 0.10 + stPart * 0.04, 1, 35));
  }
  return { teamSharePct, gaSharePct, minSharePct, startSharePct };
}

export function classifySoccerInjury({ gp = 0, goals = 0, assists = 0, minutes = 0, pos = '', status = 'Out', chance = null, isLeader = false, isStarter = false, teamGoals = null, teamGp = null, starts = 0, startsTotal = 0 }) {
  const ga = (Number(goals) || 0) + (Number(assists) || 0);
  const g = Number(gp) || 0;
  const mins = Number(minutes) || 0;
  const share = computeSoccerPlayerShare({ gp: g, goals, assists, minutes: mins, pos, teamGoals, teamGp, starts, startsTotal });
  const isRegularStarter = isStarter || (startsTotal >= 2 && starts >= Math.ceil(startsTotal * 0.5));
  let sev = 1.0;
  if (/questionable|doubt|day-to-day/i.test(status)) {
    if (chance != null && Number.isFinite(Number(chance))) {
      const c = Number(chance);
      sev = c <= 25 ? 0.8 : c <= 50 ? 0.55 : 0.25;
    } else {
      sev = 0.45;
    }
  }
  let role = 'Suplente / Baixo impacto';
  let impact = 'baixo';
  let base = clamp(0.15 + share.teamSharePct * 0.03, 0.2, 0.55);
  if (
    isLeader ||
    share.teamSharePct >= 16 ||
    share.gaSharePct >= 18 ||
    ga >= 4 ||
    (g >= 4 && ga / g >= 0.35) ||
    (mins >= 450 && ga >= 2) ||
    (mins >= 900 && (ga >= 1 || pos === 'G')) ||
    (g >= 10 && (ga >= 2 || pos === 'G'))
  ) {
    role = 'Estrela / Titular-chave';
    impact = 'alto';
    base = clamp(1.8 + share.teamSharePct * 0.08, 2.0, 3.8);
  } else if (isRegularStarter || share.teamSharePct >= 9 || g >= 6 || ga >= 1 || mins >= 350) {
    role = 'Titular / Rotação';
    impact = 'medio';
    base = clamp(0.8 + share.teamSharePct * 0.06, 1.0, 2.0);
  }
  return {
    role,
    impact,
    impactPts: +(base * sev).toFixed(2),
    teamSharePct: share.teamSharePct,
    gaSharePct: share.gaSharePct,
    minSharePct: share.minSharePct,
    startsRecent: startsTotal > 0 ? `${starts}/${startsTotal}` : null,
  };
}

export function computeNbaPlayerShare({ ppg = 0, mpg = 0, ast = 0, reb = 0, teamPpg = 114, teamAst = 26, teamReb = 44, starts = 0, startsTotal = 0 }) {
  const tPts = Math.max(70, Number(teamPpg) || 114);
  const tAst = Math.max(15, Number(teamAst) || 26);
  const tReb = Math.max(30, Number(teamReb) || 44);
  const ptsSharePct = Math.min(45, Math.round(((Number(ppg) || 0) / tPts) * 100));
  const minSharePct = Math.min(22, Math.round(((Number(mpg) || 0) / 240) * 100));
  const posMinPct = Math.min(100, Math.round(((Number(mpg) || 0) / 48) * 100));
  const astSharePct = (Number(ast) || 0) > 0 ? Math.min(50, Math.round((Number(ast) / tAst) * 100)) : 0;
  const rebSharePct = (Number(reb) || 0) > 0 ? Math.min(40, Math.round((Number(reb) / tReb) * 100)) : 0;
  const startSharePct = startsTotal > 0 ? Math.round((starts / startsTotal) * 100) : null;
  const teamSharePct = Math.round(clamp(ptsSharePct * 0.58 + astSharePct * 0.18 + rebSharePct * 0.14 + posMinPct * 0.10, 1, 38));
  return { teamSharePct, ptsSharePct, minSharePct, astSharePct, rebSharePct, startSharePct };
}

export function classifyNbaInjury({ pStat = null, status = 'Out', isLeader = false, teamStats = null, starts = 0, startsTotal = 0 }) {
  const sev = /out|suspended/i.test(status) ? 1.0 : /doubtful/i.test(status) ? 0.7 : /questionable/i.test(status) ? 0.35 : 0.25;
  const share = pStat
    ? computeNbaPlayerShare({
        ppg: pStat.ppg || 0,
        mpg: pStat.mpg || 0,
        ast: pStat.ast || 0,
        reb: pStat.reb || 0,
        teamPpg: teamStats?.ppg || 114,
        teamAst: teamStats?.ast || 26,
        teamReb: teamStats?.reb || 44,
        starts,
        startsTotal,
      })
    : { teamSharePct: isLeader ? 22 : 2, ptsSharePct: isLeader ? 20 : 0, minSharePct: 0, astSharePct: 0, rebSharePct: 0, startSharePct: startsTotal > 0 ? Math.round((starts / startsTotal) * 100) : null };
  const isRegularStarter = startsTotal >= 2 && starts >= Math.ceil(startsTotal * 0.5);
  let role = 'Suplente / Baixo impacto';
  let impact = 'baixo';
  let base = clamp(0.15 + share.teamSharePct * 0.03, 0.2, 0.55);
  if (share.teamSharePct >= 17 || (pStat?.ppg || 0) >= 17 || (pStat?.mpg || 0) >= 29 || isLeader) {
    role = 'Estrela / Titular-chave';
    impact = 'alto';
    base = clamp(1.9 + share.teamSharePct * 0.085, 2.2, 4.2);
  } else if (isRegularStarter || share.teamSharePct >= 10 || (pStat?.ppg || 0) >= 9 || (pStat?.mpg || 0) >= 18) {
    role = 'Titular / Rotação';
    impact = 'medio';
    base = clamp(0.85 + share.teamSharePct * 0.06, 1.0, 2.0);
  }
  const startsTxt = startsTotal > 0 ? ` · ${starts}/${startsTotal} tit.` : '';
  const statSummary = pStat
    ? `${pStat.ppg.toFixed(1)} pts (${share.ptsSharePct}%) · ${pStat.mpg.toFixed(0)} min${startsTxt}`
    : (isLeader ? `Líder da equipa${startsTxt}` : `Suplente / sem minutos${startsTxt}`);
  return {
    role,
    impact,
    impactPts: +(base * sev).toFixed(2),
    teamSharePct: share.teamSharePct,
    ptsSharePct: share.ptsSharePct,
    minSharePct: share.minSharePct,
    startsRecent: startsTotal > 0 ? `${starts}/${startsTotal}` : null,
    statSummary,
  };
}

export function summarizeInjuryImpact(injuries) {
  const list = Array.isArray(injuries) ? injuries : [];
  if (!list.length) return { score: 0, missingSharePct: 0, level: 'nenhum', critical: 0, rotation: 0, bench: 0, summary: 'Sem baixas relevantes reportadas' };
  const score = +list.reduce((s, j) => s + (Number(j.impactPts) || 0), 0).toFixed(2);
  const missingSharePct = +Math.min(65, list.reduce((s, j) => {
    const sev = /out|suspended/i.test(j.status || '') ? 1.0 : /doubtful/i.test(j.status || '') ? 0.7 : 0.35;
    return s + (Number(j.teamSharePct) || 0) * sev;
  }, 0)).toFixed(1);
  const critical = list.filter((j) => j.impact === 'alto' && !/questionable|day-to-day/i.test(j.status || ''));
  const starDoubt = list.filter((j) => j.impact === 'alto' && /questionable|day-to-day/i.test(j.status || ''));
  const rotation = list.filter((j) => j.impact === 'medio');
  const bench = list.filter((j) => j.impact === 'baixo');
  const level = (score >= 2.4 || critical.length >= 1) ? 'alto' : score >= 1.1 ? 'medio' : score > 0 ? 'baixo' : 'nenhum';
  const shareNote = missingSharePct >= 5 ? ` · ~${Math.round(missingSharePct)}% da equipa afetada` : '';
  let summary = '';
  if (critical.length) {
    const names = critical.slice(0, 2).map((j) => `${j.name}${j.statSummary ? ` (${j.statSummary})` : ''}`).join(', ');
    summary = `${critical.length} baixa(s) crítica(s): ${names} — impacto ${level}${shareNote}`;
  } else if (starDoubt.length) {
    const names = starDoubt.slice(0, 2).map((j) => `${j.name}${j.statSummary ? ` (${j.statSummary})` : ''}`).join(', ');
    summary = `${starDoubt.length} estrela(s) em dúvida: ${names} — impacto ${level}${shareNote}`;
  } else if (rotation.length) {
    summary = `${rotation.length} titular(es)/rotação fora (${rotation.slice(0, 2).map((j) => j.name).join(', ')}) — impacto ${level}${shareNote}`;
  } else {
    summary = `${bench.length} baixa(s) de suplentes — impacto reduzido na equipa${shareNote}`;
  }
  return { score, missingSharePct, level, critical: critical.length, rotation: rotation.length, bench: bench.length, summary };
}

async function fetchSportsGamblerInjuries(sportKeys) {
  const out = {};
  const uniqueKeys = [...new Set(sportKeys)].filter((k) => SPORTSGAMBLER_MAP[k]);
  await Promise.all(
    uniqueKeys.map(async (sk) => {
      const url = SPORTSGAMBLER_MAP[sk];
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const html = await res.text();
        const blocks = html.split(/<h3[^>]*class="injuries-title[^"]*"[^>]*>/i).slice(1);
        const teams = [];
        for (const b of blocks) {
          const endH3 = b.indexOf('</h3>');
          if (endH3 < 0) continue;
          const teamName = b.slice(0, endH3).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#039;/g, "'").trim();
          const injuries = [];
          const rowRe = /<div class="inj-container">([\s\S]*?)<\/div><!--inj-container-->/gi;
          for (const m of b.matchAll(rowRe)) {
            const s = m[1];
            const pick = (cls) => (s.match(new RegExp(`class="${cls}[^"]*"[^>]*>([^<]*)`, 'i'))?.[1] || '').replace(/&amp;/g, '&').trim();
            const tp = s.match(/class="inj-type\s+([^"]+)"/i)?.[1] || '';
            const status = tp.includes('redcard') ? 'Suspended' : tp.includes('questionmark') ? 'Questionable' : 'Out';
            const name = pick('inj-player');
            if (!name) continue;
            const pos = pick('inj-position');
            const gp = parseInt(pick('inj-game'), 10) || 0;
            const goals = parseInt(pick('inj-goals'), 10) || 0;
            const assists = parseInt(pick('inj-assist'), 10) || 0;
            const detail = pick('inj-info').slice(0, 50);
            const returnDate = pick('inj-return').slice(0, 16);
            const cls = classifySoccerInjury({ gp, goals, assists, pos, status });
            injuries.push({
              name,
              pos,
              status,
              detail,
              returnDate: returnDate && returnDate !== '-' ? returnDate : null,
              gp,
              goals,
              assists,
              statSummary: `${gp}j · ${goals}G · ${assists}A`,
              ...cls,
            });
          }
          if (teamName) teams.push({ teamName, injuries: injuries.slice(0, 10) });
        }
        out[sk] = teams;
        console.log(`[MÉDICO] SportsGambler ${sk}: ${teams.length} equipas carregadas.`);
      } catch (err) {
        console.warn(`[AVISO] SportsGambler ${sk} indisponível: ${redact(err.message || err)}`);
      }
    })
  );
  return out;
}

async function fetchFplEplInjuries() {
  try {
    const res = await fetch('https://fantasy.premierleague.com/api/bootstrap-static/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) {
      console.warn(`[AVISO] FPL API devolveu HTTP ${res.status}.`);
      return [];
    }
    const d = await res.json();
    const posMap = { 1: 'G', 2: 'D', 3: 'M', 4: 'F' };
    const teamById = Object.fromEntries((d?.teams || []).map((t) => [t.id, t.name]));
    const byTeam = {};
    for (const p of d?.elements || []) {
      if (!['i', 'd', 's'].includes(p.status)) continue;
      const tn = teamById[p.team];
      if (!tn) continue;
      const status = p.status === 's' ? 'Suspended' : p.status === 'd' ? 'Questionable' : 'Out';
      const pos = posMap[p.element_type] || '';
      const mins = Number(p.minutes) || 0;
      const goals = Number(p.goals_scored) || 0;
      const assists = Number(p.assists) || 0;
      const chance = p.chance_of_playing_next_round;
      const name = `${p.first_name || ''} ${p.second_name || ''}`.trim() || p.web_name || 'Jogador';
      const detailRaw = String(p.news || '').trim();
      const retMatch = detailRaw.match(/Expected back\s+([A-Za-z0-9 ]+)/i);
      const cls = classifySoccerInjury({ gp: Math.round(mins / 75), goals, assists, minutes: mins, pos, status, chance });
      (byTeam[tn] ||= []).push({
        name,
        pos,
        status,
        chance: chance != null ? Number(chance) : null,
        detail: detailRaw.slice(0, 60),
        returnDate: retMatch ? retMatch[1].trim() : null,
        minutes: mins,
        goals,
        assists,
        statSummary: `${mins} min · ${goals}G · ${assists}A`,
        ...cls,
        source: 'FPL',
      });
    }
    const teams = Object.entries(byTeam).map(([teamName, injuries]) => ({
      teamName,
      injuries: injuries.sort((a, b) => (b.impactPts || 0) - (a.impactPts || 0)).slice(0, 10),
    }));
    console.log(`[MÉDICO] FPL Oficial EPL: ${teams.length} equipas carregadas.`);
    return teams;
  } catch (err) {
    console.warn(`[AVISO] FPL API indisponível: ${redact(err.message || err)}`);
    return [];
  }
}

async function fetchNbaPlayerStatsMap() {
  const map = new Map();
  try {
    const res = await fetch('https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?limit=400', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return map;
    const d = await res.json();
    const catMeta = Object.fromEntries((d?.categories || []).map((c) => [c.name, c.names || []]));
    for (const a of d?.athletes || []) {
      const nm = normName(a?.athlete?.displayName || a?.athlete?.fullName || '');
      if (!nm) continue;
      const getVal = (cat, field) => {
        const idx = (catMeta[cat] || []).indexOf(field);
        const co = (a?.categories || []).find((x) => x.name === cat);
        const v = idx >= 0 && co?.values ? Number(co.values[idx]) : NaN;
        return Number.isFinite(v) ? v : 0;
      };
      map.set(nm, {
        gp: getVal('general', 'gamesPlayed'),
        mpg: getVal('general', 'avgMinutes'),
        ppg: getVal('offensive', 'avgPoints'),
        ast: getVal('offensive', 'avgAssists'),
        reb: getVal('defensive', 'avgRebounds') || getVal('general', 'avgRebounds'),
        fgPct: getVal('offensive', 'fieldGoalPct'),
        fg3Pct: getVal('offensive', 'threePointFieldGoalPct') || getVal('offensive', 'threePointPct'),
        stl: getVal('defensive', 'avgSteals'),
        blk: getVal('defensive', 'avgBlocks'),
      });
    }
  } catch (err) {
    console.warn(`[AVISO] NBA player stats indisponíveis: ${redact(err.message || err)}`);
  }
  return map;
}

async function fetchNbaTeamStats(teamId) {
  if (!teamId) return null;
  try {
    const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/${teamId}/statistics`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const d = await res.json();
    const flat = {};
    for (const c of d?.results?.stats?.categories || []) {
      for (const s of c?.stats || []) {
        const v = Number(s?.value);
        if (s?.name && Number.isFinite(v)) flat[s.name] = v;
      }
    }
    if (!flat.avgPoints) return null;
    return {
      ppg: +flat.avgPoints.toFixed(1),
      fgPct: flat.fieldGoalPct ? +flat.fieldGoalPct.toFixed(1) : null,
      fg3Pct: (flat.threePointPct || flat.threePointFieldGoalPct) ? +(flat.threePointPct || flat.threePointFieldGoalPct).toFixed(1) : null,
      ftPct: flat.freeThrowPct ? +flat.freeThrowPct.toFixed(1) : null,
      reb: flat.avgRebounds ? +flat.avgRebounds.toFixed(1) : null,
      ast: flat.avgAssists ? +flat.avgAssists.toFixed(1) : null,
      tov: flat.avgTurnovers ? +flat.avgTurnovers.toFixed(1) : null,
      stl: flat.avgSteals ? +flat.avgSteals.toFixed(1) : null,
      blk: flat.avgBlocks ? +flat.avgBlocks.toFixed(1) : null,
    };
  } catch {
    return null;
  }
}

async function fetchEuroleagueContext(events) {
  const euEvents = events.filter((e) => e.sport_key === 'basketball_euroleague');
  if (!euEvents.length) return {};
  try {
    const res = await fetch(EUROLEAGUE_GAMES_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return {};
    const data = await res.json();
    const allGames = data?.data || [];
    const played = allGames
      .filter((g) => g?.home?.name && g?.away?.name && (g.played || g.status === 'result' || (Number(g.home?.score) > 0 && Number(g.away?.score) > 0)))
      .sort((a, b) => Date.parse(a.date || 0) - Date.parse(b.date || 0));
    if (!played.length) return {};

    const teamLogoMap = new Map();
    for (const g of allGames) {
      if (g?.home?.name && g?.home?.imageUrls?.crest) teamLogoMap.set(euroNorm(g.home.name), g.home.imageUrls.crest);
      if (g?.away?.name && g?.away?.imageUrls?.crest) teamLogoMap.set(euroNorm(g.away.name), g.away.imageUrls.crest);
    }
    const findEuLogo = (nm) => {
      const k = euroNorm(nm);
      if (teamLogoMap.has(k)) return teamLogoMap.get(k);
      for (const [ek, url] of teamLogoMap.entries()) {
        if (ek && k && (ek.includes(k) || k.includes(ek))) return url;
      }
      return null;
    };

    const teamGamesMap = new Map();
    const recentCodesNeeded = new Set();
    for (const ev of euEvents) {
      for (const nm of [ev.home_team, ev.away_team]) {
        if (teamGamesMap.has(nm)) continue;
        const my = played.filter((g) => euroNamesMatch(g.home.name, nm) || euroNamesMatch(g.away.name, nm));
        teamGamesMap.set(nm, my);
        for (const g of my.slice(-5)) if (g.code != null) recentCodesNeeded.add(String(g.code));
      }
    }

    const boxCache = new Map();
    const codes = [...recentCodesNeeded];
    for (let i = 0; i < codes.length; i += 6) {
      await Promise.all(
        codes.slice(i, i + 6).map(async (code) => {
          try {
            const br = await fetch(
              `https://feeds.incrowdsports.com/provider/euroleague-feeds/v2/competitions/E/seasons/E2026/games/${code}/stats`,
              { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7000) }
            );
            if (br.ok) boxCache.set(code, await br.json());
          } catch {}
        })
      );
    }

    const buildTeamStats = (teamName, targetKickoffMs = Date.now()) => {
      const myRaw = teamGamesMap.get(teamName) || [];
      if (!myRaw.length) return null;
      let wins = 0, losses = 0, hw = 0, hl = 0, aw = 0, al = 0;
      const myGames = [];
      for (const g of myRaw) {
        const isH = euroNamesMatch(g.home.name, teamName);
        const mySc = Number(isH ? g.home.score : g.away.score);
        const opSc = Number(isH ? g.away.score : g.home.score);
        if (!Number.isFinite(mySc) || !Number.isFinite(opSc)) continue;
        const resL = mySc > opSc ? 'W' : mySc < opSc ? 'L' : 'D';
        if (resL === 'W') { wins++; if (isH) hw++; else aw++; }
        else if (resL === 'L') { losses++; if (isH) hl++; else al++; }
        myGames.push({
          res: resL,
          score: `${mySc}-${opSc}`,
          opp: String(isH ? g.away.name : g.home.name).slice(0, 24),
          ha: isH ? 'vs' : '@',
          date: fmtShortDate(g.date),
          rawDate: g.date,
          mySc,
          opSc,
          code: g.code != null ? String(g.code) : null,
          isH,
        });
      }
      if (!myGames.length) return null;
      const tail = myGames.slice(-5);
      const sumF = tail.reduce((s, x) => s + x.mySc, 0);
      const sumA = tail.reduce((s, x) => s + x.opSc, 0);

      // Deep boxscore averages + 5 inicial habitual dos últimos 5 jogos
      let fgm = 0, fga = 0, fg3m = 0, fg3a = 0, ftm = 0, fta = 0, reb = 0, ast = 0, tov = 0, stl = 0, blk = 0, bc = 0;
      const starterCounts = new Map();
      let stSample = 0;
      const recentEu = myGames.slice(-5).reverse();
      for (let gi = 0; gi < recentEu.length; gi++) {
        const g = recentEu[gi];
        const bx = g.code ? boxCache.get(g.code) : null;
        const side = bx ? (g.isH ? bx.local : bx.road) : null;
        const tot = side?.total;
        if (!tot) continue;
        fgm += Number(tot.fieldGoalsMadeTotal) || 0;
        fga += Number(tot.fieldGoalsAttemptedTotal) || 0;
        fg3m += Number(tot.fieldGoalsMade3) || 0;
        fg3a += Number(tot.fieldGoalsAttempted3) || 0;
        ftm += Number(tot.freeThrowsMade) || 0;
        fta += Number(tot.freeThrowsAttempted) || 0;
        reb += Number(tot.totalRebounds) || 0;
        ast += Number(tot.assistances) || 0;
        tov += Number(tot.turnovers) || 0;
        stl += Number(tot.steals) || 0;
        blk += Number(tot.blocksFavour) || 0;
        bc++;
        if (Array.isArray(side?.players) && side.players.length) {
          const stList = side.players
            .filter((p) => p?.player?.isStarter || p?.isStarter)
            .map((p) => p?.player?.person?.name || p?.player?.name || '')
            .filter(Boolean);
          const pick5 = (stList.length ? stList : [...side.players].sort((a, b) => (b.stats?.valuation || 0) - (a.stats?.valuation || 0)).map((p) => p?.player?.person?.name || p?.player?.name || '').filter(Boolean)).slice(0, 5);
          if (pick5.length) {
            stSample++;
            for (const pNm of pick5) {
              const kn = normName(pNm);
              const cur = starterCounts.get(kn) || { name: pNm, starts: 0, inLatest: false };
              cur.starts++;
              if (gi === 0) cur.inLatest = true;
              starterCounts.set(kn, cur);
            }
          }
        }
      }
      const startersMeta = [...starterCounts.values()]
        .sort((a, b) => (b.starts - a.starts) || (b.inLatest - a.inLatest))
        .slice(0, 5)
        .map((x) => ({ name: x.name, starts: x.starts, total: stSample }));
      const starters = startersMeta.map((x) => x.name);
      const startersMatch = stSample >= 2 ? `Base últimos ${stSample}j` : (stSample === 1 ? 'Último jogo' : null);
      const deepStats = {
        ppg: +(sumF / tail.length).toFixed(1),
        oppg: +(sumA / tail.length).toFixed(1),
        fgPct: fga > 0 ? +((fgm / fga) * 100).toFixed(1) : null,
        fg3Pct: fg3a > 0 ? +((fg3m / fg3a) * 100).toFixed(1) : null,
        ftPct: fta > 0 ? +((ftm / fta) * 100).toFixed(1) : null,
        reb: bc ? +(reb / bc).toFixed(1) : null,
        ast: bc ? +(ast / bc).toFixed(1) : null,
        tov: bc ? +(tov / bc).toFixed(1) : null,
        stl: bc ? +(stl / bc).toFixed(1) : null,
        blk: bc ? +(blk / bc).toFixed(1) : null,
      };
      const restDates = myGames.map((x) => x.rawDate).filter(Boolean);
      const restInfo = computeRestInfo(restDates, targetKickoffMs, true);
      return {
        logo: findEuLogo(teamName),
        record: `${wins}-${losses}`,
        homeRec: `${hw}-${hl}`,
        awayRec: `${aw}-${al}`,
        splitRec: null,
        form: tail.map((x) => x.res).join(''),
        last5: tail.map((x) => `${x.res} ${x.score} ${x.ha} ${x.opp}${x.date ? ` (${x.date})` : ''}`),
        recentGames: tail.map(({ res, score, opp, ha, date }) => ({ res, score, opp, ha, date })),
        avgF: deepStats.ppg,
        avgA: deepStats.oppg,
        stats: deepStats,
        starters,
        startersMeta,
        startersMatch,
        ...restInfo,
        injuries: [],
        injuryImpact: summarizeInjuryImpact([]),
      };
    };

    const out = {};
    for (const ev of euEvents) {
      const targetMs = Date.parse(ev.commence_time);
      const home = buildTeamStats(ev.home_team, targetMs);
      const away = buildTeamStats(ev.away_team, targetMs);
      if (home) home.splitRec = home.homeRec;
      if (away) away.splitRec = away.awayRec;
      const h2hGames = played.filter(
        (g) =>
          (euroNamesMatch(g.home.name, ev.home_team) && euroNamesMatch(g.away.name, ev.away_team)) ||
          (euroNamesMatch(g.home.name, ev.away_team) && euroNamesMatch(g.away.name, ev.home_team))
      ).slice(-5);
      let hW = 0, aW = 0;
      const h2hRecent = h2hGames.map((g) => {
        const direct = euroNamesMatch(g.home.name, ev.home_team);
        const hs = Number(g.home.score) || 0, as = Number(g.away.score) || 0;
        const myH = direct ? hs : as, myA = direct ? as : hs;
        if (myH > myA) hW++; else if (myA > myH) aW++;
        return { date: fmtShortDate(g.date), home: g.home.name, away: g.away.name, score: `${hs}-${as}` };
      });
      const h2h = h2hGames.length
        ? { summary: `H2H: ${hW}V - ${aW}D`, homeWins: hW, awayWins: aW, draws: 0, total: h2hGames.length, recent: h2hRecent }
        : null;
      const upMatch = allGames.find(
        (g) =>
          Math.abs(Date.parse(g.date || 0) - targetMs) < 36 * 36e5 &&
          euroNamesMatch(g.home?.name, ev.home_team) &&
          euroNamesMatch(g.away?.name, ev.away_team)
      );
      const refs = Array.isArray(upMatch?.referees) ? upMatch.referees.map((r) => r?.name).filter(Boolean).join(', ') : null;
      if (home || away) {
        out[String(ev.id)] = {
          venue: upMatch?.venue?.name || null,
          referee: refs || null,
          source: 'EuroLeague Feed',
          h2h,
          home,
          away,
        };
      }
    }
    return out;
  } catch (err) {
    console.warn(`[AVISO] EuroLeague feed indisponível: ${redact(err.message || err)}`);
    return {};
  }
}

function extractStandingInfo(sum, teamName) {
  const entries = sum?.standings?.groups?.[0]?.standings?.entries || [];
  const e = entries.find((x) => sgTeamMatch(x?.team || '', teamName));
  if (!e) return { rank: null, overall: null };
  const get = (nm) => e.stats?.find((s) => s.name === nm)?.displayValue || null;
  const rankRaw = parseInt(get('rank') || '', 10);
  return { rank: Number.isFinite(rankRaw) ? rankRaw : null, overall: get('overall') };
}

function extractTeamLeaders(sum, teamName) {
  const grp = (sum?.leaders || []).find((g) => sgTeamMatch(g?.team?.displayName || g?.team?.shortDisplayName || '', teamName));
  if (!grp) return [];
  const out = [];
  for (const cat of (grp.leaders || []).slice(0, 3)) {
    const top = cat?.leaders?.[0];
    if (!top?.athlete?.displayName) continue;
    const lbl = cat.shortDisplayName || cat.displayName || cat.name || '';
    out.push({ name: String(top.athlete.displayName), value: String(top.displayValue || ''), label: String(lbl) });
  }
  return out;
}

function computeRestInfo(datesIso, kickoffMs, isBasket = false) {
  const kMs = Number.isFinite(kickoffMs) ? kickoffMs : Date.now();
  const past = (datesIso || [])
    .map((d) => Date.parse(d || ''))
    .filter((t) => Number.isFinite(t) && t < kMs - 36e5)
    .sort((a, b) => b - a);
  if (!past.length) return { restDays: null, isB2B: false, isCongested: false, restLabel: null };
  const hours = (kMs - past[0]) / 36e5;
  const restDays = Math.max(0, Math.round(hours / 24));
  if (isBasket) {
    const isB2B = hours <= 32;
    const restLabel = isB2B ? '⚡ Back-to-Back (B2B)' : restDays >= 4 ? `💤 Descansada (${restDays}d)` : `${restDays}d descanso`;
    return { restDays, isB2B, isCongested: false, restLabel };
  }
  const isCongested = hours <= 80;
  const restLabel = isCongested ? `⚡ Fadiga (${restDays}d)` : restDays >= 6 ? `💤 Descansada (${restDays}d)` : `${restDays}d descanso`;
  return { restDays, isB2B: false, isCongested, restLabel };
}

function extractH2hFromSummary(sum, homeTeam, awayTeam) {
  const ser = Array.isArray(sum?.seasonseries) ? sum.seasonseries[0] : null;
  if (!ser) return null;
  const doneEvs = (ser.events || []).filter((ev) => ev?.status === 'post' || ev?.statusType?.completed);
  let homeWins = 0, awayWins = 0, draws = 0;
  const recent = [];
  for (const ev of doneEvs.slice(0, 5)) {
    const cs = ev?.competitors || [];
    if (cs.length !== 2) continue;
    const hc = cs.find((c) => c.homeAway === 'home') || cs[0];
    const ac = cs.find((c) => c.homeAway === 'away') || cs[1];
    const hNm = hc?.team?.displayName || hc?.team?.shortDisplayName || '';
    const aNm = ac?.team?.displayName || ac?.team?.shortDisplayName || '';
    const hs = Number(hc?.score);
    const as = Number(ac?.score);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    const direct = sgTeamMatch(hNm, homeTeam);
    const myH = direct ? hs : as;
    const myA = direct ? as : hs;
    if (myH > myA) homeWins++;
    else if (myA > myH) awayWins++;
    else draws++;
    recent.push({ date: fmtShortDate(ev.date), home: hNm, away: aNm, score: `${hs}-${as}` });
  }
  const total = homeWins + awayWins + draws;
  if (!total) return null;
  return {
    summary: ser.summary || `H2H: ${homeWins}V-${draws}E-${awayWins}D`,
    homeWins,
    awayWins,
    draws,
    total,
    recent,
  };
}

export function extractStandingsEntries(data, isNba = false) {
  const groups = Array.isArray(data?.children) && data.children.length ? data.children : [data];
  const rows = [];
  for (const grp of groups) {
    const entries = grp?.standings?.entries || [];
    for (const e of entries) {
      const st = Object.fromEntries((e?.stats || []).map((s) => [s.name, s]));
      const num = (k) => {
        const v = Number(st[k]?.value ?? st[k]?.displayValue);
        return Number.isFinite(v) ? v : null;
      };
      const disp = (k) => st[k]?.displayValue || null;
      const team = e?.team?.displayName || e?.team?.shortDisplayName || '';
      if (!team) continue;
      const logo = e?.team?.logos?.[0]?.href || e?.team?.logo || null;
      const w = num('wins');
      const l = num('losses');
      const d = isNba ? null : (num('ties') ?? 0);
      const gp = num('gamesPlayed') ?? (w != null && l != null ? w + l + (d || 0) : null);
      rows.push({
        conf: isNba ? (grp?.abbreviation || grp?.name || null) : null,
        rank: num('rank') ?? num('playoffSeed'),
        team,
        logo,
        gp,
        w,
        d,
        l,
        gf: num('pointsFor'),
        ga: num('pointsAgainst'),
        gd: disp('pointDifferential'),
        pts: isNba ? null : num('points'),
        overall: disp('overall'),
        homeSplit: isNba ? disp('Home') : null,
        awaySplit: isNba ? disp('Road') : null,
      });
    }
  }
  rows.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || (b.pts ?? 0) - (a.pts ?? 0));
  return rows;
}

export function computeSeasonSplitsFromSchedule(schedData, teamId, teamName = '') {
  let hw = 0, hd = 0, hl = 0, aw = 0, ad = 0, al = 0;
  for (const ev of schedData?.events || []) {
    const comp = ev?.competitions?.[0];
    if (!comp?.status?.type?.completed) continue;
    const cs = comp.competitors || [];
    const me = cs.find((c) => (teamId && String(c?.id || c?.team?.id || '') === String(teamId)) || (teamName && sgTeamMatch(c?.team?.displayName || '', teamName)));
    const op = cs.find((c) => c !== me);
    if (!me || !op) continue;
    const ms = Number(me.score?.value ?? me.score);
    const os = Number(op.score?.value ?? op.score);
    if (!Number.isFinite(ms) || !Number.isFinite(os)) continue;
    if (me.homeAway === 'home') {
      if (ms > os) hw++; else if (ms < os) hl++; else hd++;
    } else {
      if (ms > os) aw++; else if (ms < os) al++; else ad++;
    }
  }
  return {
    homeSplit: hw + hd + hl > 0 ? `${hw}-${hd}-${hl}` : null,
    awaySplit: aw + ad + al > 0 ? `${aw}-${ad}-${al}` : null,
  };
}

async function fetchEspnStandings(sportKeyPaths) {
  const out = {};
  await Promise.all(
    [...sportKeyPaths.entries()].map(async ([sportKey, espnPath]) => {
      try {
        const res = await fetch(`https://site.api.espn.com/apis/v2/sports/${espnPath}/standings`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const data = await res.json();
        const rows = extractStandingsEntries(data, sportKey === 'basketball_nba');
        if (rows.length) {
          out[sportKey] = {
            league: data?.name || sportKey,
            rows,
          };
        }
      } catch {}
    })
  );
  console.log(`[TABELAS] ESPN standings carregadas: ${Object.keys(out).length}/${sportKeyPaths.size} ligas.`);
  return out;
}

async function fetchSoccerSeasonSplits(espnPath, teamId, teamName) {
  if (!espnPath || !teamId) return null;
  try {
    const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${espnPath}/teams/${teamId}/schedule`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return computeSeasonSplitsFromSchedule(data, teamId, teamName);
  } catch {
    return null;
  }
}

function parseEspnTeamStats(comp, sum, teamName, isHome, extra = {}) {
  const isNba = Boolean(extra.isNba);
  const recs = Array.isArray(comp?.records) ? comp.records : [];
  const standing = extractStandingInfo(sum, teamName);
  const overall = recs.find((r) => /total|overall/i.test(r?.name || r?.type || ''))?.summary || standing.overall || recs[0]?.summary || null;
  const splitRec = isHome
    ? recs.find((r) => /home/i.test(r?.name || r?.type || ''))?.summary || null
    : recs.find((r) => /road|away/i.test(r?.name || r?.type || ''))?.summary || null;
  let form = typeof comp?.form === 'string' && comp.form.trim() ? comp.form.trim().toUpperCase() : null;

  const l5Groups = Array.isArray(sum?.lastFiveGames) ? sum.lastFiveGames : [];
  const l5 = l5Groups.find((g) => sgTeamMatch(g?.team?.displayName || g?.team?.shortDisplayName || '', teamName));
  const sortedL5 = sortLastFiveNewest(l5?.events).slice(0, 5);
  const last5 = [];
  const recentGames = [];
  let sumF = 0, sumA = 0, cntS = 0, csCnt = 0, bttsCnt = 0;
  let splW = 0, splD = 0, splL = 0;
  for (const ev of sortedL5) {
    const nm = normalizeMatchScore(ev);
    const gr = nm.gr;
    const sc = nm.score;
    const opp = String(ev?.opponent?.displayName || ev?.opponent?.abbreviation || '').slice(0, 24);
    const ha = ev?.atVs === '@' ? '@' : 'vs';
    const dt = fmtShortDate(ev?.gameDate);
    if (gr || sc) {
      last5.push(`${gr} ${sc}${opp ? ` ${ha} ${opp}` : ''}${dt ? ` (${dt})` : ''}`.trim());
      recentGames.push({ res: gr || 'D', score: sc, opp, ha, date: dt });
    }
    const wantHa = isHome ? 'vs' : '@';
    if (ha === wantHa) {
      if (gr === 'W') splW++;
      else if (gr === 'D') splD++;
      else if (gr === 'L') splL++;
    }
    if (nm.myG != null && nm.opG != null) {
      sumF += nm.myG;
      sumA += nm.opG;
      if (nm.opG === 0) csCnt++;
      if (nm.myG > 0 && nm.opG > 0) bttsCnt++;
      cntS += 1;
    }
  }
  if (recentGames.length) {
    // Derivar sempre dos mesmos jogos exibidos em recentGames (mais recente à esquerda = topo da lista)
    form = recentGames.map((g) => g.res).filter((r) => /[WDL]/.test(r)).join('') || null;
  }
  const standingRow = extra.standingRow || null;
  const computedSplit = extra.seasonSplit || splitRec || (splW + splD + splL >= 2 ? (isNba ? `${splW}-${splL}` : `${splW}-${splD}-${splL}`) : null);
  const splitIsU5 = !extra.seasonSplit && !splitRec && Boolean(computedSplit);

  const leaders = extractTeamLeaders(sum, teamName);
  const leaderNames = new Set(leaders.map((l) => normName(l.name)));

  // Lesões da ESPN (fortes na NBA) enriquecidas com minutos/pontos reais da época
  const injGroups = Array.isArray(sum?.injuries) ? sum.injuries : [];
  const injG = injGroups.find((g) => sgTeamMatch(g?.team?.displayName || g?.team?.shortDisplayName || '', teamName));
  let injuries = (injG?.injuries || [])
    .filter((x) => /out|doubtful|questionable|day-to-day|suspended/i.test(x?.status || ''))
    .slice(0, 8)
    .map((x) => {
      const nm = String(x?.athlete?.displayName || x?.athlete?.shortName || 'Jogador');
      const pos = String(x?.athlete?.position?.abbreviation || '');
      const status = String(x?.status || 'Dúvida');
      const detail = String(x?.details?.type || x?.type?.description || '').slice(0, 50);
      const returnDate = x?.details?.returnDate ? String(x.details.returnDate).slice(0, 10) : null;
      const pStat = isNba ? extra.nbaPlayerMap?.get(normName(nm)) : null;
      const isLeader = leaderNames.has(normName(nm));
      const stInfo = extra.starterCounts?.get(normName(nm));
      if (isNba) {
        const cls = classifyNbaInjury({
          pStat,
          status,
          isLeader,
          teamStats: extra.nbaTeamStats || null,
          starts: stInfo?.starts || 0,
          startsTotal: extra.startersSample || 0,
        });
        return { name: nm, pos, status, detail, returnDate, ...cls };
      }
      return { name: nm, pos, status, detail, returnDate, statSummary: '', role: 'Suplente / Baixo impacto', impact: 'baixo', impactPts: 0.2, teamSharePct: 1 };
    });

  // Para futebol, fundir FPL oficial (primário na EPL) + SportsGambler (complementar, todas as 9 ligas)
  const sgTeam = !isNba ? extra.sgTeam : null;
  const fplTeam = !isNba ? extra.fplTeam : null;
  if (!isNba && !injuries.length && (fplTeam?.injuries?.length || sgTeam?.injuries?.length)) {
    const starterSet = new Set((extra.starters || []).map((n) => normName(n)));
    const stCountMap = extra.starterCounts || new Map();
    const stSample = Number(extra.startersSample) || 0;
    const seen = new Set();
    const merged = [];
    for (const srcList of [fplTeam?.injuries || [], sgTeam?.injuries || []]) {
      for (const j of srcList) {
        const kn = normName(j.name);
        if (!kn || seen.has(kn)) continue;
        // Evitar duplicado por último nome + inicial (ex.: "Gabriel Martinelli Silva" vs "Gabriel Martinelli")
        const parts = kn.split(' ');
        const firstLast = parts.length >= 2 ? `${parts[0][0]}:${parts.at(-1).replace(/(.)\1+/g, '$1')}` : kn;
        const firstCol = parts.length >= 2 ? `${parts[0].replace(/(.)\1+/g, '$1')}:${parts.at(-1).replace(/(.)\1+/g, '$1')}` : kn;
        const shortKey = parts.length >= 2 ? `${parts[0]}:${parts[1]}` : kn;
        if (seen.has(shortKey) || seen.has(firstLast) || seen.has(firstCol)) continue;
        seen.add(kn);
        seen.add(shortKey);
        seen.add(firstLast);
        seen.add(firstCol);
        const isKey = leaderNames.has(kn);
        const isStarter = starterSet.has(kn);
        let stRec = stCountMap.get(kn) || null;
        if (!stRec && parts.length >= 2) {
          const lastNorm = parts.at(-1);
          for (const [sk, sv] of stCountMap.entries()) {
            const sp2 = sk.split(' ');
            if (sp2.length >= 2 && sp2.at(-1) === lastNorm && sp2[0][0] === parts[0][0]) { stRec = sv; break; }
          }
        }
        const cls = classifySoccerInjury({
          gp: j.gp || Math.round((j.minutes || 0) / 75),
          goals: j.goals || 0,
          assists: j.assists || 0,
          minutes: j.minutes || 0,
          pos: j.pos || '',
          status: j.status || 'Out',
          chance: j.chance ?? null,
          isLeader: isKey,
          isStarter,
          teamGoals: standingRow?.gf ?? null,
          teamGp: standingRow?.gp ?? null,
          starts: stRec?.starts || 0,
          startsTotal: stSample,
        });
        const baseSum = j.statSummary ? String(j.statSummary).replace(/\s*·\s*\d+\/\d+\s*tit\.?/gi, '') : '';
        const titTxt = cls.startsRecent && (stRec?.starts || 0) > 0 ? ` · ${cls.startsRecent} tit.` : '';
        merged.push({ ...j, ...cls, statSummary: `${baseSum}${titTxt}`.trim() });
      }
    }
    injuries = merged.sort((a, b) => (b.impactPts || 0) - (a.impactPts || 0)).slice(0, 8);
  }
  const injuryImpact = summarizeInjuryImpact(injuries);

  const avgF = cntS ? +(sumF / cntS).toFixed(1) : (extra.nbaTeamStats?.ppg ?? null);
  const avgA = cntS ? +(sumA / cntS).toFixed(1) : null;
  const stats = isNba
    ? { ...(extra.nbaTeamStats || {}), ppg: extra.nbaTeamStats?.ppg ?? avgF, oppg: avgA }
    : {
        ...(extra.soccerDeepStats || {}),
        csRate: cntS ? Math.round((csCnt / cntS) * 100) : null,
        bttsRate: cntS ? Math.round((bttsCnt / cntS) * 100) : null,
      };

  const restDates = (l5?.events || []).map((x) => x?.gameDate).filter(Boolean);
  const restInfo = computeRestInfo(restDates, extra.kickoffMs, isNba);

  const logo = comp?.team?.logo || comp?.team?.logos?.[0]?.href || standingRow?.logo || null;
  return {
    logo,
    record: standingRow?.overall || overall,
    rank: standingRow?.rank ?? standing.rank,
    pts: standingRow?.pts ?? null,
    gd: standingRow?.gd ?? null,
    splitRec: computedSplit,
    splitIsU5,
    form,
    last5,
    recentGames,
    avgF,
    avgA,
    stats,
    leaders,
    starters: extra.starters || [],
    startersMeta: extra.startersMeta || [],
    startersMatch: extra.startersMatch || null,
    ...restInfo,
    injuries,
    injuryImpact,
  };
}

async function fetchEspnBoardWithIds(espnPath, yyyymmdd) {
  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/scoreboard?dates=${yyyymmdd}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    const out = [];
    for (const ev of data?.events || []) {
      const comp = ev?.competitions?.[0];
      const cs = comp?.competitors || [];
      if (!comp || cs.length !== 2) continue;
      const home = cs.find((c) => c.homeAway === 'home') || cs[0];
      const away = cs.find((c) => c.homeAway === 'away') || cs[1];
      const hName = home?.team?.displayName || home?.athlete?.displayName || '';
      const aName = away?.team?.displayName || away?.athlete?.displayName || '';
      if (!hName || !aName) continue;
      out.push({
        espnId: String(ev.id),
        espnPath,
        date: Date.parse(comp.date || ev.date),
        homeName: hName,
        awayName: aName,
        homeComp: home,
        awayComp: away,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchMatchContext(events) {
  const dayPairs = new Map();
  for (const ev of events) {
    const paths = ESPN_MAP[ev.sport_key];
    if (!paths?.length) continue;
    const t = Date.parse(ev.commence_time);
    if (!Number.isFinite(t)) continue;
    const days = ev.sport_key === 'basketball_nba' ? [t, t - 864e5] : [t];
    for (const p of paths) {
      for (const dt of days) {
        const dStr = new Date(dt).toISOString().slice(0, 10).replace(/-/g, '');
        dayPairs.set(`${p}:${dStr}`, { p, dStr });
      }
    }
  }

  const boardCache = new Map();
  const pairs = [...dayPairs.values()];
  for (let i = 0; i < pairs.length; i += 6) {
    await Promise.all(
      pairs.slice(i, i + 6).map(async ({ p, dStr }) => {
        boardCache.set(`${p}:${dStr}`, await fetchEspnBoardWithIds(p, dStr));
      })
    );
  }

  const matched = [];
  for (const ev of events) {
    const paths = ESPN_MAP[ev.sport_key];
    if (!paths?.length) continue;
    const t = Date.parse(ev.commence_time);
    if (!Number.isFinite(t)) continue;
    const days = ev.sport_key === 'basketball_nba' ? [t, t - 864e5] : [t];
    outer: for (const p of paths) {
      for (const dt of days) {
        const dStr = new Date(dt).toISOString().slice(0, 10).replace(/-/g, '');
        const hit = (boardCache.get(`${p}:${dStr}`) || []).find(
          (g) =>
            !(Math.abs(g.date - t) > 18 * 36e5) &&
            ((sgTeamMatch(g.homeName, ev.home_team) && sgTeamMatch(g.awayName, ev.away_team)) ||
              (sgTeamMatch(g.homeName, ev.away_team) && sgTeamMatch(g.awayName, ev.home_team)))
        );
        if (hit) {
          const swapped = !(sgTeamMatch(hit.homeName, ev.home_team) && sgTeamMatch(hit.awayName, ev.away_team));
          matched.push({ ev, hit, swapped });
          break outer;
        }
      }
    }
  }

  const capped = matched.slice(0, 140);
  const soccerKeys = capped.filter((m) => m.ev.sport_key.startsWith('soccer_')).map((m) => m.ev.sport_key);
  const hasNba = capped.some((m) => m.ev.sport_key === 'basketball_nba');
  const hasEpl = capped.some((m) => m.ev.sport_key === 'soccer_epl');
  const sportKeyPaths = new Map();
  for (const m of capped) {
    if (!sportKeyPaths.has(m.ev.sport_key)) sportKeyPaths.set(m.ev.sport_key, m.hit.espnPath);
  }
  const [sgByLeague, fplEplList, nbaPlayerMap, standings] = await Promise.all([
    fetchSportsGamblerInjuries(soccerKeys),
    hasEpl ? fetchFplEplInjuries() : Promise.resolve([]),
    hasNba ? fetchNbaPlayerStatsMap() : Promise.resolve(new Map()),
    fetchEspnStandings(sportKeyPaths),
  ]);

  // 1) Buscar resumos de jogos futuros (1 por jogo)
  const rawSums = [];
  for (let i = 0; i < capped.length; i += 8) {
    await Promise.all(
      capped.slice(i, i + 8).map(async (item) => {
        let sum = null;
        try {
          const res = await fetch(
            `https://site.api.espn.com/apis/site/v2/sports/${item.hit.espnPath}/summary?event=${item.hit.espnId}`,
            { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) }
          );
          if (res.ok) sum = await res.json();
        } catch {
          sum = null;
        }
        rawSums.push({ ...item, sum });
      })
    );
  }

  // 2) Recolher estatísticas profundas da NBA por teamId (em cache), splits reais da época de futebol e últimos 5 jogos (futebol & NBA)
  const nbaTeamIds = new Set();
  const soccerSplitJobs = new Map();
  const pastSoccerJobs = new Map();
  const pastNbaJobs = new Map();
  for (const { ev, hit, swapped, sum } of rawSums) {
    const hComp = swapped ? hit.awayComp : hit.homeComp;
    const aComp = swapped ? hit.homeComp : hit.awayComp;
    if (ev.sport_key === 'basketball_nba') {
      if (hComp?.team?.id) nbaTeamIds.add(String(hComp.team.id));
      if (aComp?.team?.id) nbaTeamIds.add(String(aComp.team.id));
      if (Array.isArray(sum?.lastFiveGames)) {
        for (const grp of sum.lastFiveGames) {
          for (const pe of sortLastFiveNewest(grp?.events).slice(0, 5)) {
            if (pe?.id) pastNbaJobs.set(`${hit.espnPath}:${pe.id}`, { path: hit.espnPath, id: String(pe.id) });
          }
        }
      }
    } else if (ev.sport_key.startsWith('soccer_')) {
      if (hComp?.team?.id) soccerSplitJobs.set(`${hit.espnPath}:${hComp.team.id}`, { path: hit.espnPath, id: String(hComp.team.id), name: ev.home_team });
      if (aComp?.team?.id) soccerSplitJobs.set(`${hit.espnPath}:${aComp.team.id}`, { path: hit.espnPath, id: String(aComp.team.id), name: ev.away_team });
      if (Array.isArray(sum?.lastFiveGames)) {
        for (const grp of sum.lastFiveGames) {
          for (const pe of sortLastFiveNewest(grp?.events).slice(0, 5)) {
            if (pe?.id) pastSoccerJobs.set(`${hit.espnPath}:${pe.id}`, { path: hit.espnPath, id: String(pe.id) });
          }
        }
      }
    }
  }

  const soccerSplitsCache = new Map();
  const spJobs = [...soccerSplitJobs.values()];
  for (let i = 0; i < spJobs.length; i += 12) {
    await Promise.all(
      spJobs.slice(i, i + 12).map(async ({ path, id, name }) => {
        const sp = await fetchSoccerSeasonSplits(path, id, name);
        if (sp) soccerSplitsCache.set(`${path}:${id}`, sp);
      })
    );
  }
  console.log(`[SPLITS] Casa/Fora real da época (futebol): ${soccerSplitsCache.size}/${spJobs.length} equipas.`);

  const nbaStatsCache = new Map();
  const nIds = [...nbaTeamIds];
  for (let i = 0; i < nIds.length; i += 8) {
    await Promise.all(nIds.slice(i, i + 8).map(async (tid) => {
      nbaStatsCache.set(tid, await fetchNbaTeamStats(tid));
    }));
  }

  const pastSoccerCache = new Map();
  const pJobs = [...pastSoccerJobs.values()];
  for (let i = 0; i < pJobs.length; i += 10) {
    await Promise.all(
      pJobs.slice(i, i + 10).map(async ({ path, id }) => {
        try {
          const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${path}/summary?event=${id}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5500),
          });
          if (r.ok) pastSoccerCache.set(`${path}:${id}`, await r.json());
        } catch {}
      })
    );
  }

  const pastNbaCache = new Map();
  const pnJobs = [...pastNbaJobs.values()];
  for (let i = 0; i < pnJobs.length; i += 10) {
    await Promise.all(
      pnJobs.slice(i, i + 10).map(async ({ path, id }) => {
        try {
          const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${path}/summary?event=${id}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5500),
          });
          if (r.ok) pastNbaCache.set(`${path}:${id}`, await r.json());
        } catch {}
      })
    );
  }

  const buildNbaRecentStarters = (espnPath, sum, teamName) => {
    const l5 = (sum?.lastFiveGames || []).find((g) => sgTeamMatch(g?.team?.displayName || g?.team?.shortDisplayName || '', teamName));
    const evs = sortLastFiveNewest(l5?.events).slice(0, 5);
    const starterCounts = new Map();
    let sample = 0;
    let firstLabel = null;
    for (let gi = 0; gi < evs.length; gi++) {
      const pe = evs[gi];
      const psum = pe?.id ? pastNbaCache.get(`${espnPath}:${pe.id}`) : null;
      if (!psum) continue;
      const bp = (psum?.boxscore?.players || []).find((t) => sgTeamMatch(t?.team?.displayName || t?.team?.shortDisplayName || '', teamName));
      const athletes = bp?.statistics?.[0]?.athletes || [];
      const stList = athletes.filter((a) => a?.starter).map((a) => a?.athlete?.displayName || a?.athlete?.shortName || '').filter(Boolean);
      if (!stList.length) continue;
      sample++;
      if (!firstLabel) {
        const oppNm = String(pe?.opponent?.displayName || pe?.opponent?.abbreviation || '').slice(0, 24);
        const ha = pe?.atVs === '@' ? '@' : 'vs';
        const dt = fmtShortDate(pe?.gameDate);
        firstLabel = `${ha} ${oppNm}${dt ? ` · ${dt}` : ''}`.trim();
      }
      for (const nm of stList.slice(0, 5)) {
        const kn = normName(nm);
        const cur = starterCounts.get(kn) || { name: nm, starts: 0, inLatest: false };
        cur.starts++;
        if (gi === 0) cur.inLatest = true;
        starterCounts.set(kn, cur);
      }
    }
    const startersMeta = [...starterCounts.values()]
      .sort((a, b) => (b.starts - a.starts) || (b.inLatest - a.inLatest))
      .slice(0, 5)
      .map((x) => ({ name: x.name, starts: x.starts, total: sample }));
    const starters = startersMeta.map((x) => x.name);
    const startersMatch = sample >= 2 ? `Base últimos ${sample}j` : (firstLabel || null);
    return { starters, startersMeta, startersMatch, startersSample: sample, starterCounts };
  };

  const buildSoccerDeepStats = (espnPath, sum, teamName) => {
    const l5 = (sum?.lastFiveGames || []).find((g) => sgTeamMatch(g?.team?.displayName || g?.team?.shortDisplayName || '', teamName));
    const evs = sortLastFiveNewest(l5?.events).slice(0, 5);
    let sotF = 0, sotA = 0, shF = 0, shA = 0, poss = 0, corn = 0, cornA = 0, cardsF = 0, cardsA = 0, foulsF = 0, pass = 0, n = 0, pN = 0, cN = 0, fN = 0;
    const starterCounts = new Map();
    let stSample = 0;
    let firstLabel = null;
    for (let gi = 0; gi < evs.length; gi++) {
      const pe = evs[gi];
      const psum = pe?.id ? pastSoccerCache.get(`${espnPath}:${pe.id}`) : null;
      if (!psum) continue;
      // Boxscore stats profundos apenas dos 3 jogos mais recentes (alta relevância tática)
      if (gi < 3) {
        const bTeams = psum?.boxscore?.teams || [];
        const me = bTeams.find((t) => sgTeamMatch(t?.team?.displayName || '', teamName));
        const op = bTeams.find((t) => t !== me);
        if (me) {
          const stat = (tb, nm) => {
            const v = Number(tb?.statistics?.find((s) => s.name === nm)?.displayValue);
            return Number.isFinite(v) ? v : null;
          };
          const msot = stat(me, 'shotsOnTarget'), osot = op ? stat(op, 'shotsOnTarget') : null;
          const msh = stat(me, 'totalShots'), osh = op ? stat(op, 'totalShots') : null;
          const mpo = stat(me, 'possessionPct'), mco = stat(me, 'wonCorners'), oco = op ? stat(op, 'wonCorners') : null, mpa = stat(me, 'passPct');
          const myl = stat(me, 'yellowCards'), oyl = op ? stat(op, 'yellowCards') : null;
          const mrd = stat(me, 'redCards'), ord = op ? stat(op, 'redCards') : null;
          const mfl = stat(me, 'foulsCommitted');
          if (msot != null || msh != null) {
            sotF += msot || 0;
            sotA += osot || 0;
            shF += msh || 0;
            shA += osh || 0;
            corn += mco || 0;
            cornA += oco || 0;
            n++;
          }
          if (myl != null || mrd != null || oyl != null || ord != null) {
            cardsF += (myl || 0) + (mrd || 0);
            cardsA += (oyl || 0) + (ord || 0);
            cN++;
          }
          if (mfl != null) { foulsF += mfl; fN++; }
          if (mpo != null) { poss += mpo; pN++; }
          if (mpa != null) pass += mpa <= 1 ? mpa * 100 : mpa;
        }
      }
      // 11 inicial habitual contado ao longo dos últimos até 5 jogos
      if (Array.isArray(psum?.rosters)) {
        const mr = psum.rosters.find((r) => sgTeamMatch(r?.team?.displayName || '', teamName));
        const stList = (mr?.roster || []).filter((p) => p.starter).map((p) => p?.athlete?.displayName || p?.athlete?.shortName || '').filter(Boolean);
        if (stList.length) {
          stSample++;
          if (!firstLabel) {
            const oppNm = String(pe?.opponent?.displayName || pe?.opponent?.abbreviation || '').slice(0, 24);
            const ha = pe?.atVs === '@' ? '@' : 'vs';
            const dt = fmtShortDate(pe?.gameDate);
            firstLabel = `${ha} ${oppNm}${dt ? ` · ${dt}` : ''}`.trim();
          }
          for (const nm of stList.slice(0, 11)) {
            const kn = normName(nm);
            const cur = starterCounts.get(kn) || { name: nm, starts: 0, inLatest: false };
            cur.starts++;
            if (gi === 0) cur.inLatest = true;
            starterCounts.set(kn, cur);
          }
        }
      }
    }
    const startersMeta = [...starterCounts.values()]
      .sort((a, b) => (b.starts - a.starts) || (b.inLatest - a.inLatest))
      .slice(0, 11)
      .map((x) => ({ name: x.name, starts: x.starts, total: stSample }));
    const starters = startersMeta.map((x) => x.name);
    const startersMatch = stSample >= 2 ? `Base últimos ${stSample}j` : (firstLabel || null);
    return {
      deep: n ? {
        sotF: +(sotF / n).toFixed(1),
        sotA: +(sotA / n).toFixed(1),
        shotsF: +(shF / n).toFixed(1),
        shotsA: +(shA / n).toFixed(1),
        poss: pN ? +(poss / pN).toFixed(1) : null,
        corners: +(corn / n).toFixed(1),
        cornersA: +(cornA / n).toFixed(1),
        cardsF: cN ? +(cardsF / cN).toFixed(1) : null,
        cardsA: cN ? +(cardsA / cN).toFixed(1) : null,
        foulsF: fN ? +(foulsF / fN).toFixed(1) : null,
        passPct: pass ? +(pass / n).toFixed(1) : null,
        sample: n,
      } : {},
      starters,
      startersMeta,
      startersMatch,
      startersSample: stSample,
      starterCounts,
    };
  };

  const matches = {};
  for (const { ev, hit, swapped, sum } of rawSums) {
    const officials = Array.isArray(sum?.gameInfo?.officials) ? sum.gameInfo.officials : [];
    const referee = officials[0]?.displayName || null;
    const venue = sum?.gameInfo?.venue?.fullName || null;
    const homeComp = swapped ? hit.awayComp : hit.homeComp;
    const awayComp = swapped ? hit.homeComp : hit.awayComp;
    const isNba = ev.sport_key === 'basketball_nba';
    const sgList = sgByLeague[ev.sport_key] || [];
    const sgHome = sgList.find((t) => sgTeamMatch(t.teamName, ev.home_team)) || null;
    const sgAway = sgList.find((t) => sgTeamMatch(t.teamName, ev.away_team)) || null;
    const fplHome = ev.sport_key === 'soccer_epl' ? (fplEplList.find((t) => sgTeamMatch(t.teamName, ev.home_team)) || null) : null;
    const fplAway = ev.sport_key === 'soccer_epl' ? (fplEplList.find((t) => sgTeamMatch(t.teamName, ev.away_team)) || null) : null;
    const hSoc = !isNba
      ? buildSoccerDeepStats(hit.espnPath, sum, ev.home_team)
      : { deep: {}, ...buildNbaRecentStarters(hit.espnPath, sum, ev.home_team) };
    const aSoc = !isNba
      ? buildSoccerDeepStats(hit.espnPath, sum, ev.away_team)
      : { deep: {}, ...buildNbaRecentStarters(hit.espnPath, sum, ev.away_team) };

    const h2h = extractH2hFromSummary(sum, ev.home_team, ev.away_team);
    const kickoffMs = Date.parse(ev.commence_time);
    const srcLabel = isNba
      ? 'ESPN'
      : (fplHome || fplAway)
        ? 'ESPN + FPL + Boletim Médico'
        : (sgHome || sgAway ? 'ESPN + Boletim Médico' : 'ESPN');

    const stRows = standings[ev.sport_key]?.rows || [];
    const hRow = stRows.find((r) => sgTeamMatch(r.team, ev.home_team)) || null;
    const aRow = stRows.find((r) => sgTeamMatch(r.team, ev.away_team)) || null;
    const hSplits = !isNba ? soccerSplitsCache.get(`${hit.espnPath}:${homeComp?.team?.id || ''}`) : null;
    const aSplits = !isNba ? soccerSplitsCache.get(`${hit.espnPath}:${awayComp?.team?.id || ''}`) : null;
    const hSeasonSplit = isNba ? (hRow?.homeSplit || null) : (hSplits?.homeSplit || null);
    const aSeasonSplit = isNba ? (aRow?.awaySplit || null) : (aSplits?.awaySplit || null);

    matches[String(ev.id)] = {
      venue,
      referee,
      source: srcLabel,
      h2h,
      home: parseEspnTeamStats(homeComp, sum, ev.home_team, true, {
        isNba,
        kickoffMs,
        nbaPlayerMap,
        nbaTeamStats: isNba ? nbaStatsCache.get(String(homeComp?.team?.id || '')) : null,
        soccerDeepStats: hSoc.deep,
        starters: hSoc.starters,
        startersMeta: hSoc.startersMeta,
        startersMatch: hSoc.startersMatch,
        startersSample: hSoc.startersSample,
        starterCounts: hSoc.starterCounts,
        sgTeam: sgHome,
        fplTeam: fplHome,
        standingRow: hRow,
        seasonSplit: hSeasonSplit,
      }),
      away: parseEspnTeamStats(awayComp, sum, ev.away_team, false, {
        isNba,
        kickoffMs,
        nbaPlayerMap,
        nbaTeamStats: isNba ? nbaStatsCache.get(String(awayComp?.team?.id || '')) : null,
        soccerDeepStats: aSoc.deep,
        starters: aSoc.starters,
        startersMeta: aSoc.startersMeta,
        startersMatch: aSoc.startersMatch,
        startersSample: aSoc.startersSample,
        starterCounts: aSoc.starterCounts,
        sgTeam: sgAway,
        fplTeam: fplAway,
        standingRow: aRow,
        seasonSplit: aSeasonSplit,
      }),
    };
  }
  const euMatches = await fetchEuroleagueContext(events);
  Object.assign(matches, euMatches);
  return { at: Date.now(), matches, standings };
}

// Todas as seleções analisadas: é com estas que o modelo aprende. close = última odd vista antes do jogo.
function trackShadow(shadow, legs) {
  const seen = new Map(shadow.map((x) => [x.key, x]));
  const horizon = Date.now() + 48 * 36e5;
  for (const c of legs) {
    if (Date.parse(c.commenceTime) > horizon || (c.sport === 'T' && c.market === 'totals') || !tennisVerifiable(c)) continue;
    const old = seen.get(c.key);
    if (old) { if (old.status === 'PENDING') old.close = c.odd; }
    else shadow.unshift({ ...c, close: c.odd, stake: 1, status: 'PENDING', createdAt: Date.now() });
  }
}

// ---------- Histórico de 7 dias das 5 Combinadas sugeridas pelo site ----------
export function loadCombosHistory(path) {
  if (!existsSync(path)) return { updatedAt: Date.now(), days: [] };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return {
      updatedAt: Number(raw?.updatedAt) || Date.now(),
      days: Array.isArray(raw?.days) ? raw.days : [],
    };
  } catch {
    return { updatedAt: Date.now(), days: [] };
  }
}

export function pruneCombosHistory(hist, now = Date.now()) {
  const maxAge = 7 * 864e5;
  hist.days = (Array.isArray(hist?.days) ? hist.days : []).filter((d) => {
    const t = Number(d?.createdAt) || Date.parse(d?.date || '');
    return Number.isFinite(t) && now - t <= maxAge;
  });
  hist.days.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  hist.updatedAt = now;
  return hist;
}

function subsetsEvents(a, k, f = 0, c = [], r = []) {
  if (c.length === k) {
    r.push(c);
    return r;
  }
  for (let i = f; i < a.length; i++) {
    const l = a[i];
    if (c.some((x) => x.eventId === l.eventId)) continue;
    subsetsEvents(a, k, i + 1, [...c, l], r);
  }
  return r;
}

export function buildDailyFiveCombos(candidates, now = Date.now()) {
  const base = (candidates || []).filter((c) => {
    const st = Date.parse(c.commenceTime);
    return Number.isFinite(st) && st > now + 15 * 60 * 1000 && !(c.sport === 'T' && c.market === 'totals');
  });
  const P = (c) => c.reduce((s, l) => s * Number(l.pModel), 1);
  const O = (c) => c.reduce((s, l) => s * Number(l.odd), 1);
  const EV = (c) => P(c) * O(c) - 1;
  const used = new Set();

  const posAll = [...base].filter((l) => l.ev > 0).sort((a, b) => b.ev - a.ev);
  const posReal = posAll.filter((l) => l.pModel >= 0.30 && l.odd <= 4.0 && l.refSource !== 'Power De-Vig');
  const posFallback = base.filter((l) => l.pModel >= 0.35 && l.odd <= 3.6 && l.ev >= -0.025).sort((a, b) => b.ev - a.ev);
  const pos = posReal.length >= 3 ? posReal : [...posReal, ...posFallback.filter((x) => !posReal.includes(x))].slice(0, 15);
  const multiPool = ['B', 'F', 'T'].flatMap((sp) =>
    base.filter((l) => l.sport === sp && l.pModel > 0.38 && l.odd <= 3.6).sort((a, b) => b.ev - a.ev).slice(0, 7)
  );
  const isReal = (l) => l.market === 'h2h' || l.market === 'totals' || l.market === 'spreads';
  const max1Synth = (c) => c.filter((l) => !isReal(l)).length <= 1;
  const riskCand = base.filter((l) => isReal(l) && l.pModel >= 0.35 && l.odd >= 1.50 && l.odd <= 2.85);
  const riskBase = (riskCand.length >= 6 ? riskCand : base.filter((l) => l.pModel >= 0.26 && l.odd <= 3.2))
    .sort((a, b) => (b.ev + b.pModel * 0.15) - (a.ev + a.pModel * 0.15))
    .slice(0, 15);

  const specs = [
    ['Conservadora', base.filter((l) => (l.conf ?? 60) >= 58).sort((a, b) => b.pModel - a.pModel).slice(0, 10), [2], (c) => P(c), (c) => P(c) >= 0.35 && O(c) <= 4.0],
    ['Valor (+EV)', pos.slice(0, 15), [2, 3], (c) => EV(c) * P(c) ** 0.35, (c) => P(c) >= 0.10 && O(c) <= 15.0 && max1Synth(c)],
    ['Basquetebol', base.filter((l) => l.sport === 'B' && l.pModel >= 0.34).sort((a, b) => (b.ev + b.pModel * 0.4) - (a.ev + a.pModel * 0.4)).slice(0, 15), [2, 3], (c) => P(c) * (1 + 2 * EV(c)), (c) => P(c) >= 0.14 && O(c) <= 12.0],
    ['Multi-desporto', multiPool, [3], (c) => new Set(c.map((l) => l.sport)).size * 10 + EV(c), (c) => P(c) >= 0.12 && O(c) <= 15.0],
    ['Arriscada', riskBase, [4, 3], (c) => O(c) * P(c) ** 0.65, (c) => P(c) >= 0.04 && O(c) <= 25.0 && max1Synth(c)],
  ];

  const combos = [];
  specs.forEach(([name, pool, ks, score, ok], idx) => {
    const all = ks
      .flatMap((k) => subsetsEvents(pool, k))
      .filter(ok)
      .sort((a, b) => score(b) - score(a))
      .filter((c) => !used.has(c.map((l) => l.key).sort().join('|')));
    const chosen = all[0];
    if (!chosen) return;
    used.add(chosen.map((l) => l.key).sort().join('|'));
    const odd = +O(chosen).toFixed(2);
    const pModel = +P(chosen).toFixed(4);
    combos.push({
      idx: idx + 1,
      name,
      odd,
      pModel,
      ev: +(pModel * odd - 1).toFixed(4),
      stake: 10,
      pnl: 0,
      status: 'PENDING',
      settledAt: null,
      legs: chosen.map((l) => ({
        key: l.key,
        eventId: l.eventId,
        sport: l.sport,
        sportKey: l.sportKey,
        league: l.league,
        home: l.home,
        away: l.away,
        commenceTime: l.commenceTime,
        threeWay: Boolean(l.threeWay),
        market: l.market,
        side: l.side,
        line: l.line ?? null,
        label: l.label,
        odd: l.odd,
        pModel: l.pModel,
        status: 'PENDING',
        score: null,
      })),
    });
  });
  return combos;
}

export function buildDailyGoldPicks(candidates, agentsState = { agents: [] }, contextMatches = {}, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const endOfTomorrow = new Date(now);
  endOfTomorrow.setUTCDate(endOfTomorrow.getUTCDate() + 1);
  endOfTomorrow.setUTCHours(23, 59, 59, 999);
  const goldMaxMs = endOfTomorrow.getTime();
  const minStartMs = now + 15 * 60 * 1000;
  const agents = Array.isArray(agentsState?.agents) ? agentsState.agents : [];

  const enriched = (candidates || [])
    .filter((c) => {
      const tm = Date.parse(c.commenceTime || '');
      if (!Number.isFinite(tm) || tm < minStartMs || tm > goldMaxMs) return false;
      if (!tennisVerifiable(c) || (c.sport === 'T' && c.market === 'totals')) return false;
      return Number(c.pModel) >= 0.30 && Number(c.odd) > 1.01 && Number(c.odd) <= 4.0;
    })
    .map((c) => {
      const adj = computeContextAdjustment(c, contextMatches?.[String(c.eventId)], null);
      const votes = agents.filter((ag) => {
        const s = ag.strategy || {};
        if (!(s.sports || ['B', 'F', 'T']).includes(c.sport)) return false;
        if (c.odd < (s.minOdd ?? 1.2) || c.odd > (s.maxOdd ?? 4)) return false;
        if (adj.pAdj < (s.minProb ?? 0.35)) return false;
        if (adj.evAdj < (s.minEdge ?? 0)) return false;
        if (contextMatches?.[String(c.eventId)]) {
          if (ag.id === 'conservador' && (adj.fundScore < 52 || (adj.backedForm != null && adj.backedForm < 0.25) || adj.backedInjScore >= 3.2)) return false;
          if ((ag.id === 'futebol' || ag.id === 'basket') && (adj.fundScore < 48 || adj.backedInjScore >= 4.2)) return false;
          if (ag.id === 'combinadas' && (adj.fundScore < 50 || adj.backedInjScore >= 3.5)) return false;
          if (ag.id === 'valor' && adj.fundScore < 42) return false;
        }
        return true;
      });
      const meritSum = +votes.reduce((s, ag) => s + computeAgentMerit(ag), 0).toFixed(2);
      return { c, adj, votes, meritSum };
    });

  const goldCands = enriched
    .filter((x) => x.votes.length >= 2)
    .sort((a, b) => (b.meritSum - a.meritSum) || ((b.adj.fundScore + b.adj.evAdj * 300) - (a.adj.fundScore + a.adj.evAdj * 300)));

  const chosenOuro = goldCands.find((x) => x.votes.length >= 3 && x.adj.fundScore >= 58)
    || goldCands.find((x) => x.adj.fundScore >= 55 && x.adj.evAdj >= 0)
    || goldCands[0]
    || [...enriched]
      .filter((x) => x.adj.pAdj >= 0.45 && x.c.odd <= 2.9)
      .sort((a, b) => (b.adj.fundScore + b.adj.evAdj * 240) - (a.adj.fundScore + a.adj.evAdj * 240))[0]
    || null;

  const ouro = chosenOuro ? {
    id: `gold_ouro_${today}`,
    kind: 'ouro',
    date: today,
    key: chosenOuro.c.key,
    eventId: String(chosenOuro.c.eventId),
    sport: chosenOuro.c.sport,
    sportKey: chosenOuro.c.sportKey,
    league: chosenOuro.c.league,
    home: chosenOuro.c.home,
    away: chosenOuro.c.away,
    commenceTime: chosenOuro.c.commenceTime,
    threeWay: Boolean(chosenOuro.c.threeWay),
    market: chosenOuro.c.market,
    side: chosenOuro.c.side,
    line: chosenOuro.c.line ?? null,
    label: chosenOuro.c.label,
    odd: +Number(chosenOuro.c.odd).toFixed(2),
    bookmaker: chosenOuro.c.bookmaker || 'Mercado EU',
    pModel: +chosenOuro.adj.pAdj.toFixed(4),
    ev: +chosenOuro.adj.evAdj.toFixed(4),
    fundScore: chosenOuro.adj.fundScore,
    consensus: chosenOuro.votes.length,
    agents: chosenOuro.votes.map((a) => a.id),
    reasons: (chosenOuro.adj.scouting?.reasons || []).slice(0, 3),
    stake: 10,
    pnl: 0,
    status: 'PENDING',
    score: null,
    settledAt: null,
  } : null;

  // ⚡ Dobradinha de Ouro (~2× — alvo odd 1.80–2.40, ideal 2.00) sem correlação de evento
  const byEvBest = new Map();
  const rankPool = [
    ...goldCands,
    ...enriched
      .filter((x) => x.votes.length < 2 && x.adj.pAdj >= 0.42 && x.c.odd >= 1.15 && x.c.odd <= 2.90 && (x.votes.length >= 1 || x.adj.fundScore >= 56))
      .sort((a, b) => (b.meritSum - a.meritSum) || ((b.adj.fundScore + b.adj.evAdj * 240) - (a.adj.fundScore + a.adj.evAdj * 240))),
  ];
  for (const x of rankPool) {
    const eid = String(x.c.eventId);
    if (!byEvBest.has(eid)) byEvBest.set(eid, x);
  }
  const uniquePool = [...byEvBest.values()].slice(0, 18);

  const clampProb = (v) => Math.max(0.05, Math.min(0.98, Number(v) || 0.5));
  let bestLegs = null;
  let bestDScore = -1e9;
  for (let i = 0; i < uniquePool.length; i++) {
    for (let j = i + 1; j < uniquePool.length; j++) {
      const a = uniquePool[i], b = uniquePool[j];
      const o = Number(a.c.odd) * Number(b.c.odd);
      if (o < 1.80 || o > 2.40) continue;
      const p = clampProb(a.adj.pAdj) * clampProb(b.adj.pAdj);
      const bonus = (o >= 1.90 && o <= 2.25) ? 18 : 0;
      const sc = (a.meritSum + b.meritSum) * 14 + ((a.adj.fundScore + b.adj.fundScore) / 2) * 0.9 + (p * o - 1) * 180 + p * 60 - Math.abs(o - 2.00) * 65 + bonus;
      if (sc > bestDScore) { bestDScore = sc; bestLegs = [a, b]; }
    }
  }
  if (!bestLegs && uniquePool.length >= 3) {
    const cap = Math.min(10, uniquePool.length);
    for (let i = 0; i < cap; i++) {
      for (let j = i + 1; j < cap; j++) {
        for (let k = j + 1; k < cap; k++) {
          const a = uniquePool[i], b = uniquePool[j], d = uniquePool[k];
          const o = Number(a.c.odd) * Number(b.c.odd) * Number(d.c.odd);
          if (o < 1.80 || o > 2.40) continue;
          const p = clampProb(a.adj.pAdj) * clampProb(b.adj.pAdj) * clampProb(d.adj.pAdj);
          const sc = (a.meritSum + b.meritSum + d.meritSum) * 10 + ((a.adj.fundScore + b.adj.fundScore + d.adj.fundScore) / 3) * 0.9 + (p * o - 1) * 160 - Math.abs(o - 2.00) * 65;
          if (sc > bestDScore) { bestDScore = sc; bestLegs = [a, b, d]; }
        }
      }
    }
  }
  if (!bestLegs && uniquePool.length >= 2) {
    let closeDist = 1e9;
    const cap = Math.min(12, uniquePool.length);
    for (let i = 0; i < cap; i++) {
      for (let j = i + 1; j < cap; j++) {
        const dist = Math.abs(Number(uniquePool[i].c.odd) * Number(uniquePool[j].c.odd) - 2.00);
        if (dist < closeDist) { closeDist = dist; bestLegs = [uniquePool[i], uniquePool[j]]; }
      }
    }
  }

  let dobradinha = null;
  if (bestLegs?.length >= 2) {
    const odd = +bestLegs.reduce((pr, x) => pr * Number(x.c.odd), 1).toFixed(2);
    const prob = +bestLegs.reduce((pr, x) => pr * clampProb(x.adj.pAdj), 1).toFixed(4);
    const avgFund = Math.round(bestLegs.reduce((s, x) => s + (x.adj.fundScore || 50), 0) / bestLegs.length);
    dobradinha = {
      id: `gold_dob_${today}`,
      kind: 'dobradinha',
      date: today,
      title: 'Dobradinha de Ouro (~2×)',
      odd,
      pModel: prob,
      ev: +(prob * odd - 1).toFixed(4),
      avgFund,
      stake: 10,
      pnl: 0,
      status: 'PENDING',
      settledAt: null,
      legs: bestLegs.map((x) => ({
        key: x.c.key,
        eventId: String(x.c.eventId),
        sport: x.c.sport,
        sportKey: x.c.sportKey,
        league: x.c.league,
        home: x.c.home,
        away: x.c.away,
        commenceTime: x.c.commenceTime,
        threeWay: Boolean(x.c.threeWay),
        market: x.c.market,
        side: x.c.side,
        line: x.c.line ?? null,
        label: x.c.label,
        odd: +Number(x.c.odd).toFixed(2),
        pModel: +x.adj.pAdj.toFixed(4),
        status: 'PENDING',
        score: null,
      })),
    };
  }

  const euromilhoes = buildDailyEuromilhoes(candidates, agentsState, contextMatches, now, 6);
  return { ouro, dobradinha, euromilhoes };
}

export function buildDailyEuromilhoes(candidates, agentsState = { agents: [] }, contextMatches = {}, now = Date.now(), targetLegs = 6) {
  const today = new Date(now).toISOString().slice(0, 10);
  const minStartMs = now + 15 * 60 * 1000;
  const max48 = now + 48 * 36e5;
  const max72 = now + 72 * 36e5;
  const agents = Array.isArray(agentsState?.agents) ? agentsState.agents : [];
  const isRealMkt = (mk) => mk === 'h2h' || mk === 'totals' || mk === 'spreads';
  const clampProb = (v) => Math.max(0.05, Math.min(0.98, Number(v) || 0.5));

  const buildPool = (maxMs, relaxed = false) => {
    const minP = relaxed ? 0.32 : 0.36;
    const minO = relaxed ? 1.45 : 1.65;
    const maxO = relaxed ? 4.10 : 3.80;
    const minEv = relaxed ? -0.06 : -0.04;
    const minFund = relaxed ? 44 : 50;
    const enriched = (candidates || [])
      .filter((c) => {
        const tm = Date.parse(c.commenceTime || '');
        if (!Number.isFinite(tm) || tm < minStartMs || tm > maxMs) return false;
        if (!tennisVerifiable(c) || (c.sport === 'T' && c.market === 'totals')) return false;
        const o = Number(c.odd);
        return Number.isFinite(o) && o >= minO && o <= maxO && Number(c.pModel) >= 0.25;
      })
      .map((c) => {
        const hasCtx = Boolean(contextMatches?.[String(c.eventId)]);
        const adj = computeContextAdjustment(c, contextMatches?.[String(c.eventId)], null);
        const votes = agents.filter((ag) => {
          const s = ag.strategy || {};
          if (!(s.sports || ['B', 'F', 'T']).includes(c.sport)) return false;
          if (c.odd < (s.minOdd ?? 1.2) || c.odd > (s.maxOdd ?? 4.5)) return false;
          if (adj.pAdj < (s.minProb ?? 0.32)) return false;
          if (adj.evAdj < (s.minEdge ?? -0.02)) return false;
          return true;
        });
        const meritSum = +votes.reduce((s, ag) => s + computeAgentMerit(ag), 0).toFixed(2);
        const o = Number(c.odd);
        const pAdj = clampProb(adj.pAdj);
        const evAdj = Number(adj.evAdj ?? (pAdj * o - 1));
        const fundScore = Number(adj.fundScore || 55);
        const score = (pAdj ** 1.15) * (o ** 0.95) * (1 + Math.max(-0.08, evAdj) * 2.5) * (0.75 + (fundScore / 100) * 0.5) * (1 + meritSum * 0.08);
        return { c, adj: { ...adj, pAdj, evAdj, fundScore }, hasCtx, votes, meritSum, score };
      })
      .filter((x) => x.adj.pAdj >= minP && x.adj.evAdj >= minEv && (!x.hasCtx || x.adj.fundScore >= minFund))
      .sort((a, b) => b.score - a.score);

    const byEv = new Map();
    for (const x of enriched) {
      const eid = String(x.c.eventId);
      if (!byEv.has(eid)) byEv.set(eid, x);
    }
    return [...byEv.values()];
  };

  let pool = buildPool(max48, false);
  if (pool.length < targetLegs) {
    const ext = buildPool(max72, false);
    if (ext.length > pool.length) pool = ext;
  }
  if (pool.length < targetLegs) {
    const rel = buildPool(max72, true);
    if (rel.length > pool.length) pool = rel;
  }

  const chosen = [];
  let specialCount = 0;
  for (const x of pool) {
    if (chosen.length >= targetLegs) break;
    const isSpec = !isRealMkt(x.c.market);
    if (isSpec && specialCount >= 2) continue;
    chosen.push(x);
    if (isSpec) specialCount++;
  }
  if (chosen.length < 4) return null;

  const odd = +chosen.reduce((pr, x) => pr * Number(x.c.odd), 1).toFixed(2);
  const prob = +chosen.reduce((pr, x) => pr * clampProb(x.adj.pAdj), 1).toFixed(5);
  const avgFund = Math.round(chosen.reduce((s, x) => s + (x.adj.fundScore || 55), 0) / chosen.length);
  const stake = 2;

  return {
    id: `gold_euro_${today}`,
    kind: 'euromilhoes',
    date: today,
    title: `Euromilhões Prognostik (${chosen.length}J)`,
    odd,
    pModel: prob,
    ev: +(prob * odd - 1).toFixed(4),
    avgFund,
    stake,
    potentialReturn: +(stake * odd).toFixed(2),
    pnl: 0,
    status: 'PENDING',
    settledAt: null,
    legs: chosen.map((x) => ({
      key: x.c.key,
      eventId: String(x.c.eventId),
      sport: x.c.sport,
      sportKey: x.c.sportKey,
      league: x.c.league,
      home: x.c.home,
      away: x.c.away,
      commenceTime: x.c.commenceTime,
      threeWay: Boolean(x.c.threeWay),
      market: x.c.market,
      side: x.c.side,
      line: x.c.line ?? null,
      label: x.c.label,
      odd: +Number(x.c.odd).toFixed(2),
      pModel: +x.adj.pAdj.toFixed(4),
      fundScore: x.adj.fundScore,
      status: 'PENDING',
      score: null,
    })),
  };
}

function ensureDailyCombosSnapshot(hist, events, model, now = Date.now(), agentsState = null, contextMatches = {}) {
  const today = new Date(now).toISOString().slice(0, 10);
  let createdGold = null;
  if (Array.isArray(events) && events.length) {
    const candidates = extractCandidateLegs(events, model, contextMatches);
    let day = hist.days.find((d) => d.date === today);
    if (!day) {
      const combos = buildDailyFiveCombos(candidates, now);
      if (combos.length) {
        day = { date: today, createdAt: now, combos, gold: null };
        hist.days.unshift(day);
        console.log(`[HISTÓRICO] Guardadas ${combos.length} combinadas sugeridas para ${today} (retenção máx. 7 dias).`);
      }
    }
    if (day && !day.gold) {
      const g = buildDailyGoldPicks(candidates, agentsState, contextMatches, now);
      if (g.ouro || g.dobradinha || g.euromilhoes) {
        day.gold = g;
        createdGold = g;
        console.log(`[OURO] Guardado para ${today}: ouro=${g.ouro ? `${g.ouro.label} @${g.ouro.odd}` : 'n/d'} | dobradinha=${g.dobradinha ? `@${g.dobradinha.odd} (${g.dobradinha.legs.length}j)` : 'n/d'} | euromilhoes=${g.euromilhoes ? `@${g.euromilhoes.odd} (${g.euromilhoes.legs.length}j)` : 'n/d'}.`);
      }
    } else if (day && day.gold && !day.gold.euromilhoes) {
      const euro = buildDailyEuromilhoes(candidates, agentsState, contextMatches, now, 6);
      if (euro) {
        day.gold.euromilhoes = euro;
        createdGold = { ...(createdGold || {}), euromilhoes: euro };
        console.log(`[EUROMILHÕES] Guardado (backfill) para ${today}: @${euro.odd} (${euro.legs.length}j, 2€ → ${euro.potentialReturn.toFixed(2)}€).`);
      }
    } else if (!day) {
      const g = buildDailyGoldPicks(candidates, agentsState, contextMatches, now);
      if (g.ouro || g.dobradinha || g.euromilhoes) {
        hist.days.unshift({ date: today, createdAt: now, combos: [], gold: g });
        createdGold = g;
        console.log(`[OURO] Guardado para ${today}: ouro=${g.ouro ? `${g.ouro.label} @${g.ouro.odd}` : 'n/d'} | dobradinha=${g.dobradinha ? `@${g.dobradinha.odd} (${g.dobradinha.legs.length}j)` : 'n/d'} | euromilhoes=${g.euromilhoes ? `@${g.euromilhoes.odd} (${g.euromilhoes.legs.length}j)` : 'n/d'}.`);
      }
    }
  }
  pruneCombosHistory(hist, now);
  return { hist, createdGold };
}

async function main() {
  const root = (f) => fileURLToPath(new URL(`../${f}`, import.meta.url));
  if (REFRESH_CONTEXT_ONLY) {
    if (!existsSync(root('odds.json'))) {
      console.error('Erro: odds.json não encontrado para --refresh-context.');
      process.exit(1);
    }
    const oddsData = JSON.parse(readFileSync(root('odds.json'), 'utf8'));
    const events = Array.isArray(oddsData?.events) ? oddsData.events : [];
    const context = await fetchMatchContext(events);
    writeJsonAtomic(root('context.json'), context, 0);
    console.log(`Contexto atualizado (0 créditos API): ${Object.keys(context.matches).length}/${events.length} jogos (ESPN + EuroLeague).`);
    if (TOPUP_SPECIALS) {
      const sim = loadSim(root('sim.json'));
      const agentsState = loadAgents(root('agents.json'));
      const shadow = existsSync(root('shadow.json')) ? JSON.parse(readFileSync(root('shadow.json'), 'utf8')) : [];
      const shadowOpenMap = {};
      for (const s of shadow || []) {
        if (s?.key && Number(s.odd) > 1.01 && !shadowOpenMap[s.key]) shadowOpenMap[s.key] = Number(s.odd);
      }
      const candidates = extractCandidateLegs(events, sim.model, context.matches);
      const specialSet = new Set(['corners', 'cards', 'sot', 'btts', 'team_totals']);
      const specialCount = candidates.filter((c) => specialSet.has(c.market)).length;
      const now = Date.now();
      const today = new Date(now).toISOString().slice(0, 10);
      let added = 0;
      const claimedEvents = collectClaimedEventIds(sim);
      for (const agent of agentsState.agents) {
        if (agent.strategy?.mode === 'combos' || !agent.strategy?.sports?.includes('F')) continue;
        const alreadySpecialToday = sim.picks.some(
          (p) => p.agentId === agent.id && specialSet.has(p.market) && new Date(p.createdAt || 0).toISOString().slice(0, 10) === today
        );
        if (alreadySpecialToday) {
          console.log(`  ${agent.icon} ${agent.name}: já tem picks especiais hoje`);
          continue;
        }
        const { picks } = selectAgentPicks(agent, candidates, claimedEvents, now, context.matches, shadowOpenMap, {
          onlySpecialMarkets: true,
          maxPicks: agent.id === 'conservador' ? 1 : 2,
        });
        if (picks.length) {
          for (const p of picks) claimedEvents.add(String(p.eventId));
          sim.picks.unshift(...picks);
          added += picks.length;
          console.log(`  ${agent.icon} ${agent.name}: +${picks.length} picks especiais (${picks.map((p) => `${p.market}: ${p.label} @${p.odd}`).join(' | ')})`);
        } else {
          console.log(`  ${agent.icon} ${agent.name}: sem picks especiais qualificados hoje`);
        }
      }
      if (added > 0) {
        sim.picks = sim.picks.slice(0, 500);
        sim.updatedAt = now;
        for (const ag of agentsState.agents) {
          ag.stats.pending =
            sim.picks.filter((p) => p.status === 'PENDING' && p.agentId === ag.id).length +
            sim.tickets.filter((t) => t.status === 'PENDING' && t.agentId === ag.id).length;
        }
        reviewAllAgents(agentsState, sim, [], now, { shadow, contextMatches: context.matches });
        writeJsonAtomic(root('sim.json'), sim);
        writeJsonAtomic(root('agents.json'), agentsState);
        const valorAgent = agentsState.agents.find((a) => a.id === 'valor') || agentsState.agents[0];
        writeJsonAtomic(root('agent.json'), valorAgent);
      }
      console.log(`Top-up mercados especiais concluído (0 créditos API): ${specialCount} candidatos especiais, +${added} novas apostas.`);
    }
    return;
  }

  if (!SETTLE_ONLY) requireKey();
  const sim = loadSim(root('sim.json'));
  const agentsState = loadAgents(root('agents.json'));
  const combosHistory = loadCombosHistory(root('combos_history.json'));
  const existingOdds = existsSync(root('odds.json')) ? JSON.parse(readFileSync(root('odds.json'), 'utf8')) : { events: [] };

  // Apostas antigas ficam marcadas; picks válidos sem agentId atribuem-se ao Caçador de Valor
  for (const p of sim.picks) {
    if (!p.createdAt || p.createdAt < Date.parse('2026-12-23T13:30:00Z')) p.legacy = true;
    else if (!p.agentId) p.agentId = 'valor';
  }
  for (const tk of sim.tickets) {
    if (!tk.createdAt || tk.createdAt < Date.parse('2026-12-23T13:30:00Z')) tk.legacy = true;
    else if (!tk.agentId) tk.agentId = 'combinadas';
  }

  console.log(`Modo: ${SETTLE_ONLY ? 'FECHO DO DIA (resultados + banca + agentes)' : 'MANHÃ (resultados + odds + 5 agentes)'}`);
  const settled = await settlePendingSimulations({
    ...sim,
    model: { buckets: {} },
    get bankCurrent() { return sim.bankCurrent; },
    set bankCurrent(v) { sim.bankCurrent = v; },
  });
  const shadow = existsSync(root('shadow.json')) ? JSON.parse(readFileSync(root('shadow.json'), 'utf8')) : [];
  await settlePendingSimulations({ picks: shadow, tickets: [], bankCurrent: 0, model: sim.model });
  const comboTicketsFlat = combosHistory.days.flatMap((d) => d.combos || []);
  const combosSettled = await settlePendingSimulations({ picks: [], tickets: comboTicketsFlat, bankCurrent: 0, model: { buckets: {} } });
  if (combosSettled.length) console.log(`Histórico Combinadas: ${combosSettled.length} combinadas liquidadas.`);
  const goldOuroFlat = combosHistory.days.map((d) => d.gold?.ouro).filter((x) => x && x.status === 'PENDING');
  const goldDobFlat = combosHistory.days.map((d) => d.gold?.dobradinha).filter((x) => x && x.status === 'PENDING');
  const goldEuroFlat = combosHistory.days.map((d) => d.gold?.euromilhoes).filter((x) => x && x.status === 'PENDING');
  const goldSettled = (goldOuroFlat.length || goldDobFlat.length || goldEuroFlat.length)
    ? await settlePendingSimulations({ picks: goldOuroFlat, tickets: [...goldDobFlat, ...goldEuroFlat], bankCurrent: 0, model: { buckets: {} } })
    : [];
  if (goldSettled.length) console.log(`Ouro/Dobradinha/Euromilhões: ${goldSettled.length} liquidadas (${goldSettled.map((g) => `${g.kind}:${g.status}`).join(', ')}).`);
  console.log(`Resultados: ${settled.length} apostas resolvidas. Banca global simulada: ${sim.bankCurrent.toFixed(2)}€`);
  for (const x of settled) console.log(`  [${x.agentId || 'legacy'}] ${x.status.padEnd(5)} ${(x.label || x.title || '').slice(0, 55)} (${x.pnl >= 0 ? '+' : ''}${(+x.pnl).toFixed(2)}€)`);

  let ctxForAlerts = existsSync(root('context.json')) ? (JSON.parse(readFileSync(root('context.json'), 'utf8'))?.matches || {}) : {};
  reviewAllAgents(agentsState, sim, settled, Date.now(), { shadow, contextMatches: ctxForAlerts });
  for (const ag of agentsState.agents) {
    const j = ag.journal[0];
    console.log(`${ag.icon} ${ag.name} (${ag.bankCurrent.toFixed(2)}€ · cérebro ${ag.brain?.evalCount || 0}j): ${j?.lessons?.[0] || '—'}`);
  }

  let eventsForSnapshot = Array.isArray(existingOdds?.events) ? existingOdds.events : [];
  let newPicksForAlerts = [];
  let newTicketsForAlerts = [];

  if (!SETTLE_ONLY) {
    const events = await fetchOdds(eventsForSnapshot);
    eventsForSnapshot = events;
    const context = await fetchMatchContext(events);
    ctxForAlerts = context.matches;
    writeJsonAtomic(root('context.json'), context, 0);
    console.log(`Contexto profundo recolhido (ESPN + SportsGambler + EuroLeague): ${Object.keys(context.matches).length}/${events.length} jogos.`);
    const r = addDailySimulations(sim, agentsState, events, context.matches, shadow, Date.now(), { jitOnly: true });
    newPicksForAlerts = r.newPicks || [];
    newTicketsForAlerts = r.newTickets || [];
    console.log(`Janela pré-jogo multi-agente (≤3h antes do 1.º jogo): +${r.addedPicks} simples, +${r.addedTickets} combinadas.`);
    for (const line of r.perAgentLog) console.log(`  ${line}`);
    // Atualiza contagem "pending" nos stats após adicionar apostas novas
    for (const ag of agentsState.agents) {
      ag.stats.pending =
        sim.picks.filter((p) => p.status === 'PENDING' && p.agentId === ag.id).length +
        sim.tickets.filter((t) => t.status === 'PENDING' && t.agentId === ag.id).length;
    }
    const used = requestsUsed !== null ? Number(requestsUsed) : null;
    const rem = requestsRemaining !== null ? Number(requestsRemaining) : null;
    trackShadow(shadow, extractCandidateLegs(events, sim.model));
    writeJsonAtomic(root('odds.json'), {
      at: Date.now(),
      quota: {
        used: Number.isFinite(used) ? used : null,
        remaining: Number.isFinite(rem) ? rem : null,
        limit: Number.isFinite(used) && Number.isFinite(rem) ? used + rem : 500,
        lastCost: requestsLast !== null ? Number(requestsLast) : null,
      },
      events,
    }, 0);
    console.log(`Odds recolhidas: ${events.length} jogos.`);
  } else if (eventsForSnapshot.length) {
    // Execução de 2h (0 créditos API): verifica se algum agente entrou na janela pré-jogo (≤3h)
    const nowJit = Date.now();
    const dueAgents = agentsState.agents.filter((ag) => getAgentLaunchStatus(ag, sim, eventsForSnapshot, nowJit).due);
    if (dueAgents.length) {
      const dueSports = new Set(dueAgents.flatMap((ag) => ag.strategy?.sports || []));
      const dueEvents = eventsForSnapshot.filter((ev) => {
        const startMs = Date.parse(ev?.commence_time || '');
        return dueSports.has(eventSportCode(ev)) && Number.isFinite(startMs) && startMs >= nowJit + 15 * 60 * 1000 && startMs <= nowJit + 48 * 36e5;
      });
      if (dueEvents.length) {
        const freshCtx = await fetchMatchContext(dueEvents);
        ctxForAlerts = { ...ctxForAlerts, ...(freshCtx?.matches || {}) };
        writeJsonAtomic(root('context.json'), { updatedAt: Date.now(), matches: ctxForAlerts }, 0);
        console.log(`Boletim médico atualizado pré-jogo (0 créditos API): ${Object.keys(freshCtx?.matches || {}).length}/${dueEvents.length} jogos.`);
      }
      const r = addDailySimulations(sim, agentsState, eventsForSnapshot, ctxForAlerts, shadow, nowJit, {
        jitOnly: true,
        onlyAgentIds: new Set(dueAgents.map((a) => a.id)),
      });
      newPicksForAlerts = r.newPicks || [];
      newTicketsForAlerts = r.newTickets || [];
      console.log(`Lançamento pré-jogo (0 créditos API): +${r.addedPicks} simples, +${r.addedTickets} combinadas.`);
      for (const line of r.perAgentLog) console.log(`  ${line}`);
      for (const ag of agentsState.agents) {
        ag.stats.pending =
          sim.picks.filter((p) => p.status === 'PENDING' && p.agentId === ag.id).length +
          sim.tickets.filter((t) => t.status === 'PENDING' && t.agentId === ag.id).length;
      }
    } else {
      for (const ag of agentsState.agents) {
        const st = getAgentLaunchStatus(ag, sim, eventsForSnapshot, nowJit);
        if (st.reason === 'waiting_window') {
          console.log(`  ${ag.icon} ${ag.name}: aguarda boletim médico (1.º jogo ${st.firstMatch} em ${fmtLeadTime(st.leadMs)})`);
        }
      }
    }
  }

  // Revisão pré-jogo / fim do dia (onzes iniciais, lesões e deriva da odd — 0 créditos API)
  let recheckSummary = null;
  if (SETTLE_ONLY && eventsForSnapshot.length) {
    const nowRc = Date.now();
    const rcHorizonH = EOD_MODE ? 48 : 3;
    const rcMax = nowRc + rcHorizonH * 36e5;
    const pendingEvIds = new Set();
    for (const p of sim.picks) {
      if (!p.legacy && p.status === 'PENDING') {
        const tm = Date.parse(p.commenceTime || '');
        if (Number.isFinite(tm) && tm >= nowRc + 20 * 60 * 1000 && tm <= rcMax) pendingEvIds.add(String(p.eventId));
      }
    }
    for (const tk of sim.tickets) {
      if (!tk.legacy && tk.status === 'PENDING') {
        for (const l of tk.legs || []) {
          if (l.status === 'PENDING') {
            const tm = Date.parse(l.commenceTime || '');
            if (Number.isFinite(tm) && tm >= nowRc + 20 * 60 * 1000 && tm <= rcMax) pendingEvIds.add(String(l.eventId));
          }
        }
      }
    }
    if (pendingEvIds.size) {
      const rcEvents = eventsForSnapshot.filter((ev) => pendingEvIds.has(String(ev.id)));
      if (rcEvents.length) {
        const freshRcCtx = await fetchMatchContext(rcEvents);
        ctxForAlerts = { ...ctxForAlerts, ...(freshRcCtx?.matches || {}) };
        writeJsonAtomic(root('context.json'), { updatedAt: Date.now(), matches: ctxForAlerts }, 0);
      }
    }
    recheckSummary = recheckUpcomingAgentBets(sim, agentsState, eventsForSnapshot, ctxForAlerts, shadow, nowRc, { horizonHours: rcHorizonH });
    if (recheckSummary.totalChecked > 0) {
      console.log(`Revisão ${EOD_MODE ? 'fim do dia (48h)' : 'pré-jogo (3h)'}: ${recheckSummary.confirmed.length} confirmadas · ${recheckSummary.adjusted.length} ajustadas · ${recheckSummary.cancelled.length} anuladas.`);
    }
  }

  // Atualizar CLV (Closing Line Value) de todas as apostas dos agentes
  updateAgentClosingLines(sim, eventsForSnapshot, shadow);
  // Recalcular stats (incl. CLV) caso tenha havido novas apostas, anulações ou novas odds de fecho
  if (!SETTLE_ONLY || settled.length || newPicksForAlerts.length || newTicketsForAlerts.length || (recheckSummary?.cancelled?.length || 0) > 0) {
    reviewAllAgents(agentsState, sim, [], Date.now(), { shadow, contextMatches: ctxForAlerts });
  }

  // Retrospetiva completa de fim do dia (23:55 UTC ou dispatch mode=eod)
  const retrospective = EOD_MODE
    ? buildDailyRetrospective(agentsState, sim, combosHistory, recheckSummary, Date.now())
    : null;
  if (retrospective) {
    console.log(`[RETROSPETIVA ${retrospective.date}] ${retrospective.greens}G/${retrospective.reds}R (${retrospective.pnl >= 0 ? '+' : ''}${retrospective.pnl.toFixed(2)}€) · Banca total ${retrospective.totalBank.toFixed(2)}€.`);
  }

  // Garantir snapshot diário das 5 combinadas + Aposta de Ouro & Dobradinha antes dos alertas
  const { createdGold } = ensureDailyCombosSnapshot(combosHistory, eventsForSnapshot, sim.model, Date.now(), agentsState, ctxForAlerts);

  // Gerar alerts.json e enviar alertas para Telegram (se secrets configurados)
  const prevAlertsData = existsSync(root('alerts.json')) ? JSON.parse(readFileSync(root('alerts.json'), 'utf8')) : { alerts: [] };
  const prevAlerts = Array.isArray(prevAlertsData?.alerts) ? prevAlertsData.alerts : [];
  const prevIds = new Set(prevAlerts.map((a) => a.id));
  const { alerts: freshAlerts, telegramText } = buildAlertMessages({
    settled,
    newPicks: newPicksForAlerts,
    newTickets: newTicketsForAlerts,
    agentsState,
    contextMatches: ctxForAlerts,
    events: eventsForSnapshot,
    goldNew: createdGold,
    goldSettled,
    retrospective,
    recheckSummary: (EOD_MODE || (recheckSummary?.adjusted?.length || 0) + (recheckSummary?.cancelled?.length || 0) > 0) ? recheckSummary : null,
  });
  const trulyNew = freshAlerts.filter((a) => !prevIds.has(a.id));
  const stripTg = ({ tgHtml, ...rest }) => rest;
  const mergedAlerts = [...trulyNew.map(stripTg), ...prevAlerts].slice(0, 25);
  writeJsonAtomic(root('alerts.json'), { updatedAt: Date.now(), alerts: mergedAlerts });
  if (trulyNew.length) {
    const tgMsgs = buildTelegramMessages(trulyNew);
    for (let i = 0; i < tgMsgs.length; i++) {
      await sendTelegramAlert(tgMsgs[i]);
      if (i < tgMsgs.length - 1) await new Promise((r) => setTimeout(r, 250));
    }
  }

  sim.updatedAt = Date.now();
  writeJsonAtomic(root('sim.json'), sim);
  writeJsonAtomic(root('agents.json'), agentsState);
  writeJsonAtomic(root('combos_history.json'), combosHistory);
  // Mantém agent.json como espelho do agente principal (compatibilidade)
  const valorAgent = agentsState.agents.find((a) => a.id === 'valor') || agentsState.agents[0];
  writeJsonAtomic(root('agent.json'), valorAgent);
  writeJsonAtomic(root('shadow.json'), shadow.slice(0, 4000), 0);
  const done = shadow.filter((x) => x.status !== 'PENDING' && x.close);
  if (done.length) console.log(`CLV médio: ${((done.reduce((a, x) => a + x.odd / x.close - 1, 0) / done.length) * 100).toFixed(2)}% em ${done.length} seleções`);
  console.log(
    `Headers The Odds API — x-requests-used: ${requestsUsed ?? 'n/d'} | x-requests-remaining: ${requestsRemaining ?? 'n/d'}`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(`Erro: ${redact(err.message || err)}`);
  process.exit(1);
});
