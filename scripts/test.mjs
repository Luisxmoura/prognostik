import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeOutcome as g, namesMatch as n, buildDailyFiveCombos, buildDailyGoldPicks, buildDailyEuromilhoes, getAgentLaunchStatus, addDailySimulations, pruneCombosHistory, updateAgentClosingLines, extractCandidateLegs, sgTeamMatch, sortLastFiveNewest, normalizeMatchScore, computeSoccerPlayerShare, classifySoccerInjury, computeNbaPlayerShare, classifyNbaInjury, summarizeInjuryImpact, computeSeasonSplitsFromSchedule, extractStandingsEntries, ESPN_MAP } from './fetch_odds.mjs';
import { createEmptyAgentsState, collectClaimedEventIds, selectAgentPicks, reviewAllAgents, computeContextAdjustment, computeBankrollScale, computeDynamicStake, computeAgentMerit, isMatchForTodaySlate, recheckUpcomingAgentBets, buildDailyRetrospective } from './agents.mjs';
import { buildAlertMessages, buildTelegramMessages, sendTelegramAlert } from './notify_telegram.mjs';

test('liquidação', () => {
  assert.equal(g({ market: 'h2h', side: 'home' }, 2, 1), 'GREEN');
  assert.equal(g({ market: 'h2h', side: 'away' }, 2, 1), 'RED');
  assert.equal(g({ market: 'h2h', side: 'home' }, 1, 1), 'VOID');
  assert.equal(g({ market: 'h2h', side: 'home', threeWay: true }, 1, 1), 'RED');
  assert.equal(g({ market: 'totals', side: 'over', line: 2.5 }, 2, 1), 'GREEN');
  assert.equal(g({ sport: 'T', market: 'totals', side: 'under', line: 22.5 }, 1, 0), 'VOID');
  assert.equal(g({ market: 'spreads', side: 'home', line: -1.5 }, 2, 0), 'GREEN');
  assert.equal(g({ market: 'spreads', side: 'home', line: -1.5 }, 2, 1), 'RED');
  assert.equal(g({ market: 'spreads', side: 'home', line: -1 }, 2, 1), 'VOID');
  assert.equal(g({ market: 'spreads', side: 'away', line: 5.5 }, 100, 96), 'GREEN');
});

test('nomes', () => {
  assert.ok(n('Tottenham Hotspur', 'Tottenham'));
  assert.ok(!n('Manchester United', 'West Ham United'));
  assert.ok(n('A. Sabalenka', 'Aryna Sabalenka', true));
});

test('multi-agente: filtro por desporto e combinadas sem correlação', () => {
  const now = Date.now();
  const future = new Date(now + 12 * 36e5).toISOString();
  const cands = [
    { key: 'b1:h2h:home:', eventId: 'b1', sport: 'B', league: 'NBA', home: 'A', away: 'B', commenceTime: future, market: 'h2h', side: 'home', odd: 1.5, pBase: 0.67, pModel: 0.67, ev: 0.005, refSource: 'Pinnacle', label: 'A' },
    { key: 'b2:h2h:home:', eventId: 'b2', sport: 'B', league: 'NBA', home: 'C', away: 'D', commenceTime: future, market: 'h2h', side: 'home', odd: 1.6, pBase: 0.64, pModel: 0.64, ev: 0.024, refSource: 'Pinnacle', label: 'C' },
    { key: 'f1:h2h:home:', eventId: 'f1', sport: 'F', league: 'EPL', home: 'E', away: 'F', commenceTime: future, market: 'h2h', side: 'home', odd: 1.7, pBase: 0.60, pModel: 0.60, ev: 0.02, refSource: 'Pinnacle', label: 'E' },
    { key: 't1:totals:over:', eventId: 't1', sport: 'T', league: 'ATP', home: 'G', away: 'H', commenceTime: future, market: 'totals', side: 'over', odd: 1.85, pBase: 0.56, pModel: 0.56, ev: 0.036, refSource: 'Pinnacle', label: 'Over' },
  ];
  const st = createEmptyAgentsState();
  const futebol = st.agents.find((a) => a.id === 'futebol');
  const basket = st.agents.find((a) => a.id === 'basket');
  const combos = st.agents.find((a) => a.id === 'combinadas');

  const fp = selectAgentPicks(futebol, cands, new Set(), now);
  assert.equal(fp.picks.length, 1);
  assert.equal(fp.picks[0].sport, 'F');

  const bp = selectAgentPicks(basket, cands, new Set(), now);
  assert.equal(bp.picks.length, 2);
  assert.ok(bp.picks.every((p) => p.sport === 'B'));

  const cp = selectAgentPicks(combos, cands, new Set(), now);
  assert.equal(cp.tickets.length, 1);
  assert.equal(new Set(cp.tickets[0].legs.map((l) => l.eventId)).size, cp.tickets[0].legs.length);
});

test('multi-agente: revisão atualiza banca e reduz stake em drawdown', () => {
  const now = Date.now();
  const st = createEmptyAgentsState();
  const valor = st.agents.find((a) => a.id === 'valor');
  const initStake = valor.strategy.stakePct;
  const picks = Array.from({ length: 12 }, (_, i) => ({
    id: `p${i}`,
    agentId: 'valor',
    sport: 'B',
    market: 'h2h',
    odd: 2.0,
    pModel: 0.55,
    stake: 1.5,
    pnl: -1.5,
    status: 'RED',
    settledAt: now - 36e5,
  }));
  reviewAllAgents(st, { picks, tickets: [] }, picks, now);
  assert.equal(valor.bankCurrent, 82);
  assert.equal(valor.stats.reds, 12);
  assert.ok(valor.strategy.stakePct < initStake);
  assert.ok(valor.journal.length === 1);
});

test('multi-agente: forma recente e resultados ajustam EV e bloqueiam má série no conservador', () => {
  const now = Date.now();
  const future = new Date(now + 12 * 36e5).toISOString();
  const cands = [
    { key: 'cold:h2h:home:', eventId: 'cold', sport: 'F', league: 'EPL', home: 'Cold FC', away: 'Hot FC', commenceTime: future, market: 'h2h', side: 'home', odd: 1.55, pBase: 0.66, pModel: 0.66, ev: 0.023, refSource: 'Pinnacle', label: 'Cold FC' },
    { key: 'hot:h2h:home:', eventId: 'hot', sport: 'F', league: 'EPL', home: 'Form FC', away: 'Slump FC', commenceTime: future, market: 'h2h', side: 'home', odd: 1.55, pBase: 0.64, pModel: 0.64, ev: -0.008, refSource: 'Pinnacle', label: 'Form FC' },
  ];
  const ctx = {
    cold: { home: { form: 'LLLLL', avgF: 0.4, avgA: 2.2, injuries: [] }, away: { form: 'WWWWW', avgF: 2.4, avgA: 0.6, injuries: [] } },
    hot: { home: { form: 'WWWWW', avgF: 2.6, avgA: 0.6, injuries: [] }, away: { form: 'LLLLL', avgF: 0.5, avgA: 2.1, injuries: [] } },
  };
  const st = createEmptyAgentsState();
  const cons = st.agents.find((a) => a.id === 'conservador');
  const res = selectAgentPicks(cons, cands, new Set(), now, ctx);
  assert.equal(res.picks.length, 1);
  assert.equal(res.picks[0].eventId, 'hot');
  assert.ok(res.picks[0].ctxDelta > 0);
  assert.ok(res.picks[0].formNote && res.picks[0].formNote.includes('VVVVV'));
});

test('multi-agente: 6 pilares (remates à baliza, 3P%, defesa, casa/fora e impacto real de lesões)', () => {
  const now = Date.now();
  const future = new Date(now + 12 * 36e5).toISOString();
  // Estrela lesionada pesa muito mais que 2 suplentes
  const starCtx = {
    home: {
      form: 'WDWWW', splitRec: '7-1-0', rank: 2, avgF: 2.3, avgA: 0.7,
      stats: { sotF: 6.4, sotA: 2.4, poss: 61, csRate: 60 },
      injuryImpact: { score: 0.3, level: 'baixo', summary: '1 suplente fora' },
    },
    away: {
      form: 'LLDLL', splitRec: '1-1-6', rank: 16, avgF: 0.8, avgA: 2.0,
      stats: { sotF: 2.7, sotA: 6.1, poss: 42, csRate: 10 },
      injuryImpact: { score: 4.0, level: 'alto', summary: '2 baixas críticas' },
    },
  };
  const strongAdj = computeContextAdjustment({ sport: 'F', market: 'h2h', side: 'home', odd: 1.75, pModel: 0.56, ev: -0.02 }, starCtx);
  const weakAdj = computeContextAdjustment({ sport: 'F', market: 'h2h', side: 'away', odd: 4.0, pModel: 0.27, ev: 0.08 }, starCtx);
  assert.ok(strongAdj.fundScore >= 70);
  assert.ok(weakAdj.fundScore <= 30);
  assert.ok(strongAdj.scouting.reasons.some((r) => /Remates à baliza/i.test(r)));

  const bCtx = {
    home: { form: 'WWWLW', splitRec: '12-2', avgF: 118, avgA: 106, stats: { ppg: 118, oppg: 106, fgPct: 49.5, fg3Pct: 39.2, reb: 46, ast: 29, tov: 12, stl: 9, blk: 6 }, injuryImpact: { score: 0 } },
    away: { form: 'LLWLL', splitRec: '3-11', avgF: 104, avgA: 119, stats: { ppg: 104, oppg: 119, fgPct: 43.2, fg3Pct: 32.1, reb: 40, ast: 21, tov: 16, stl: 6, blk: 3 }, injuryImpact: { score: 2.8 } },
  };
  const bAdj = computeContextAdjustment({ sport: 'B', market: 'h2h', side: 'home', odd: 1.45, pModel: 0.68, ev: -0.014 }, bCtx);
  assert.ok(bAdj.fundScore >= 70);
  assert.ok(bAdj.scouting.reasons.some((r) => /3P%/i.test(r)));

  // Futebol agent deve recusar equipa sem fundamentos e com estrelas lesionadas mesmo com +EV bruto
  const st = createEmptyAgentsState();
  const fut = st.agents.find((a) => a.id === 'futebol');
  const blocked = selectAgentPicks(
    fut,
    [{ key: 'x:h2h:away:', eventId: 'ev1', sport: 'F', league: 'EPL', home: 'A', away: 'B', commenceTime: future, market: 'h2h', side: 'away', odd: 2.8, pBase: 0.39, pModel: 0.39, ev: 0.092, refSource: 'Pinnacle', label: 'B' }],
    new Set(),
    now,
    { ev1: starCtx }
  );
  assert.equal(blocked.picks.length, 0);
});

test('multi-agente: gestão dinâmica 5€–10€ e aprendizagem diária imediata', () => {
  const st = createEmptyAgentsState();
  const val = st.agents.find((a) => a.id === 'valor');
  const low = computeDynamicStake(val, { ev: 0.005, fundScore: 48, _w: 1 }, 100, false);
  const high = computeDynamicStake(val, { ev: 0.06, fundScore: 72, _w: 1.15 }, 100, false);
  assert.ok(low.stake >= 5 && low.stake <= 10, `expected 5..10 got ${low.stake}`);
  assert.ok(high.stake >= low.stake && high.stake <= 10, `expected high >= low <= 10 got ${high.stake}`);

  // Aprendizagem imediata após 1 aposta + preservação do diário no mesmo dia em execução calma
  const now = Date.now();
  const p1 = { id: 'p1', agentId: 'valor', sport: 'B', market: 'h2h', odd: 2.0, pModel: 0.55, fundScore: 66, stake: 7, pnl: 7, status: 'GREEN', settledAt: now };
  reviewAllAgents(st, { picks: [p1], tickets: [] }, [p1], now);
  assert.ok(val.strategy.weights['B|h2h|mid'] > 1, 'peso deve subir logo após GREEN');
  assert.equal(val.learning.highFund.n, 1);
  assert.equal(val.learning.totalUpdates, 1);
  // Segunda execução calma no mesmo dia não pode apagar a lição real!
  reviewAllAgents(st, { picks: [p1], tickets: [] }, [], now + 60000);
  assert.ok(val.journal[0].lessons.some((l) => /1 resolvidas agora/.test(l)));
});

test('histórico 7 dias das 5 combinadas: retenção e limites', () => {
  const now = Date.now();
  const old = { date: '2026-12-01', createdAt: now - 10 * 864e5, combos: [] };
  const recent = { date: '2026-12-23', createdAt: now - 2 * 864e5, combos: [] };
  const hist = pruneCombosHistory({ updatedAt: 0, days: [old, recent] }, now);
  assert.equal(hist.days.length, 1);
  assert.equal(hist.days[0].date, '2026-12-23');

  const future = new Date(now + 24 * 36e5).toISOString();
  const cands = [
    { key: '1', eventId: 'e1', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'A', away: 'B', commenceTime: future, threeWay: true, market: 'h2h', side: 'home', odd: 1.45, pModel: 0.71, ev: 0.03, conf: 80, refSource: 'Pinnacle', label: 'A' },
    { key: '2', eventId: 'e2', sport: 'B', sportKey: 'basketball_nba', league: 'NBA', home: 'C', away: 'D', commenceTime: future, threeWay: false, market: 'h2h', side: 'home', odd: 1.65, pModel: 0.63, ev: 0.04, conf: 80, refSource: 'Pinnacle', label: 'C' },
    { key: '3', eventId: 'e3', sport: 'B', sportKey: 'basketball_nba', league: 'NBA', home: 'E', away: 'F', commenceTime: future, threeWay: false, market: 'h2h', side: 'home', odd: 1.80, pModel: 0.58, ev: 0.044, conf: 78, refSource: 'Pinnacle', label: 'E' },
    { key: '4', eventId: 'e4', sport: 'T', sportKey: 'tennis_atp', league: 'ATP', home: 'G', away: 'H', commenceTime: future, threeWay: false, market: 'h2h', side: 'home', odd: 1.55, pModel: 0.66, ev: 0.023, conf: 75, refSource: 'Pinnacle', label: 'G' },
  ];
  const combos = buildDailyFiveCombos(cands, now);
  assert.ok(combos.length >= 3);
  assert.ok(combos.every((c) => c.odd <= 25 && c.pModel >= 0.04));
});

test('7.º pilar: H2H e fadiga Back-to-Back (NBA) ajustam fundamento', () => {
  const ctx = {
    h2h: { summary: 'Home leads 4-1', homeWins: 4, awayWins: 1, draws: 0, total: 5 },
    home: { form: 'WWLWW', restDays: 3, isB2B: false, injuryImpact: { score: 0 } },
    away: { form: 'WWLWW', restDays: 1, isB2B: true, injuryImpact: { score: 0 } },
  };
  const hAdj = computeContextAdjustment({ sport: 'B', market: 'h2h', side: 'home', odd: 1.8, pModel: 0.54, ev: -0.028 }, ctx);
  const aAdj = computeContextAdjustment({ sport: 'B', market: 'h2h', side: 'away', odd: 2.05, pModel: 0.46, ev: -0.057 }, ctx);
  assert.ok(hAdj.scouting.pillars.h2hRest > 0);
  assert.ok(aAdj.scouting.pillars.h2hRest < 0);
  assert.ok(hAdj.fundScore > aAdj.fundScore);
  assert.ok(hAdj.scouting.reasons.some((r) => /Back-to-Back/i.test(r)));
});

test('rastreador CLV por agente e estatísticas de fecho', () => {
  const now = Date.now();
  const st = createEmptyAgentsState();
  const val = st.agents.find((a) => a.id === 'valor');
  const sim = {
    model: { buckets: {} },
    picks: [{ id: 'c1', key: 'e1:h2h:home:', eventId: 'e1', agentId: 'valor', sport: 'B', market: 'h2h', side: 'home', odd: 2.10, pModel: 0.52, stake: 7, pnl: 7.7, status: 'GREEN', commenceTime: new Date(now + 36e5).toISOString(), settledAt: now }],
    tickets: [],
  };
  updateAgentClosingLines(sim, [], [{ key: 'e1:h2h:home:', eventId: 'e1', market: 'h2h', side: 'home', odd: 2.05, close: 1.90 }], now);
  assert.equal(sim.picks[0].closeOdd, 1.9);
  assert.ok(sim.picks[0].clv > 0.1);
  reviewAllAgents(st, sim, sim.picks, now);
  assert.equal(val.stats.clvCount, 1);
  assert.equal(val.stats.clvBeatRate, 1);
  assert.ok(val.stats.clvAvg > 0.1);
});

test('alertas Telegram: formata mensagens e ignora com segurança sem secrets', async () => {
  const st = createEmptyAgentsState();
  const { alerts, telegramText } = buildAlertMessages({
    settled: [{ id: 's1', agentId: 'conservador', label: 'Vencedor Boston', home: 'Boston', away: 'Miami', score: '112-104', status: 'GREEN', pnl: 4.5 }],
    newPicks: [{ id: 'p1', agentId: 'valor', label: 'Vencedor Lakers', home: 'Lakers', away: 'Sixers', odd: 1.75, stake: 9, fundScore: 74, stakeTier: 'alta', ev: 0.06, scouting: { reasons: ['FG%/3P%: 49%/39% vs 44%/33%'] } }],
    agentsState: st,
    contextMatches: { ev1: { home: { injuries: [{ name: 'Star Player', status: 'Out', impact: 'alto', statSummary: '25.0 pts · 34 min' }] }, away: { injuries: [] } } },
    events: [{ id: 'ev1', home_team: 'Team A', away_team: 'Team B' }],
  });
  assert.ok(alerts.length === 3);
  assert.ok(telegramText.includes('Alta convicção') || telegramText.includes('Vencedor Lakers'));
  const res = await sendTelegramAlert(telegramText, {});
  assert.equal(res.sent, false);
  assert.equal(res.reason, 'missing_secrets');
});

test('liquidação DC (1X/X2/12) e DNB', () => {
  assert.equal(g({ market: 'dc', side: 'dc1x' }, 2, 1), 'GREEN');
  assert.equal(g({ market: 'dc', side: 'dc1x' }, 1, 1), 'GREEN');
  assert.equal(g({ market: 'dc', side: 'dc1x' }, 0, 2), 'RED');
  assert.equal(g({ market: 'dc', side: 'dcx2' }, 1, 1), 'GREEN');
  assert.equal(g({ market: 'dc', side: 'dcx2' }, 0, 1), 'GREEN');
  assert.equal(g({ market: 'dc', side: 'dcx2' }, 2, 0), 'RED');
  assert.equal(g({ market: 'dc', side: 'dc12' }, 2, 1), 'GREEN');
  assert.equal(g({ market: 'dc', side: 'dc12' }, 1, 1), 'RED');
  assert.equal(g({ market: 'dnb', side: 'home' }, 2, 1), 'GREEN');
  assert.equal(g({ market: 'dnb', side: 'home' }, 1, 1), 'VOID');
  assert.equal(g({ market: 'dnb', side: 'home' }, 0, 1), 'RED');
  assert.equal(g({ market: 'dnb', side: 'away' }, 1, 2), 'GREEN');
  assert.equal(g({ market: 'dnb', side: 'away' }, 1, 1), 'VOID');
});

test('extractCandidateLegs gera DC (1X/X2) e DNB com odds dutching exatas e sem +EV artificial', () => {
  const future = new Date(Date.now() + 24 * 36e5).toISOString();
  // Odds justas (~100% overround): Home 2.00 (50%), Draw 4.00 (25%), Away 4.00 (25%)
  const events = [{
    id: 'fx1',
    sport_key: 'soccer_epl',
    sport_title: 'EPL',
    home_team: 'Home FC',
    away_team: 'Away FC',
    commence_time: future,
    bookmakers: [{
      key: 'pinnacle',
      title: 'Pinnacle',
      markets: [{
        key: 'h2h',
        outcomes: [
          { name: 'Home FC', price: 2.0 },
          { name: 'Draw', price: 4.0 },
          { name: 'Away FC', price: 4.0 },
        ],
      }],
    }],
  }];
  const legs = extractCandidateLegs(events, { buckets: {} });
  const dc1x = legs.find((l) => l.market === 'dc' && l.side === 'dc1x');
  const dcx2 = legs.find((l) => l.market === 'dc' && l.side === 'dcx2');
  const dnbH = legs.find((l) => l.market === 'dnb' && l.side === 'home');
  const dnbA = legs.find((l) => l.market === 'dnb' && l.side === 'away');
  assert.ok(dc1x && dcx2 && dnbH && dnbA, 'deve gerar 1X, X2, DNB1 e DNB2');
  // 1 / (1/2 + 1/4) = 1.33, P = 0.75
  assert.equal(dc1x.odd, 1.33);
  assert.ok(Math.abs(dc1x.pBase - 0.75) < 0.01);
  assert.ok(Math.abs(dc1x.ev) < 0.01, `EV 1X deve ser ~0, obtido ${dc1x.ev}`);
  // 1 / (1/4 + 1/4) = 2.00, P = 0.50
  assert.equal(dcx2.odd, 2.0);
  assert.ok(Math.abs(dcx2.pBase - 0.5) < 0.01);
  // 2.0 * (1 - 1/4) = 1.50, P = 0.5/0.75 = 0.6667
  assert.equal(dnbH.odd, 1.5);
  assert.ok(Math.abs(dnbH.pBase - 2 / 3) < 0.01);
  assert.ok(Math.abs(dnbH.ev) < 0.01);
  assert.equal(dc1x.refSource, 'Pinnacle');
  assert.equal(dc1x.threeWay, false);
});

test('multi-agente: DC (1X/X2) e DNB ajustam contexto, escolhem 1 pick/evento e aprendem por segmento', () => {
  const now = Date.now();
  const future = new Date(now + 12 * 36e5).toISOString();
  const ctx = {
    evdc: {
      home: { form: 'WDWWW', avgF: 2.0, avgA: 0.8, stats: { sotF: 5.8, sotA: 2.8, csRate: 50 }, injuryImpact: { score: 0 } },
      away: { form: 'LLDLL', avgF: 0.8, avgA: 1.9, stats: { sotF: 2.9, sotA: 5.5, csRate: 10 }, injuryImpact: { score: 1.5 } },
    },
  };
  const dc1xAdj = computeContextAdjustment({ sport: 'F', market: 'dc', side: 'dc1x', odd: 1.35, pModel: 0.74, ev: -0.001 }, ctx.evdc);
  const h2hAdj = computeContextAdjustment({ sport: 'F', market: 'h2h', side: 'home', odd: 1.85, pModel: 0.54, ev: -0.001 }, ctx.evdc);
  const dnbAdj = computeContextAdjustment({ sport: 'F', market: 'dnb', side: 'home', odd: 1.48, pModel: 0.67, ev: -0.008 }, ctx.evdc);
  assert.ok(dc1xAdj.delta > 0 && dnbAdj.delta > 0);
  assert.ok(dc1xAdj.delta < h2hAdj.delta, 'DC deve amortecer o delta direcional');
  assert.ok(dnbAdj.delta < h2hAdj.delta, 'DNB deve amortecer ligeiramente o delta direcional');
  assert.equal(dc1xAdj.fundScore, h2hAdj.fundScore, 'fundScore deve refletir o mesmo rawDelta');

  const cands = [
    { key: 'evdc:dc:dc1x:', eventId: 'evdc', sport: 'F', league: 'EPL', home: 'A', away: 'B', commenceTime: future, threeWay: false, market: 'dc', side: 'dc1x', odd: 1.36, pBase: 0.73, pModel: 0.73, ev: -0.007, refSource: 'Pinnacle', label: 'Dupla Hipótese A ou Empate (1X)' },
    { key: 'evdc:dnb:home:', eventId: 'evdc', sport: 'F', league: 'EPL', home: 'A', away: 'B', commenceTime: future, threeWay: false, market: 'dnb', side: 'home', odd: 1.52, pBase: 0.66, pModel: 0.66, ev: 0.003, refSource: 'Pinnacle', label: 'DNB A (Empate Anula)' },
    { key: 'evdc:h2h:home:', eventId: 'evdc', sport: 'F', league: 'EPL', home: 'A', away: 'B', commenceTime: future, threeWay: true, market: 'h2h', side: 'home', odd: 2.05, pBase: 0.49, pModel: 0.49, ev: 0.004, refSource: 'Pinnacle', label: 'Vencedor A' },
  ];
  const st = createEmptyAgentsState();
  const cons = st.agents.find((a) => a.id === 'conservador');
  const res = selectAgentPicks(cons, cands, new Set(), now, ctx);
  assert.equal(res.picks.length, 1, 'apenas 1 pick por evento');
  assert.ok(['dc', 'dnb'].includes(res.picks[0].market));

  // Aprendizagem cria pesos separados para F|dc|... e F|dnb|...
  const settled = [
    { ...res.picks[0], market: 'dc', side: 'dc1x', odd: 1.36, stake: 8, pnl: 2.88, status: 'GREEN', settledAt: now },
    { ...res.picks[0], id: 'p_dnb', market: 'dnb', side: 'home', odd: 1.60, stake: 7, pnl: -7, status: 'RED', settledAt: now },
  ];
  reviewAllAgents(st, { picks: settled, tickets: [] }, settled, now);
  assert.ok(cons.strategy.weights['F|dc|fav'] > 1);
  assert.ok(cons.strategy.weights['F|dnb|mid'] < 1);
});

test('cérebro IA: gradiente L2 nos pilares, shadow learning deduplicado, spreads NBA e mérito', () => {
  const now = Date.now();
  const future = new Date(now + 12 * 36e5).toISOString();
  const st = createEmptyAgentsState();
  const bk = st.agents.find((a) => a.id === 'basket');
  const startOff = bk.brain.pillarWeights.off;

  const pWin = {
    id: 'bk_g1', agentId: 'basket', sport: 'B', league: 'NBA', market: 'h2h', side: 'home',
    home: 'Boston', away: 'Miami', odd: 1.65, pBase: 0.58, pModel: 0.62, fundScore: 68,
    stake: 8, pnl: 5.2, status: 'GREEN', settledAt: now,
    scouting: { pillars: { form: 0.01, off: 0.03, def: 0.02, home: 0.01, inj: 0, h2hRest: 0.02 }, reasons: ['3P%: 40% vs 33%'] },
  };
  const pLoss = {
    id: 'bk_r1', agentId: 'basket', sport: 'B', league: 'NBA', market: 'h2h', side: 'home',
    home: 'Lakers', away: 'Suns', odd: 1.60, pBase: 0.58, pModel: 0.62, fundScore: 64,
    stake: 8, pnl: -8, status: 'RED', settledAt: now,
    scouting: { pillars: { form: 0.02, off: -0.02, def: 0, home: 0, inj: 0, h2hRest: 0 }, reasons: ['Forma U5'] },
  };
  const shadow = [
    { key: 'nba_s1:h2h:home:', sport: 'B', league: 'NBA', market: 'h2h', side: 'home', odd: 1.7, pBase: 0.56, pModel: 0.56, ev: -0.04, status: 'GREEN' },
    { key: 'epl_s1:h2h:home:', sport: 'F', league: 'EPL', market: 'h2h', side: 'home', odd: 1.8, pBase: 0.54, pModel: 0.54, ev: -0.02, status: 'GREEN' },
  ];
  reviewAllAgents(st, { picks: [pWin, pLoss], tickets: [] }, [pWin, pLoss], now, { shadow });
  assert.ok(bk.brain.pillarWeights.off > startOff, 'gradiente deve reforçar off após GREEN com off+ e RED com off-');
  assert.equal(bk.brain.ownEvalCount, 2);
  assert.equal(bk.brain.shadowEvalCount, 1, 'Basket só observa shadow de Basquetebol');
  assert.equal(bk.bankCurrent, 97.2, 'shadow learning nunca mexe na banca');
  assert.ok(bk.brain.episodicMemory.length >= 1, 'RED inesperado ou GREEN forte cria memória episódica');

  // Reexecutar não duplica treino (deduplicado via trainedIds)
  reviewAllAgents(st, { picks: [pWin, pLoss], tickets: [] }, [], now + 5000, { shadow });
  assert.equal(bk.brain.ownEvalCount, 2);
  assert.equal(bk.brain.shadowEvalCount, 1);

  // NBA spreads extraídos automaticamente
  const nbaEv = [{
    id: 'nba1', sport_key: 'basketball_nba', sport_title: 'NBA', home_team: 'Boston Celtics', away_team: 'Miami Heat', commence_time: future,
    bookmakers: [{ key: 'pinnacle', title: 'Pinnacle', markets: [
      { key: 'h2h', outcomes: [{ name: 'Boston Celtics', price: 1.45 }, { name: 'Miami Heat', price: 2.95 }] },
      { key: 'spreads', outcomes: [{ name: 'Boston Celtics', price: 1.91, point: -5.5 }, { name: 'Miami Heat', price: 1.91, point: 5.5 }] },
    ] }],
  }];
  const cands = extractCandidateLegs(nbaEv, { buckets: {} });
  assert.ok(cands.some((c) => c.market === 'spreads' && c.line === -5.5));
  const merit = computeAgentMerit(bk);
  assert.ok(merit >= 0.75 && merit <= 1.50);
});

test('contexto futebol: sgTeamMatch sem colisões, ordem mais recente, score de derrotas e estrela lesionada', () => {
  // Colisões perigosas bloqueadas
  assert.ok(!sgTeamMatch('Manchester United', 'Manchester City'));
  assert.ok(!sgTeamMatch('Manchester United', 'West Ham United'));
  assert.ok(!sgTeamMatch('Hull City', 'Manchester City'));
  assert.ok(!sgTeamMatch('Sheffield United', 'Manchester United'));
  // Matches reais permitidos
  assert.ok(sgTeamMatch('Tottenham Hotspur', 'Tottenham'));
  assert.ok(sgTeamMatch('Man Utd', 'Manchester United'));
  assert.ok(sgTeamMatch('Man City', 'Manchester City'));
  assert.ok(sgTeamMatch('Arsenal', 'Arsenal'));

  // Ordenação decrescente (mais recente primeiro)
  const sorted = sortLastFiveNewest([
    { id: 'old', gameDate: '2026-12-02T20:00Z' },
    { id: 'new', gameDate: '2026-12-20T16:30Z' },
    { id: 'mid', gameDate: '2026-12-09T20:00Z' },
  ]);
  assert.deepEqual(sorted.map((x) => x.id), ['new', 'mid', 'old']);

  // Normalização de score em derrota (ex.: 4-2 com L -> 2-4 na perspetiva da equipa)
  assert.deepEqual(normalizeMatchScore({ gameResult: 'L', score: '4-2' }), { myG: 2, opG: 4, score: '2-4', gr: 'L' });
  assert.deepEqual(normalizeMatchScore({ gameResult: 'W', score: '3-2' }), { myG: 3, opG: 2, score: '3-2', gr: 'W' });

  // Estrela lesionada (ex.: Bukayo Saka 7j · 3G / 596 min) deve ser impacto alto e escalado por %!
  const saka = classifySoccerInjury({ gp: 7, goals: 3, assists: 0, minutes: 596, pos: 'F', status: 'Out' });
  assert.equal(saka.impact, 'alto');
  assert.equal(saka.role, 'Estrela / Titular-chave');
  assert.ok(saka.impactPts >= 2.4 && saka.impactPts <= 3.8, `impactPts esperado entre 2.4 e 3.8, obteve ${saka.impactPts}`);
  assert.ok(saka.teamSharePct >= 16, `Saka teamSharePct esperado >= 16%, obteve ${saka.teamSharePct}%`);
  const imp = summarizeInjuryImpact([{ name: 'Bukayo Saka', status: 'Out', statSummary: '596 min · 3G · 0A', ...saka }]);
  assert.equal(imp.level, 'alto', '1 estrela OUT deve ter impacto alto');

  // Merge de diário no mesmo dia não deve duplicar linhas dinâmicas (Calibração / Brier IA / CLV médio)
  const now = Date.now();
  const st = createEmptyAgentsState();
  const ag = st.agents[0];
  reviewAllAgents(st, { picks: [], tickets: [] }, [], now);
  reviewAllAgents(st, { picks: [], tickets: [] }, [], now + 60000);
  const dynCnt = ag.journal[0].lessons.filter((l) => /apostas resolvidas nos últimos 30 dias/i.test(l)).length;
  assert.equal(dynCnt, 1, 'não deve duplicar linhas dinâmicas no mesmo dia');
});

test('splits reais da época inteira (schedule) e standings ESPN', () => {
  const sched = {
    events: [
      { competitions: [{ status: { type: { completed: true } }, competitors: [{ id: '1', homeAway: 'home', score: { value: 2 } }, { id: '2', homeAway: 'away', score: { value: 0 } }] }] },
      { competitions: [{ status: { type: { completed: true } }, competitors: [{ id: '1', homeAway: 'home', score: { value: 1 } }, { id: '3', homeAway: 'away', score: { value: 1 } }] }] },
      { competitions: [{ status: { type: { completed: true } }, competitors: [{ id: '1', homeAway: 'away', score: { value: 3 } }, { id: '4', homeAway: 'home', score: { value: 1 } }] }] },
      { competitions: [{ status: { type: { completed: true } }, competitors: [{ id: '1', homeAway: 'away', score: { value: 0 } }, { id: '5', homeAway: 'home', score: { value: 2 } }] }] },
    ],
  };
  assert.deepEqual(computeSeasonSplitsFromSchedule(sched, '1'), { homeSplit: '1-1-0', awaySplit: '1-0-1' });
  const rows = extractStandingsEntries({
    children: [{ standings: { entries: [{ team: { displayName: 'Arsenal' }, stats: [{ name: 'rank', value: 1 }, { name: 'points', value: 37 }, { name: 'wins', value: 11 }, { name: 'ties', value: 4 }, { name: 'losses', value: 1 }, { name: 'overall', displayValue: '11-4-1' }] }] } }],
  }, false);
  assert.equal(rows[0].team, 'Arsenal');
  assert.equal(rows[0].pts, 37);
  assert.equal(rows[0].overall, '11-4-1');
});

test('ESPN_MAP cobre Champions League e Europa League', () => {
  assert.deepEqual(ESPN_MAP.soccer_uefa_champs_league, ['soccer/uefa.champions']);
  assert.deepEqual(ESPN_MAP.soccer_uefa_europa_league, ['soccer/uefa.europa']);
});

test('novos mercados: liquidação de BTTS, Golos de Equipa, Cantos, Cartões e Remates', () => {
  assert.equal(g({ market: 'btts', side: 'yes' }, 2, 1), 'GREEN');
  assert.equal(g({ market: 'btts', side: 'yes' }, 2, 0), 'RED');
  assert.equal(g({ market: 'btts', side: 'no' }, 1, 0), 'GREEN');
  assert.equal(g({ market: 'btts', side: 'no' }, 1, 1), 'RED');
  assert.equal(g({ market: 'team_totals', side: 'home_over', line: 1.5 }, 2, 0), 'GREEN');
  assert.equal(g({ market: 'team_totals', side: 'home_over', line: 1.5 }, 1, 3), 'RED');
  assert.equal(g({ market: 'team_totals', side: 'away_over', line: 1.5 }, 0, 2), 'GREEN');
  assert.equal(g({ market: 'team_totals', side: 'away_over', line: 2 }, 0, 2), 'VOID');

  // Sem boxscore stats -> null (nunca inventa)
  assert.equal(g({ market: 'corners', side: 'over', line: 9.5 }, 2, 1, null), null);
  assert.equal(g({ market: 'cards', side: 'over', line: 3.5 }, 2, 1, null), null);
  assert.equal(g({ market: 'sot', side: 'over', line: 7.5 }, 2, 1, null), null);

  // Com boxscore stats oficiais ESPN
  const stats = { cornersTotal: 11, cardsTotal: 4, sotTotal: 8 };
  assert.equal(g({ market: 'corners', side: 'over', line: 9.5 }, 2, 1, stats), 'GREEN');
  assert.equal(g({ market: 'corners', side: 'under', line: 9.5 }, 2, 1, stats), 'RED');
  assert.equal(g({ market: 'corners', side: 'over', line: 11 }, 2, 1, stats), 'VOID');
  assert.equal(g({ market: 'cards', side: 'over', line: 3.5 }, 2, 1, stats), 'GREEN');
  assert.equal(g({ market: 'cards', side: 'over', line: 4.5 }, 2, 1, stats), 'RED');
  assert.equal(g({ market: 'sot', side: 'over', line: 7.5 }, 2, 1, stats), 'GREEN');
  assert.equal(g({ market: 'sot', side: 'under', line: 8.5 }, 2, 1, stats), 'GREEN');
});

test('extractCandidateLegs e agentes exploram Cantos, Cartões, Remates, BTTS e Golos de Equipa', () => {
  const future = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  const events = [
    {
      id: 'f1', sport_key: 'soccer_epl', sport_title: 'EPL', home_team: 'Arsenal', away_team: 'Brighton', commence_time: future,
      bookmakers: [{
        key: 'pinnacle', title: 'Pinnacle', markets: [
          { key: 'h2h', outcomes: [{ name: 'Arsenal', price: 1.55 }, { name: 'Draw', price: 4.20 }, { name: 'Brighton', price: 5.80 }] },
          { key: 'totals', outcomes: [{ name: 'Over', price: 1.72, point: 2.5 }, { name: 'Under', price: 2.18, point: 2.5 }] },
        ],
      }],
    },
    {
      id: 'f2', sport_key: 'soccer_spain_la_liga', sport_title: 'La Liga', home_team: 'Sevilla', away_team: 'Getafe', commence_time: future,
      bookmakers: [{
        key: 'pinnacle', title: 'Pinnacle', markets: [
          { key: 'h2h', outcomes: [{ name: 'Sevilla', price: 2.05 }, { name: 'Draw', price: 3.25 }, { name: 'Getafe', price: 3.85 }] },
          { key: 'totals', outcomes: [{ name: 'Over', price: 2.15, point: 2.5 }, { name: 'Under', price: 1.74, point: 2.5 }] },
        ],
      }],
    },
  ];
  const ctx = {
    f1: {
      home: { avgF: 2.4, avgA: 0.9, form: 'WWWWW', stats: { sample: 3, corners: 7.5, cornersA: 4.5, cardsF: 1.5, cardsA: 2.0, sotF: 6.8, sotA: 3.5, bttsRate: 60, csRate: 40, shotsF: 16.5, foulsF: 9.0 } },
      away: { avgF: 1.5, avgA: 1.6, form: 'WDLWW', stats: { sample: 3, corners: 6.2, cornersA: 5.8, cardsF: 2.0, cardsA: 2.0, sotF: 5.2, sotA: 4.5, bttsRate: 80, csRate: 20, shotsF: 13.0, foulsF: 10.0 } },
    },
    f2: {
      home: { avgF: 1.2, avgA: 1.1, form: 'DWLDW', stats: { sample: 3, corners: 4.5, cornersA: 4.0, cardsF: 3.2, cardsA: 2.8, sotF: 3.8, sotA: 3.2, bttsRate: 40, csRate: 40, shotsF: 10.0, foulsF: 14.5 } },
      away: { avgF: 0.9, avgA: 1.2, form: 'LLDWL', stats: { sample: 3, corners: 3.8, cornersA: 4.2, cardsF: 3.5, cardsA: 3.0, sotF: 2.9, sotA: 3.6, bttsRate: 20, csRate: 20, shotsF: 9.0, foulsF: 15.0 } },
    },
  };

  const cands = extractCandidateLegs(events, { buckets: {} }, ctx);
  for (const mk of ['btts', 'team_totals', 'corners', 'cards', 'sot']) {
    assert.ok(cands.some((c) => c.market === mk), `deve gerar mercado ${mk}`);
  }

  const st = createEmptyAgentsState();
  const fut = st.agents.find((a) => a.id === 'futebol');
  const { picks } = selectAgentPicks(fut, cands, new Set(), Date.now(), ctx, {}, { onlySpecialMarkets: true, maxPicks: 2 });
  assert.ok(picks.length >= 1, 'Especialista Futebol deve selecionar pelo menos 1 pick em mercados especiais');
  assert.ok(picks.every((p) => ['corners', 'cards', 'sot', 'btts', 'team_totals'].includes(p.market)));
  assert.equal(new Set(picks.map((p) => p.market)).size, picks.length, 'deve diversificar entre mercados diferentes');
});

test('escala proporcional à banca: tiers, stakes sem teto de 10€, volume de valor e exposição', () => {
  const st = createEmptyAgentsState();
  const val = st.agents.find((a) => a.id === 'valor');
  const comb = st.agents.find((a) => a.id === 'combinadas');

  // Tiers corretos conforme rácio bankCurrent / bankStart (100€)
  assert.equal(computeBankrollScale(val, 60, false).tierCode, 'defensivo');
  assert.equal(computeBankrollScale(val, 85, false).tierCode, 'defensivo');
  assert.equal(computeBankrollScale(val, 100, false).tierCode, 'base');
  assert.equal(computeBankrollScale(val, 121, false).tierCode, 'expansao');
  assert.equal(computeBankrollScale(val, 155, false).tierCode, 'aceleracao');
  assert.equal(computeBankrollScale(val, 220, false).tierCode, 'alta');
  assert.equal(computeBankrollScale(val, 400, false).tierCode, 'alta');

  // Stakes estritamente crescentes e SEM teto fixo de 10€
  const cand = { ev: 0.055, fundScore: 70, _w: 1.1 };
  const s60 = computeDynamicStake({ ...val, bankCurrent: 60 }, cand, 60, false).stake;
  const s100 = computeDynamicStake({ ...val, bankCurrent: 100 }, cand, 100, false).stake;
  const s121 = computeDynamicStake({ ...val, bankCurrent: 121 }, cand, 121, false).stake;
  const s155 = computeDynamicStake({ ...val, bankCurrent: 155 }, cand, 155, false).stake;
  const s220 = computeDynamicStake({ ...val, bankCurrent: 220 }, cand, 220, false).stake;
  const s400 = computeDynamicStake({ ...val, bankCurrent: 400 }, cand, 400, false).stake;
  assert.ok(s60 < s100 && s100 < s121 && s121 < s155 && s155 < s220 && s220 < s400, `stakes devem subir com a banca: ${s60}, ${s100}, ${s121}, ${s155}, ${s220}, ${s400}`);
  assert.ok(s220 > 15, `banca 220€ deve apostar >15€, obteve ${s220}`);
  assert.ok(s400 > 30, `banca 400€ deve apostar >30€, obteve ${s400}`);

  // selectAgentPicks desbloqueia mais apostas de alto valor e respeita maxDailyExposure
  const future = new Date(Date.now() + 24 * 36e5).toISOString();
  const mkts = ['h2h', 'totals', 'dc', 'dnb', 'btts', 'corners', 'cards', 'sot', 'team_totals', 'h2h'];
  const cands = Array.from({ length: 10 }, (_, i) => ({
    key: `sc${i}:m:home:`, eventId: `sc${i}`, sport: 'F', league: 'EPL',
    home: `TeamH${i}`, away: `TeamA${i}`, commenceTime: future, threeWay: false,
    market: mkts[i], side: 'home', odd: 1.85, pBase: 0.56, pModel: 0.58, ev: 0.07,
    refSource: 'Pinnacle', label: `Pick ${i}`,
  }));
  const ctx = Object.fromEntries(cands.map((c) => [c.eventId, {
    home: { form: 'WDWWW', avgF: 2.0, avgA: 0.9, stats: { sotF: 6.0, sotA: 3.0, csRate: 45 }, injuryImpact: { score: 0 } },
    away: { form: 'LLDLL', avgF: 0.9, avgA: 1.9, stats: { sotF: 3.0, sotA: 5.5, csRate: 15 }, injuryImpact: { score: 1.5 } },
  }]));

  const poorVal = { ...val, bankCurrent: 85 };
  const richVal = { ...val, bankCurrent: 200 };
  const rPoor = selectAgentPicks(poorVal, cands, new Set(), Date.now(), ctx);
  const rRich = selectAgentPicks(richVal, cands, new Set(), Date.now(), ctx);
  assert.ok(rRich.picks.length > rPoor.picks.length, `rico (${rRich.picks.length}) deve abrir mais apostas que defensivo (${rPoor.picks.length})`);
  const sumPoor = rPoor.picks.reduce((a, p) => a + p.stake, 0);
  const sumRich = rRich.picks.reduce((a, p) => a + p.stake, 0);
  assert.ok(sumRich > sumPoor, `exposição rica (${sumRich}) > defensiva (${sumPoor})`);
  assert.ok(sumPoor <= computeBankrollScale(poorVal, 85, false).maxDailyExposure + 0.01);
  assert.ok(sumRich <= computeBankrollScale(richVal, 200, false).maxDailyExposure + 0.01);

  // Combinadas também desbloqueiam slots extra quando a banca cresce
  const poorComb = { ...comb, bankCurrent: 85 };
  const richComb = { ...comb, bankCurrent: 220 };
  const cPoor = selectAgentPicks(poorComb, cands, new Set(), Date.now(), ctx);
  const cRich = selectAgentPicks(richComb, cands, new Set(), Date.now(), ctx);
  assert.ok(cRich.tickets.length > cPoor.tickets.length, `combinadas rico (${cRich.tickets.length}) > defensivo (${cPoor.tickets.length})`);
  const cSumRich = cRich.tickets.reduce((a, t) => a + t.stake, 0);
  assert.ok(cSumRich <= computeBankrollScale(richComb, 220, true).maxDailyExposure + 0.01);

  // Acentuação correta em stakeReason ("Convicção média", nunca "Convicção media")
  const medStake = computeDynamicStake({ ...val, bankCurrent: 100 }, { ev: 0.02, fundScore: 55, _w: 1 }, 100, false);
  assert.ok(!/Convicção media\b/.test(medStake.stakeReason), `sem acento em: ${medStake.stakeReason}`);
});

test('ouro & dobradinha diários: seleção hoje/amanhã e alertas Telegram (nova + GREEN/RED)', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const soon = new Date(now + 4 * 36e5).toISOString();
  const tomorrow = new Date(now + 26 * 36e5).toISOString();
  const tooFar = new Date(now + 72 * 36e5).toISOString();
  const st = createEmptyAgentsState();

  const cands = [
    { key: 'g1:h2h:home:', eventId: 'g1', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'Arsenal', away: 'Brighton', commenceTime: soon, threeWay: true, market: 'h2h', side: 'home', odd: 1.45, pBase: 0.67, pModel: 0.72, ev: 0.044, conf: 82, refSource: 'Pinnacle', label: 'Vencedor Arsenal' },
    { key: 'g2:h2h:home:', eventId: 'g2', sport: 'B', sportKey: 'basketball_nba', league: 'NBA', home: 'Celtics', away: 'Heat', commenceTime: tomorrow, threeWay: false, market: 'h2h', side: 'home', odd: 1.40, pBase: 0.70, pModel: 0.73, ev: 0.022, conf: 80, refSource: 'Pinnacle', label: 'Vencedor Celtics' },
    { key: 'g3:h2h:home:', eventId: 'g3', sport: 'F', sportKey: 'soccer_spain_la_liga', league: 'La Liga', home: 'Real', away: 'Getafe', commenceTime: tooFar, threeWay: true, market: 'h2h', side: 'home', odd: 1.30, pBase: 0.80, pModel: 0.88, ev: 0.144, conf: 90, refSource: 'Pinnacle', label: 'Vencedor Real' },
  ];
  const ctx = {
    g1: { home: { form: 'WWWWW', avgF: 2.2, avgA: 0.7, injuryImpact: { score: 0 } }, away: { form: 'LLDLL', avgF: 0.8, avgA: 1.9, injuryImpact: { score: 2.0 } } },
    g2: { home: { form: 'WWWWL', avgF: 118, avgA: 106, injuryImpact: { score: 0 } }, away: { form: 'LLWLL', avgF: 105, avgA: 116, injuryImpact: { score: 1.8 } } },
  };
  const gold = buildDailyGoldPicks(cands, st, ctx, now);
  assert.ok(gold.ouro, 'deve selecionar Aposta de Ouro');
  assert.ok(gold.dobradinha, 'deve selecionar Dobradinha de Ouro');
  assert.notEqual(gold.ouro.eventId, 'g3', 'não deve incluir jogos >48h');
  assert.equal(gold.dobradinha.legs.length, 2);
  assert.notEqual(gold.dobradinha.legs[0].eventId, gold.dobradinha.legs[1].eventId);
  assert.ok(gold.dobradinha.odd >= 1.80 && gold.dobradinha.odd <= 2.40, `odd dobradinha esperada ~2.00, obtida ${gold.dobradinha.odd}`);

  const { alerts: newAlerts, telegramText: newTg } = buildAlertMessages({ goldNew: gold, agentsState: st, now });
  assert.equal(newAlerts.length, 2);
  assert.ok(newAlerts[0].title.includes('Aposta de Ouro'));
  assert.ok(newAlerts[1].title.includes('Dobradinha de Ouro'));
  assert.ok(/aposta de ouro/i.test(newTg) && /dobradinha de ouro/i.test(newTg));

  const ouroWin = { ...gold.ouro, status: 'GREEN', score: '2 - 0', pnl: +(gold.ouro.stake * (gold.ouro.odd - 1)).toFixed(2) };
  const dobLoss = { ...gold.dobradinha, status: 'RED', pnl: -gold.dobradinha.stake, legs: [{ ...gold.dobradinha.legs[0], status: 'GREEN', score: '2 - 0' }, { ...gold.dobradinha.legs[1], status: 'RED', score: '98 - 104' }] };
  const { alerts: setAlerts, telegramText: setTg } = buildAlertMessages({ goldSettled: [ouroWin, dobLoss], agentsState: st, now });
  assert.equal(setAlerts.length, 2);
  assert.ok(setAlerts[0].title.includes('GREEN'));
  assert.ok(setAlerts[1].title.includes('RED'));
  assert.ok(setTg.includes('2 - 0') && setTg.includes('98 - 104'));
});

test('lançamento JIT pré-jogo por agente: espera pela janela ≤3h, cooldown 16h e alertas agrupados', () => {
  const t0 = Date.now() + 2 * 36e5;
  const fStart = new Date(t0 + 2 * 36e5).toISOString();  // futebol daqui a 2h (dentro da janela)
  const bStart = new Date(t0 + 11 * 36e5).toISOString(); // basket daqui a 11h (fora da janela)
  const events = [
    {
      id: 'jit_f1', sport_key: 'soccer_epl', sport_title: 'EPL',
      home_team: 'Arsenal', away_team: 'Brighton', commence_time: fStart,
      bookmakers: [{ key: 'pinnacle', title: 'Pinnacle', markets: [
        { key: 'h2h', outcomes: [{ name: 'Arsenal', price: 1.55 }, { name: 'Draw', price: 4.10 }, { name: 'Brighton', price: 5.80 }] },
      ] }],
    },
    {
      id: 'jit_b1', sport_key: 'basketball_nba', sport_title: 'NBA',
      home_team: 'Boston Celtics', away_team: 'Miami Heat', commence_time: bStart,
      bookmakers: [{ key: 'pinnacle', title: 'Pinnacle', markets: [
        { key: 'h2h', outcomes: [{ name: 'Boston Celtics', price: 1.50 }, { name: 'Miami Heat', price: 2.75 }] },
      ] }],
    },
  ];
  const ctx = {
    jit_f1: { home: { form: 'WWWWW', avgF: 2.2, avgA: 0.7, injuryImpact: { score: 0 } }, away: { form: 'LLDLL', avgF: 0.8, avgA: 1.9, injuryImpact: { score: 1.8 } } },
    jit_b1: { home: { form: 'WWWWL', avgF: 118, avgA: 106, injuryImpact: { score: 0 } }, away: { form: 'LLWLL', avgF: 105, avgA: 116, injuryImpact: { score: 1.5 } } },
  };
  const st = createEmptyAgentsState();
  const sim = { model: { buckets: {} }, picks: [], tickets: [] };
  const fut = st.agents.find((a) => a.id === 'futebol');
  const bk = st.agents.find((a) => a.id === 'basket');

  assert.equal(getAgentLaunchStatus(fut, sim, events, t0).due, true);
  assert.equal(getAgentLaunchStatus(bk, sim, events, t0).due, false);
  assert.equal(getAgentLaunchStatus(bk, sim, events, t0).reason, 'waiting_window');

  const r1 = addDailySimulations(sim, st, events, ctx, [], t0, { jitOnly: true, onlyAgentIds: new Set(['futebol', 'basket']) });
  assert.ok(r1.newPicks.some((p) => p.agentId === 'futebol'), 'futebol deve lançar pré-jogo');
  assert.ok(!r1.newPicks.some((p) => p.agentId === 'basket'), 'basket NÃO deve lançar 11h antes');

  // Avança para 1h45m antes do tip-off da NBA (21:15 UTC)
  const tBasket = Date.parse(bStart) - (1.75 * 36e5);
  assert.equal(getAgentLaunchStatus(bk, sim, events, tBasket).due, true);
  const r2 = addDailySimulations(sim, st, events, ctx, [], tBasket, { jitOnly: true, onlyAgentIds: new Set(['basket']) });
  assert.ok(r2.newPicks.some((p) => p.agentId === 'basket'), 'basket deve lançar ≤3h antes do 1.º jogo');

  // Cooldown 16h evita duplo lançamento após a meia-noite UTC
  const tAfterMidnight = tBasket + 2 * 36e5;
  assert.equal(getAgentLaunchStatus(bk, sim, events, tAfterMidnight).reason, 'cooldown');

  // Alertas agrupados incluem TODAS as picks do agente (mesmo sem convicção alta)
  const { alerts: batchAlerts } = buildAlertMessages({
    newPicks: [
      { id: 'm1', agentId: 'basket', label: 'Vencedor Celtics', home: 'Celtics', away: 'Heat', odd: 1.50, stake: 6, fundScore: 54, stakeTier: 'moderada', ev: 0.005 },
      { id: 'm2', agentId: 'basket', label: 'Mais de 218.5 pts', home: 'Lakers', away: 'Suns', odd: 1.90, stake: 5, fundScore: 56, stakeTier: 'moderada', ev: 0.01 },
    ],
    agentsState: st,
    now: tBasket,
  });
  assert.equal(batchAlerts.length, 1);
  assert.ok(batchAlerts[0].title.includes('Previsões de Hoje (2'));
  assert.ok(batchAlerts[0].body.includes('Vencedor Celtics') && batchAlerts[0].body.includes('Mais de 218.5 pts'));
});

test('mensagens Telegram limpas: 1 mensagem por agente, destaque 👉 e sem texto de scouting pesado', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const st = createEmptyAgentsState();
  const { alerts } = buildAlertMessages({
    goldNew: {
      ouro: { id: 'o1', date: '2026-12-27', sport: 'F', home: 'KV Mechelen', away: 'Zulte-Waregem', label: 'DNB Zulte-Waregem (Empate Anula)', odd: 1.73, pModel: 0.64, fundScore: 92, commenceTime: '2026-12-27T18:15:00Z' },
      dobradinha: { id: 'd1', date: '2026-12-27', odd: 2.35, pModel: 0.52, avgFund: 76, legs: [{ home: 'Crystal Palace', away: 'Arsenal', label: 'Vencedor Arsenal', odd: 1.46, commenceTime: '2026-12-27T19:00:00Z' }, { home: 'FC Porto', away: 'Nacional', label: 'Mais de 3.5 cartões', odd: 1.61, commenceTime: '2026-12-28T20:45:00Z' }] },
    },
    newPicks: [
      { id: 'f1', agentId: 'futebol', home: 'Wrexham', away: 'Blackburn', label: 'Dupla Hipótese Wrexham ou Empate (1X)', odd: 1.26, stake: 9, fundScore: 92, commenceTime: '2026-12-27T18:00:00Z', scouting: { reasons: ['Forma U5: VDVEV vs DDEDV'] } },
      { id: 'b1', agentId: 'basket', home: 'Celtics', away: 'Heat', label: 'Vencedor Celtics', odd: 1.50, stake: 6, fundScore: 80, commenceTime: '2026-12-27T23:00:00Z', scouting: { reasons: ['FG%/3P%: 49%'] } },
    ],
    settled: [
      { id: 's1', agentId: 'futebol', label: 'Vencedor Arsenal', odd: 1.5, pnl: 5, status: 'GREEN', score: '2 - 0' },
    ],
    agentsState: st,
    now,
  });
  const msgs = buildTelegramMessages(alerts);
  assert.equal(msgs.length, 4, '1 ouro/dobradinha + 1 futebol + 1 basket + 1 resultados');
  assert.ok(msgs[0].includes('APOSTA DE OURO') && msgs[0].includes('DOBRADINHA DE OURO') && msgs[0].includes('━━━━━━━━━━━━━━'));
  assert.ok(msgs[1].includes('👉 <b>') && !msgs[1].includes('Forma U5') && !msgs[1].includes('Fund.'));
  assert.ok(msgs[2].includes('ESPECIALISTA BASKET') && msgs[2].includes('👉 <b>Vencedor Celtics</b>'));
  assert.ok(msgs[3].includes('RESULTADOS DOS AGENTES') && msgs[3].includes('+5.00€'));
});

test('telegram hoje-only + ordenação por convicção e confiança + selectAgentPicks({ todayOnly })', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  assert.equal(isMatchForTodaySlate('2026-12-27T18:00:00Z', now), true, 'hoje à tarde deve passar');
  assert.equal(isMatchForTodaySlate('2026-12-28T02:30:00Z', now), true, 'madrugada NBA até 05:30 deve passar');
  assert.equal(isMatchForTodaySlate('2026-12-28T18:00:00Z', now), false, 'amanhã à tarde NÃO deve passar');
  assert.equal(isMatchForTodaySlate('2026-12-29T18:00:00Z', now), false, 'terça NÃO deve passar');

  // selectAgentPicks com todayOnly ignora jogos de terça
  const st = createEmptyAgentsState();
  const fut = st.agents.find((a) => a.id === 'futebol');
  const cands = [
    { key: 't1:h2h:home:', eventId: 't1', sport: 'F', league: 'EPL', home: 'HojeA', away: 'HojeB', commenceTime: '2026-12-27T17:00:00Z', market: 'h2h', side: 'home', odd: 1.90, pBase: 0.52, pModel: 0.55, ev: 0.045, refSource: 'Pinnacle', label: 'Vencedor HojeA' },
    { key: 't2:h2h:home:', eventId: 't2', sport: 'F', league: 'EPL', home: 'TercaA', away: 'TercaB', commenceTime: '2026-12-29T18:00:00Z', market: 'h2h', side: 'home', odd: 1.90, pBase: 0.50, pModel: 0.65, ev: 0.235, refSource: 'Pinnacle', label: 'Vencedor TercaA' },
  ];
  const { picks } = selectAgentPicks(fut, cands, new Set(), now, {}, {}, { todayOnly: true });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].eventId, 't1');

  // Telegram filtra jogos futuros e ordena por Alta -> Média -> Moderada e Conf. decrescente
  const { alerts } = buildAlertMessages({
    newPicks: [
      { id: 'low1', agentId: 'futebol', home: 'A', away: 'B', label: 'Pick Mod', odd: 2.0, stake: 5, stakeTier: 'moderada', fundScore: 52, commenceTime: '2026-12-27T16:00:00Z' },
      { id: 'hi1', agentId: 'futebol', home: 'C', away: 'D', label: 'Pick Alta', odd: 1.8, stake: 12, stakeTier: 'alta', fundScore: 91, commenceTime: '2026-12-27T19:00:00Z' },
      { id: 'med1', agentId: 'futebol', home: 'E', away: 'F', label: 'Pick Media', odd: 1.9, stake: 8, stakeTier: 'media', fundScore: 72, commenceTime: '2026-12-27T20:00:00Z' },
      { id: 'fut1', agentId: 'futebol', home: 'G', away: 'H', label: 'Pick Terca', odd: 1.7, stake: 12, stakeTier: 'alta', fundScore: 99, commenceTime: '2026-12-29T18:00:00Z' },
    ],
    agentsState: st,
    now,
  });
  const msg = buildTelegramMessages(alerts)[0];
  assert.ok(!msg.includes('Pick Terca'), 'NÃO deve incluir jogos de terça no Telegram diário');
  const iAlta = msg.indexOf('Pick Alta');
  const iMedia = msg.indexOf('Pick Media');
  const iMod = msg.indexOf('Pick Mod');
  assert.ok(iAlta > 0 && iAlta < iMedia && iMedia < iMod, 'deve ordenar Alta > Média > Moderada');
  assert.ok(msg.includes('🔥 <b>Alta</b> · Conf. <b>91%</b>'));
  assert.ok(msg.includes('⚡ <b>Média</b> · Conf. <b>72%</b>'));
  assert.ok(msg.includes('🛡️ <b>Moderada</b> · Conf. <b>52%</b>'));
});

test('retrospetiva fim do dia e revisão pré-jogo (confirma, ajusta stake/onze e anula baixa crítica)', () => {
  const now = Date.parse('2026-12-27T23:55:00Z');
  const tom = '2026-12-28T19:00:00Z';
  const st = createEmptyAgentsState();
  const fut = st.agents.find((a) => a.id === 'futebol');
  fut.bankCurrent = 130;

  const stableStake = computeDynamicStake(fut, { ev: 0.08, fundScore: 70, _w: 1 }, 130, false).stake;
  const sim = {
    picks: [
      { id: 'rc_ok', agentId: 'futebol', eventId: 'e_ok', sport: 'F', market: 'h2h', side: 'home', home: 'A', away: 'B', label: 'Vencedor A', odd: 1.80, stake: 15.5, fundScore: 76, pModel: 0.60, ev: 0.08, commenceTime: tom, status: 'PENDING', startersSnap: ['P1', 'P2', 'P3', 'P4'] },
      { id: 'rc_adj', agentId: 'futebol', eventId: 'e_adj', sport: 'F', market: 'h2h', side: 'home', home: 'C', away: 'D', label: 'Vencedor C', odd: 1.90, stake: 6, fundScore: 68, pModel: 0.56, ev: 0.06, commenceTime: tom, status: 'PENDING', startersSnap: ['Q1', 'Q2', 'Q3', 'Q4'] },
      { id: 'rc_can', agentId: 'futebol', eventId: 'e_can', sport: 'F', market: 'h2h', side: 'home', home: 'E', away: 'F', label: 'Vencedor E', odd: 1.75, stake: 10, fundScore: 70, pModel: 0.60, ev: 0.05, commenceTime: tom, status: 'PENDING' },
      { id: 'done_g', agentId: 'futebol', eventId: 'e_dg', sport: 'F', market: 'h2h', side: 'home', home: 'G', away: 'H', label: 'Vencedor G', odd: 2.0, stake: 10, pnl: 10, status: 'GREEN', settledAt: now - 3600000 },
    ],
    tickets: [],
  };
  const ctx = {
    e_ok: { home: { form: 'WDWWW', avgF: 2.0, avgA: 0.9, injuryImpact: { score: 0 }, starters: ['P1', 'P2', 'P3', 'P4'] }, away: { form: 'LLDLL', avgF: 0.9, avgA: 1.8, injuryImpact: { score: 1.0 } } },
    e_adj: { home: { form: 'WDWWW', avgF: 2.1, avgA: 0.9, injuryImpact: { score: 0.5 }, starters: ['Q1', 'Q2', 'X9', 'X8'] }, away: { form: 'LDLLL', avgF: 0.8, avgA: 2.0, injuryImpact: { score: 1.2 } } },
    e_can: { home: { form: 'LLDLL', avgF: 0.7, avgA: 2.1, injuryImpact: { score: 4.8 } }, away: { form: 'WWWWW', avgF: 2.4, avgA: 0.6, injuryImpact: { score: 0 } } },
  };

  const rc = recheckUpcomingAgentBets(sim, st, [], ctx, [], now, { horizonHours: 48 });
  assert.equal(rc.confirmed.length, 1);
  assert.equal(rc.adjusted.length, 1);
  assert.equal(rc.cancelled.length, 1);
  assert.equal(sim.picks.find((p) => p.id === 'rc_ok').recheckStatus, 'CONFIRMED');
  assert.equal(sim.picks.find((p) => p.id === 'rc_adj').recheckStatus, 'ADJUSTED');
  assert.ok(sim.picks.find((p) => p.id === 'rc_adj').stake > 6, 'stake deve ajustar para banca de 130€');
  assert.equal(sim.picks.find((p) => p.id === 'rc_can').status, 'VOID');
  assert.equal(sim.picks.find((p) => p.id === 'rc_can').recheckStatus, 'CANCELLED');

  const retro = buildDailyRetrospective(st, sim, null, rc, now);
  assert.equal(retro.greens, 1);
  assert.equal(retro.pnl, 10);
  assert.equal(st.lastRetrospective.date, '2026-12-27');

  const { alerts: retroAlerts } = buildAlertMessages({ retrospective: retro, agentsState: st, now });
  const rMsg = buildTelegramMessages(retroAlerts)[0];
  assert.ok(rMsg.includes('RETROSPETIVA DO DIA') && rMsg.includes('REVISÃO DE AMANHÃ') && rMsg.includes('Vencedor E'));

  const { alerts: rcOnlyAlerts } = buildAlertMessages({ recheckSummary: rc, agentsState: st, now });
  const rcMsg = buildTelegramMessages(rcOnlyAlerts)[0];
  assert.ok(rcMsg.includes('REVISÃO PRÉ-JOGO') && rcMsg.includes('Vencedor C') && rcMsg.includes('Vencedor E'));
});

test('euromilhoes prognostik: sweet-spot prob/odd sem lotarias e alertas Telegram (nova + GREEN/RED)', () => {
  const now = Date.now();
  const soon = (h) => new Date(now + h * 36e5).toISOString();
  const st = createEmptyAgentsState();
  const cands = [
    // Rejeitáveis: odd baixa demais (@1.18) e lotaria (@12.0)
    { key: 'low:h2h:home:', eventId: 'ev_low', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'Fav', away: 'Weak', commenceTime: soon(5), threeWay: true, market: 'h2h', side: 'home', odd: 1.18, pBase: 0.82, pModel: 0.83, ev: -0.02, conf: 88, refSource: 'Pinnacle', label: 'Vencedor Fav' },
    { key: 'lot:h2h:away:', eventId: 'ev_lot', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'Big', away: 'Dog', commenceTime: soon(6), threeWay: true, market: 'h2h', side: 'away', odd: 12.0, pBase: 0.08, pModel: 0.10, ev: 0.20, conf: 35, refSource: 'Pinnacle', label: 'Vencedor Dog' },
    // 6 sweet-spot jogos distintos (@1.78 - @3.10, prob >= 0.36)
    { key: 'e1:h2h:home:', eventId: 'e1', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'Chelsea', away: 'Fulham', commenceTime: soon(4), threeWay: true, market: 'h2h', side: 'home', odd: 1.85, pBase: 0.54, pModel: 0.56, ev: 0.036, conf: 74, refSource: 'Pinnacle', label: 'Vencedor Chelsea' },
    { key: 'e1:totals:over:', eventId: 'e1', sport: 'F', sportKey: 'soccer_epl', league: 'EPL', home: 'Chelsea', away: 'Fulham', commenceTime: soon(4), threeWay: false, market: 'totals', side: 'over', line: 2.5, odd: 1.92, pBase: 0.51, pModel: 0.53, ev: 0.017, conf: 70, refSource: 'Pinnacle', label: 'Mais de 2.5 golos' },
    { key: 'e2:h2h:away:', eventId: 'e2', sport: 'F', sportKey: 'soccer_spain_la_liga', league: 'La Liga', home: 'Betis', away: 'Atletico', commenceTime: soon(7), threeWay: true, market: 'h2h', side: 'away', odd: 2.15, pBase: 0.46, pModel: 0.49, ev: 0.053, conf: 71, refSource: 'Pinnacle', label: 'Vencedor Atletico' },
    { key: 'e3:h2h:home:', eventId: 'e3', sport: 'B', sportKey: 'basketball_nba', league: 'NBA', home: 'Nuggets', away: 'Suns', commenceTime: soon(10), threeWay: false, market: 'h2h', side: 'home', odd: 1.95, pBase: 0.52, pModel: 0.54, ev: 0.053, conf: 73, refSource: 'Pinnacle', label: 'Vencedor Nuggets' },
    { key: 'e4:h2h:away:', eventId: 'e4', sport: 'F', sportKey: 'soccer_italy_serie_a', league: 'Serie A', home: 'Roma', away: 'Inter', commenceTime: soon(14), threeWay: true, market: 'h2h', side: 'away', odd: 2.25, pBase: 0.44, pModel: 0.47, ev: 0.057, conf: 69, refSource: 'Pinnacle', label: 'Vencedor Inter' },
    { key: 'e5:h2h:home:', eventId: 'e5', sport: 'F', sportKey: 'soccer_germany_bundesliga', league: 'Bundesliga', home: 'Leipzig', away: 'Stuttgart', commenceTime: soon(18), threeWay: true, market: 'h2h', side: 'home', odd: 2.05, pBase: 0.48, pModel: 0.50, ev: 0.025, conf: 72, refSource: 'Pinnacle', label: 'Vencedor Leipzig' },
    { key: 'e6:h2h:home:', eventId: 'e6', sport: 'F', sportKey: 'soccer_portugal_primeira_liga', league: 'Primeira Liga', home: 'Braga', away: 'Guimaraes', commenceTime: soon(22), threeWay: true, market: 'h2h', side: 'home', odd: 2.40, pBase: 0.41, pModel: 0.44, ev: 0.056, conf: 68, refSource: 'Pinnacle', label: 'Vencedor Braga' },
  ];
  const euro = buildDailyEuromilhoes(cands, st, {}, now, 6);
  assert.ok(euro, 'deve gerar Euromilhões');
  assert.equal(euro.kind, 'euromilhoes');
  assert.equal(euro.stake, 2);
  assert.equal(euro.legs.length, 6);
  assert.equal(new Set(euro.legs.map((l) => l.eventId)).size, 6, 'sem eventos duplicados');
  assert.ok(euro.legs.every((l) => l.odd >= 1.65 && l.odd <= 3.80), 'deve rejeitar odds muito baixas ou lotarias');
  assert.ok(!euro.legs.some((l) => l.eventId === 'ev_low' || l.eventId === 'ev_lot'));
  assert.ok(euro.odd > 20, `odd total deve ser jackpot (>20), obteve ${euro.odd}`);
  assert.equal(euro.potentialReturn, +(2 * euro.odd).toFixed(2));

  const { alerts: newAlerts } = buildAlertMessages({ goldNew: { euromilhoes: euro }, agentsState: st, now });
  const newMsg = buildTelegramMessages(newAlerts)[0];
  assert.ok(newMsg.includes('EUROMILHÕES PROGNOSTIK'), 'mensagem nova deve conter título Euromilhões');
  assert.ok(newMsg.includes(`2€ → <b>${euro.potentialReturn.toFixed(2)}€</b>`));

  const winEuro = { ...euro, status: 'GREEN', legs: euro.legs.map((l) => ({ ...l, status: 'GREEN', score: '2 - 1' })) };
  const loseEuro = { ...euro, id: 'gold_euro_lose', status: 'RED', legs: [{ ...euro.legs[0], status: 'RED', score: '0 - 2' }, ...euro.legs.slice(1)] };
  const { alerts: setAlerts } = buildAlertMessages({ goldSettled: [winEuro, loseEuro], agentsState: st, now });
  assert.equal(setAlerts.length, 2);
  assert.ok(setAlerts[0].tgHtml.includes('EUROMILHÕES PROGNOSTIK — GREEN'));
  assert.ok(setAlerts[1].tgHtml.includes('EUROMILHÕES PROGNOSTIK — RED'));
});

test('deduplicação global entre agentes: 1 jogo = máx. 1 aposta (simples, combinadas e ciclos seguintes)', () => {
  const now = Date.now();
  const future = (h) => new Date(now + h * 36e5).toISOString();
  const mkSoccer = (id, h, a, hr, oH, oD, oA) => ({
    id, sport_key: 'soccer_epl', sport_title: 'EPL', home_team: h, away_team: a, commence_time: future(hr),
    bookmakers: [{ key: 'pinnacle', title: 'Pinnacle', markets: [{ key: 'h2h', outcomes: [{ name: h, price: oH }, { name: 'Draw', price: oD }, { name: a, price: oA }] }] }],
  });
  const mkNba = (id, h, a, hr, oH, oA) => ({
    id, sport_key: 'basketball_nba', sport_title: 'NBA', home_team: h, away_team: a, commence_time: future(hr),
    bookmakers: [{ key: 'pinnacle', title: 'Pinnacle', markets: [{ key: 'h2h', outcomes: [{ name: h, price: oH }, { name: a, price: oA }] }] }],
  });
  const events = [
    mkSoccer('uf1', 'Arsenal', 'Brighton', 2, 1.50, 4.10, 6.20),
    mkSoccer('uf2', 'Liverpool', 'Fulham', 2, 1.45, 4.30, 6.80),
    mkSoccer('uf3', 'Man City', 'Wolves', 2, 1.38, 4.70, 7.60),
    mkSoccer('uf4', 'Chelsea', 'Everton', 3, 1.62, 3.80, 5.20),
    mkSoccer('uf5', 'Spurs', 'Brentford', 3, 1.72, 3.75, 4.50),
    mkSoccer('uf6', 'Newcastle', 'Villa', 4, 1.85, 3.60, 4.00),
    mkSoccer('uf7', 'West Ham', 'Leeds', 4, 1.90, 3.55, 3.85),
    mkSoccer('uf8', 'Palace', 'Burnley', 5, 1.78, 3.65, 4.30),
    mkNba('ub1', 'Boston Celtics', 'Miami Heat', 2, 1.48, 2.75),
    mkNba('ub2', 'Denver Nuggets', 'Utah Jazz', 3, 1.40, 3.05),
    mkNba('ub3', 'LA Lakers', 'Suns', 3, 1.65, 2.30),
    mkNba('ub4', 'Bucks', 'Pistons', 4, 1.42, 2.95),
  ];
  const ctx = Object.fromEntries(events.map((e) => [e.id, {
    home: { form: 'WWWWW', avgF: e.sport_key === 'basketball_nba' ? 118 : 2.2, avgA: e.sport_key === 'basketball_nba' ? 105 : 0.7, injuryImpact: { score: 0 } },
    away: { form: 'LLDLL', avgF: e.sport_key === 'basketball_nba' ? 104 : 0.8, avgA: e.sport_key === 'basketball_nba' ? 116 : 2.0, injuryImpact: { score: 2.0 } },
  }]));

  const st = createEmptyAgentsState();
  const sim = { model: { buckets: {} }, picks: [], tickets: [] };
  const r = addDailySimulations(sim, st, events, ctx, [], now, { jitOnly: false });
  assert.ok(r.addedPicks + r.addedTickets >= 5, 'vários agentes devem receber apostas');

  const seen = new Map();
  for (const p of sim.picks) {
    assert.ok(!seen.has(p.eventId), `eventId ${p.eventId} repetido entre ${seen.get(p.eventId)} e ${p.agentId}`);
    seen.set(p.eventId, p.agentId);
  }
  for (const tk of sim.tickets) {
    for (const l of tk.legs || []) {
      assert.ok(!seen.has(l.eventId), `eventId ${l.eventId} em combinada repetido entre ${seen.get(l.eventId)} e ${tk.agentId}`);
      seen.set(l.eventId, `${tk.agentId}(combo)`);
    }
  }
  const agentsWithBets = new Set([...sim.picks.map((p) => p.agentId), ...sim.tickets.map((t) => t.agentId)]);
  assert.ok(agentsWithBets.size >= 3, `round-robin deve distribuir entre vários agentes, obteve ${[...agentsWithBets].join(', ')}`);

  // Mesmo após uma aposta fechar a GREEN, esse jogo continua bloqueado para todos os agentes
  const firstPick = sim.picks[0];
  firstPick.status = 'GREEN';
  firstPick.settledAt = now + 36e5;
  const claimed = collectClaimedEventIds(sim);
  assert.ok(claimed.has(String(firstPick.eventId)));
  const r2 = addDailySimulations(sim, st, events, ctx, [], now + 20 * 36e5, { jitOnly: false });
  const totalCountFirst = sim.picks.filter((p) => p.eventId === firstPick.eventId).length
    + sim.tickets.flatMap((t) => t.legs || []).filter((l) => l.eventId === firstPick.eventId).length;
  assert.equal(totalCountFirst, 1, `jogo já fechado (${firstPick.eventId}) não pode voltar a ser apostado`);
  assert.ok(r2.addedPicks >= 0);
});

test('peso percentual do jogador na equipa (futebol & NBA) + base últimos 5 jogos', () => {
  // Futebol: estrela com 10 G+A em equipa de 35 golos e 4/5 titularidades
  const socStarShare = computeSoccerPlayerShare({ gp: 15, goals: 6, assists: 4, minutes: 1200, pos: 'F', teamGoals: 35, teamGp: 18, starts: 4, startsTotal: 5 });
  assert.ok(socStarShare.teamSharePct >= 20, `estrela futebol deve pesar >=20%, obteve ${socStarShare.teamSharePct}%`);
  const socStar = classifySoccerInjury({ gp: 15, goals: 6, assists: 4, minutes: 1200, pos: 'F', status: 'Out', teamGoals: 35, teamGp: 18, starts: 4, startsTotal: 5 });
  assert.equal(socStar.impact, 'alto');
  assert.equal(socStar.startsRecent, '4/5');
  assert.ok(socStar.impactPts > 2.4, `estrela deve ter impactPts > 2.4, obteve ${socStar.impactPts}`);

  // Futebol: suplente com 120 min, 0 G+A, 0/5 titularidades
  const socBench = classifySoccerInjury({ gp: 4, goals: 0, assists: 0, minutes: 120, pos: 'F', status: 'Out', teamGoals: 35, teamGp: 18, starts: 0, startsTotal: 5 });
  assert.equal(socBench.impact, 'baixo');
  assert.ok(socBench.teamSharePct <= 5, `suplente futebol deve pesar <=5%, obteve ${socBench.teamSharePct}%`);
  assert.ok(socBench.impactPts <= 0.5);

  // NBA: estrela 28 PPG / 6 AST / 6 REB / 35 MPG / 5/5 titular
  const nbaStarShare = computeNbaPlayerShare({ ppg: 28, mpg: 35, ast: 6, reb: 6, teamPpg: 115, teamAst: 26, teamReb: 44, starts: 5, startsTotal: 5 });
  assert.ok(nbaStarShare.teamSharePct >= 20, `estrela NBA deve pesar >=20%, obteve ${nbaStarShare.teamSharePct}%`);
  const nbaStar = classifyNbaInjury({ pStat: { ppg: 28, mpg: 35, ast: 6, reb: 6 }, status: 'Out', teamStats: { ppg: 115, ast: 26, reb: 44 }, starts: 5, startsTotal: 5 });
  assert.equal(nbaStar.impact, 'alto');
  assert.equal(nbaStar.startsRecent, '5/5');
  assert.ok(nbaStar.statSummary.includes('%'));

  // NBA: suplente 4 PPG / 9 MPG / 0/5 titular
  const nbaBench = classifyNbaInjury({ pStat: { ppg: 4, mpg: 9, ast: 1, reb: 1 }, status: 'Questionable', teamStats: { ppg: 115, ast: 26, reb: 44 }, starts: 0, startsTotal: 5 });
  assert.equal(nbaBench.impact, 'baixo');
  assert.ok(nbaBench.teamSharePct <= 6, `suplente NBA deve pesar <=6%, obteve ${nbaBench.teamSharePct}%`);

  // summarizeInjuryImpact pondera Out (100%) vs Questionable (35%) em missingSharePct
  const sum = summarizeInjuryImpact([{ ...nbaStar, status: 'Out' }, { ...nbaBench, status: 'Questionable' }]);
  const expected = +(nbaStar.teamSharePct + nbaBench.teamSharePct * 0.35).toFixed(1);
  assert.equal(sum.missingSharePct, expected);
  assert.ok(sum.summary.includes('da equipa afetada'));
});
