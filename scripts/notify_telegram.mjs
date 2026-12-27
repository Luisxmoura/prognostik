// Alertas automáticos do Prognostik (Telegram + feed local alerts.json, 0 €).
// Nunca imprime tokens ou chat IDs em logs.
import { createHash } from 'node:crypto';
import { isMatchForTodaySlate } from './agents.mjs';

const DEFAULT_BROADCAST_URL = 'https://prognostik-gemini-proxy.nuvio-iptv-worker.workers.dev/telegram-broadcast';

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const AGENT_NAMES = {
  conservador: '🛡️ O Conservador',
  valor: '💎 Caçador de Valor',
  futebol: '⚽ Especialista Futebol',
  basket: '🏀 Especialista Basket',
  combinadas: '🎯 Estrategista Combinadas',
};

const SPORT_ICO = { F: '⚽', B: '🏀', T: '🎾' };
const NUM_ICO = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
const TG_DIV = '\n\n━━━━━━━━━━━━━━\n\n';

const CONV_RANK = { alta: 3, media: 2, moderada: 1 };
export function getConvictionInfo(x) {
  const confPct = Math.round(Number(x?.fundScore ?? x?.conf ?? ((Number(x?.pModel) || 0.5) * 100)));
  const rawTier = String(x?.stakeTier || '').toLowerCase();
  const tier = (rawTier === 'alta' || rawTier === 'media' || rawTier === 'moderada')
    ? rawTier
    : (confPct >= 68 ? 'alta' : confPct >= 55 ? 'media' : 'moderada');
  const icon = tier === 'alta' ? '🔥' : tier === 'media' ? '⚡' : '🛡️';
  const label = tier === 'alta' ? 'Alta' : tier === 'media' ? 'Média' : 'Moderada';
  return { rank: CONV_RANK[tier], tier, icon, label, confPct, badgeText: `${icon} ${label} · Conf. ${confPct}%` };
}

function sortByConviction(list) {
  return [...list].sort((a, b) => {
    const ca = getConvictionInfo(a);
    const cb = getConvictionInfo(b);
    return (cb.rank - ca.rank) || (cb.confPct - ca.confPct) || ((Number(b.ev) || 0) - (Number(a.ev) || 0));
  });
}

function isItemForTodaySlate(x, now) {
  if (Array.isArray(x?.legs)) {
    return x.legs.length > 0 && !x.legs.some((l) => l.commenceTime && !isMatchForTodaySlate(l.commenceTime, now));
  }
  return !x?.commenceTime || isMatchForTodaySlate(x.commenceTime, now);
}
function cleanBetLabel(label) {
  return String(label ?? '')
    .replace(/^Dupla Hipótese\s+/i, '')
    .replace(/\s*\(Empate Anula\)\s*$/i, '')
    .replace(/\s*\(BTTS\)\s*$/i, '')
    .trim();
}

function lisbonDateKey(ms) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function fmtShortTime(iso, now = Date.now()) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  try {
    const hhmm = new Date(ms).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
    const dKey = lisbonDateKey(ms);
    if (dKey === lisbonDateKey(now)) return `Hoje ${hhmm}`;
    if (dKey === lisbonDateKey(now + 864e5)) return `Amanhã ${hhmm}`;
    const wd = new Date(ms).toLocaleDateString('pt-PT', { weekday: 'short', timeZone: 'Europe/Lisbon' }).replace('.', '');
    const cap = wd ? wd[0].toUpperCase() + wd.slice(1) : '';
    return `${cap} ${hhmm}`;
  } catch {
    return '';
  }
}

export function buildTelegramMessages(alerts = []) {
  const retro = alerts.filter((a) => a.type === 'retrospective' && a.tgHtml);
  const recheck = alerts.filter((a) => a.type === 'recheck' && a.tgHtml);
  const gold = alerts.filter((a) => a.type === 'gold' && a.tgHtml);
  const goldSet = alerts.filter((a) => a.type === 'gold_settled' && a.tgHtml);
  const conv = alerts.filter((a) => a.type === 'conviction' && a.tgHtml);
  const settled = alerts.filter((a) => a.type === 'settled' && a.tgHtml);
  const injuries = alerts.filter((a) => a.type === 'injury' && a.tgHtml);

  const msgs = [];
  const pushJoined = (header, items, sep = '\n\n') => {
    if (!items.length) return;
    let cur = header || '';
    for (const part of items) {
      const next = cur ? `${cur}${sep}${part}` : part;
      if (next.length > 3850 && cur && cur !== header) {
        msgs.push(cur);
        cur = header ? `${header}${sep}${part}` : part;
      } else {
        cur = next;
      }
    }
    if (cur && cur !== header) msgs.push(cur);
  };

  pushJoined('', retro.map((a) => a.tgHtml), TG_DIV);
  pushJoined('', recheck.map((a) => a.tgHtml), TG_DIV);
  pushJoined('', gold.map((a) => a.tgHtml), TG_DIV);
  pushJoined('', goldSet.map((a) => a.tgHtml), TG_DIV);
  for (const a of conv) msgs.push(a.tgHtml.slice(0, 3900));
  if (settled.length) {
    pushJoined('📊 <b>RESULTADOS DOS AGENTES</b>', settled.map((a) => a.tgHtml), '\n\n');
  }
  if (injuries.length) {
    pushJoined('🚑 <b>BAIXAS CRÍTICAS</b>', injuries.map((a) => a.tgHtml), '\n\n');
  }
  return msgs;
}

export function buildAlertMessages({
  settled = [],
  newPicks = [],
  newTickets = [],
  agentsState = { agents: [] },
  contextMatches = {},
  events = [],
  goldNew = null,
  goldSettled = [],
  retrospective = null,
  recheckSummary = null,
  now = Date.now(),
}) {
  const alerts = [];
  const agById = new Map((agentsState?.agents || []).map((a) => [a.id, a]));
  const fmtDt = (iso) => fmtShortTime(iso, now);

  // -1) Retrospetiva de fim do dia + Revisão das apostas do dia seguinte
  if (retrospective) {
    const r = retrospective;
    const dShort = r.date ? `${r.date.slice(8, 10)}/${r.date.slice(5, 7)}` : '';
    const pnlTxt = `${r.pnl >= 0 ? '+' : ''}${Number(r.pnl || 0).toFixed(2)}€`;
    const gIc = (s) => (s === 'GREEN' ? '🟢' : s === 'RED' ? '🔴' : s === 'VOID' ? '⚪' : '⏳');
    const agLines = (r.agents || []).map((a) => {
      const ap = `${a.pnl >= 0 ? '+' : ''}${Number(a.pnl || 0).toFixed(2)}€`;
      return `${a.icon} <b>${esc(a.name)}</b>: ${a.greens}G/${a.reds}R (${ap}) · ${Number(a.bankCurrent).toFixed(2)}€`;
    });
    const lessons = (r.agents || []).map((a) => a.topChange || a.topLesson).filter(Boolean).slice(0, 2);
    const rc = r.recheck;
    const rcBlocks = [];
    if (rc) {
      rcBlocks.push(`🔎 <b>REVISÃO DE AMANHÃ</b> (onze, lesões &amp; odds)`);
      rcBlocks.push(`✅ ${rc.confirmedCount || 0} confirmadas  |  🔧 ${(rc.adjusted || []).length} ajustadas  |  🚫 ${(rc.cancelled || []).length} anuladas`);
      for (const x of (rc.adjusted || []).slice(0, 5)) {
        rcBlocks.push(`🔧 <b>${esc(cleanBetLabel(x.label))}</b> — ${esc(x.reason)}`);
      }
      for (const x of (rc.cancelled || []).slice(0, 5)) {
        rcBlocks.push(`🚫 <b>${esc(cleanBetLabel(x.label))}</b> — anulada (${esc(x.reason)})`);
      }
    }
    const tgHtml = [
      `🌙 <b>RETROSPETIVA DO DIA</b>${dShort ? ` · ${esc(dShort)}` : ''}`,
      '',
      `📊 <b>${r.greens}G / ${r.reds}R</b> · <b>${pnlTxt}</b> · Banca <b>${Number(r.totalBank).toFixed(2)}€</b>`,
      ...(r.bestAgent ? [`🏆 Destaque: ${r.bestAgent.icon} <b>${esc(r.bestAgent.name)}</b> (${r.bestAgent.pnl >= 0 ? '+' : ''}${Number(r.bestAgent.pnl).toFixed(2)}€)`] : []),
      ...(r.gold ? [`👑 Ouro: ${gIc(r.gold.ouroStatus)} ${r.gold.ouroStatus || '⏳'}  |  ⚡ Dobr.: ${gIc(r.gold.dobStatus)} ${r.gold.dobStatus || '⏳'}${r.gold.euroStatus ? `  |  🎰 Euro: ${gIc(r.gold.euroStatus)} ${r.gold.euroStatus}` : ''}`] : []),
      '',
      ...agLines,
      ...(lessons.length ? ['', `🧠 <i>${esc(lessons[0].replace(/^🧠\s*/, ''))}</i>`] : []),
      ...(rcBlocks.length ? ['', '━━━━━━━━━━━━━━', '', ...rcBlocks] : []),
    ].join('\n');
    alerts.push({
      id: `eod_retro_${r.date}`,
      type: 'retrospective',
      at: now,
      title: `🌙 Retrospetiva (${r.date}): ${r.greens}G/${r.reds}R (${pnlTxt})`,
      body: `Banca combinada ${Number(r.totalBank).toFixed(2)}€${rc ? ` · Revisão: ${rc.confirmedCount}✅ ${rc.adjusted.length}🔧 ${rc.cancelled.length}🚫` : ''}`,
      badge: '🌙 Retrospetiva',
      tgHtml,
    });
  } else if (recheckSummary && ((recheckSummary.adjusted || []).length || (recheckSummary.cancelled || []).length)) {
    const adj = recheckSummary.adjusted || [];
    const can = recheckSummary.cancelled || [];
    const lines = [
      '🩺 <b>REVISÃO PRÉ-JOGO</b> (onze, lesões &amp; odds)',
      '',
      ...adj.slice(0, 5).map((x) => `🔧 <b>${esc(cleanBetLabel(x.label))}</b>\n   ${esc(x.home ? `${x.home} vs ${x.away} · ` : '')}${esc(x.reason)}`),
      ...can.slice(0, 5).map((x) => `🚫 <b>${esc(cleanBetLabel(x.label))}</b>\n   ${esc(x.home ? `${x.home} vs ${x.away} · ` : '')}anulada (${esc(x.reason)})`),
    ];
    alerts.push({
      id: `recheck_${now}`,
      type: 'recheck',
      at: now,
      title: `🩺 Revisão pré-jogo: ${adj.length} ajustada(s) · ${can.length} anulada(s)`,
      body: [...adj.map((x) => `🔧 ${x.label} (${x.reason})`), ...can.map((x) => `🚫 ${x.label} (${x.reason})`)].join(' | '),
      badge: '🩺 Revisão',
      tgHtml: lines.join('\n'),
    });
  }

  // 0) Aposta de Ouro & Dobradinha de Ouro do dia (novas)
  if (goldNew?.ouro) {
    const o = goldNew.ouro;
    const dt = o.commenceTime ? fmtDt(o.commenceTime) : '';
    const spIco = SPORT_ICO[o.sport] || '🏟️';
    const dShort = o.date ? `${o.date.slice(8, 10)}/${o.date.slice(5, 7)}` : '';
    const lbl = cleanBetLabel(o.label);
    const title = `👑 Aposta de Ouro (${o.date || ''})`;
    const body = `${o.label} (${o.home} - ${o.away}${o.league ? ` · ${o.league}` : ''}) @${Number(o.odd).toFixed(2)}${dt ? ` · 🕒 ${dt}` : ''} · Prob. ${(Number(o.pModel || 0) * 100).toFixed(1)}% · Fund. ${o.fundScore ?? '—'}/100${o.consensus ? ` · ${o.consensus} agentes` : ''}`;
    const tgHtml = [
      `👑 <b>APOSTA DE OURO</b>${dShort ? ` · ${esc(dShort)}` : ''}`,
      '',
      `${spIco} ${esc(o.home)} vs ${esc(o.away)}`,
      `👉 <b>${esc(lbl)}</b>`,
      `💰 <b>@${Number(o.odd).toFixed(2)}</b>${dt ? `  |  🕒 ${esc(dt)}` : ''}  |  📊 ${(Number(o.pModel || 0) * 100).toFixed(0)}%`,
    ].join('\n');
    alerts.push({ id: `gold_new_${o.id}`, type: 'gold', at: now, title, body, badge: '👑 Aposta Ouro', tgHtml });
  }
  if (goldNew?.dobradinha) {
    const d = goldNew.dobradinha;
    const legsJoined = (d.legs || [])
      .map((l) => `• ${l.label} (${l.home} - ${l.away}) @${Number(l.odd).toFixed(2)}`)
      .join(' | ');
    const title = `⚡ Dobradinha de Ouro @${Number(d.odd).toFixed(2)} (${d.date || ''})`;
    const body = `${legsJoined} · Prob. ${(Number(d.pModel || 0) * 100).toFixed(1)}% · Fund. ${d.avgFund ?? '—'}/100`;
    const legBlocks = (d.legs || []).map((l, i) => {
      const dt = l.commenceTime ? fmtDt(l.commenceTime) : '';
      return `${NUM_ICO[i] || `<b>${i + 1}.</b>`} ${esc(l.home)} vs ${esc(l.away)}\n👉 <b>${esc(cleanBetLabel(l.label))}</b> (@${Number(l.odd).toFixed(2)}${dt ? ` · ${esc(dt)}` : ''})`;
    });
    const tgHtml = [
      `⚡ <b>DOBRADINHA DE OURO</b> · <b>@${Number(d.odd).toFixed(2)}</b>`,
      '',
      legBlocks.join('\n\n'),
    ].join('\n');
    alerts.push({ id: `gold_new_${d.id}`, type: 'gold', at: now, title, body, badge: '⚡ Dobradinha', tgHtml });
  }

  if (goldNew?.euromilhoes) {
    const eu = goldNew.euromilhoes;
    const oddNum = Number(eu.odd || 0);
    const stk = Number(eu.stake || 2);
    const ret = Number(eu.potentialReturn || (stk * oddNum));
    const legsJoined = (eu.legs || [])
      .map((l) => `• ${l.label} (${l.home} - ${l.away}) @${Number(l.odd).toFixed(2)}`)
      .join(' | ');
    const title = `🎰 Euromilhões Prognostik @${oddNum.toFixed(2)} (${eu.date || ''})`;
    const body = `${legsJoined} · ${stk}€ → ${ret.toFixed(2)}€ · Prob. ${(Number(eu.pModel || 0) * 100).toFixed(2)}% · Fund. ${eu.avgFund ?? '—'}/100`;
    const legBlocks = (eu.legs || []).map((l, i) => {
      const dt = l.commenceTime ? fmtDt(l.commenceTime) : '';
      return `${NUM_ICO[i] || `<b>${i + 1}.</b>`} ${esc(l.home)} vs ${esc(l.away)}\n👉 <b>${esc(cleanBetLabel(l.label))}</b> (@${Number(l.odd).toFixed(2)}${dt ? ` · ${esc(dt)}` : ''})`;
    });
    const tgHtml = [
      `🎰 <b>EUROMILHÕES PROGNOSTIK</b> · <b>@${oddNum.toFixed(2)}</b>`,
      `💶 ${stk}€ → <b>${ret.toFixed(2)}€</b>  |  📊 ${(Number(eu.pModel || 0) * 100).toFixed(2)}%  |  Fund. ${eu.avgFund ?? '—'}/100`,
      '',
      legBlocks.join('\n\n'),
    ].join('\n');
    alerts.push({ id: `gold_new_${eu.id}`, type: 'gold', at: now, title, body, badge: '🎰 Euromilhões', tgHtml });
  }

  // 0b) Resultados da Aposta de Ouro, Dobradinha de Ouro & Euromilhões (GREEN / RED / VOID)
  for (const x of (goldSettled || [])) {
    const ic = x.status === 'GREEN' ? '🟢' : x.status === 'RED' ? '🔴' : '⚪';
    const isEuro = x.kind === 'euromilhoes';
    const isDob = x.kind === 'dobradinha' || (!isEuro && Array.isArray(x.legs));
    if (isEuro) {
      const oddNum = Number(x.odd || 0);
      const stk = Number(x.stake || 2);
      const legSummary = (x.legs || [])
        .map((l) => {
          const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : '⏳';
          return `${lic} ${l.label} (${l.home} - ${l.away}${l.score ? ` · 🏁 ${l.score}` : ''})`;
        })
        .join(' | ');
      const title = `${ic} Euromilhões Prognostik: ${x.status} (${x.date || ''})`;
      const body = `@${oddNum.toFixed(2)} · ${legSummary}`;
      const legLines = (x.legs || []).map((l) => {
        const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : '⏳';
        return `${lic} <b>${esc(cleanBetLabel(l.label))}</b>\n   ${esc(l.home)} vs ${esc(l.away)}${l.score ? ` · 🏁 ${esc(l.score)}` : ''}`;
      });
      const winLine = x.status === 'GREEN' ? ` · 💶 ${stk}€ → <b>+${(stk * (oddNum - 1)).toFixed(2)}€!</b>` : '';
      const tgHtml = [
        `${ic} <b>EUROMILHÕES PROGNOSTIK — ${esc(x.status)}</b> (@${oddNum.toFixed(2)}${winLine})`,
        '',
        legLines.join('\n\n'),
      ].join('\n');
      alerts.push({ id: `gold_set_${x.id}_${x.status}`, type: 'gold_settled', at: now, title, body, badge: `${ic} Euromilhões ${x.status}`, tgHtml });
    } else if (isDob) {
      const legSummary = (x.legs || [])
        .map((l) => {
          const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : '⏳';
          return `${lic} ${l.label} (${l.home} - ${l.away}${l.score ? ` · 🏁 ${l.score}` : ''})`;
        })
        .join(' | ');
      const title = `${ic} Dobradinha de Ouro: ${x.status} (${x.date || ''})`;
      const body = `@${Number(x.odd).toFixed(2)} · ${legSummary}`;
      const legLines = (x.legs || []).map((l) => {
        const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : '⏳';
        return `${lic} <b>${esc(cleanBetLabel(l.label))}</b>\n   ${esc(l.home)} vs ${esc(l.away)}${l.score ? ` · 🏁 ${esc(l.score)}` : ''}`;
      });
      const tgHtml = [
        `${ic} <b>DOBRADINHA DE OURO — ${esc(x.status)}</b> (@${Number(x.odd).toFixed(2)})`,
        '',
        legLines.join('\n\n'),
      ].join('\n');
      alerts.push({ id: `gold_set_${x.id}_${x.status}`, type: 'gold_settled', at: now, title, body, badge: `${ic} Dobradinha ${x.status}`, tgHtml });
    } else {
      const spIco = SPORT_ICO[x.sport] || '🏟️';
      const title = `${ic} Aposta de Ouro: ${x.status} (${x.date || ''})`;
      const body = `${x.label} (${x.home} - ${x.away}) @${Number(x.odd).toFixed(2)}${x.score ? ` · 🏁 ${x.score}` : ''}`;
      const tgHtml = [
        `${ic} <b>APOSTA DE OURO — ${esc(x.status)}</b>`,
        '',
        `${spIco} ${esc(x.home)} vs ${esc(x.away)}`,
        `👉 <b>${esc(cleanBetLabel(x.label))}</b> @${Number(x.odd).toFixed(2)}`,
        ...(x.score ? [`🏁 Resultado: <b>${esc(x.score)}</b>`] : []),
      ].join('\n');
      alerts.push({ id: `gold_set_${x.id}_${x.status}`, type: 'gold_settled', at: now, title, body, badge: `${ic} Ouro ${x.status}`, tgHtml });
    }
  }

  // 1) Previsões pré-jogo dos agentes (APENAS jogos de hoje, ordenadas por convicção e confiança)
  const byAgentNew = new Map();
  for (const x of [...newPicks, ...newTickets]) {
    if (!x || x.legacy) continue;
    if (!isItemForTodaySlate(x, now)) continue;
    const aid = x.agentId || (Array.isArray(x.legs) ? 'combinadas' : 'valor');
    if (!byAgentNew.has(aid)) byAgentNew.set(aid, []);
    byAgentNew.get(aid).push(x);
  }
  const dayKey = new Date(now).toISOString().slice(0, 10);
  for (const [aid, rawItems] of byAgentNew.entries()) {
    const items = sortByConviction(rawItems);
    const agName = AGENT_NAMES[aid] || agById.get(aid)?.name || aid;
    const hasHigh = items.some((x) => getConvictionInfo(x).tier === 'alta');
    const badge = hasHigh ? '🔥 Alta convicção' : '🩺 Pré-jogo';

    const formatTgPick = (x, idx) => {
      const ci = getConvictionInfo(x);
      const convLine = `${ci.icon} <b>${ci.label}</b> · Conf. <b>${ci.confPct}%</b>`;
      if (Array.isArray(x.legs)) {
        const legBlocks = (x.legs || []).map((l, li) => {
          const dt = l.commenceTime ? fmtDt(l.commenceTime) : '';
          return `${NUM_ICO[li] || `<b>${li + 1}.</b>`} ${esc(l.home)} vs ${esc(l.away)}\n👉 <b>${esc(cleanBetLabel(l.label))}</b> (@${Number(l.odd).toFixed(2)}${dt ? ` · ${esc(dt)}` : ''})`;
        });
        return `${legBlocks.join('\n\n')}\n\n💰 Odd total <b>@${Number(x.odd).toFixed(2)}</b>  |  💶 ${Number(x.stake).toFixed(2)}€\n${convLine}`;
      }
      const dt = x.commenceTime ? fmtDt(x.commenceTime) : '';
      const prefix = items.length > 1 ? `<b>${idx + 1}.</b> ` : '';
      return `${prefix}${esc(x.home)} vs ${esc(x.away)}\n👉 <b>${esc(cleanBetLabel(x.label))}</b>\n💰 <b>@${Number(x.odd).toFixed(2)}</b>  |  💶 ${Number(x.stake).toFixed(2)}€${dt ? `  |  🕒 ${esc(dt)}` : ''}\n${convLine}`;
    };

    const isAllCombos = items.every((x) => Array.isArray(x.legs));
    const headCount = isAllCombos
      ? `${items.length} ${items.length === 1 ? 'combinada' : 'combinadas'}`
      : `${items.length} ${items.length === 1 ? 'aposta' : 'apostas'}`;
    const tgHtml = [
      `<b>${esc(agName.toUpperCase())}</b> · ${headCount} (Hoje)`,
      '🩺 <i>Ordenado por convicção e confiança</i>',
      '',
      items.slice(0, 8).map((x, i) => formatTgPick(x, i)).join('\n\n'),
    ].join('\n');

    if (items.length === 1) {
      const x = items[0];
      const ci = getConvictionInfo(x);
      const isCombo = Array.isArray(x.legs);
      const title = isCombo ? `${agName}: ${x.title}` : `${agName}: ${x.label}`;
      const matchTxt = isCombo ? `${x.legs.length} jogos` : `${x.home} - ${x.away}`;
      const dt = !isCombo && x.commenceTime ? fmtDt(x.commenceTime) : '';
      const body = `${matchTxt}${dt ? ` · 🕒 ${dt}` : ''} @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€ · ${ci.badgeText}`;
      alerts.push({ id: `conv_${x.id}`, type: 'conviction', at: now, title, body, badge, tgHtml });
      continue;
    }
    const itemLines = items.slice(0, 8).map((x) => {
      const ci = getConvictionInfo(x);
      const isCombo = Array.isArray(x.legs);
      if (isCombo) {
        const legTxt = (x.legs || []).map((l) => `${cleanBetLabel(l.label)} @${Number(l.odd).toFixed(2)}`).join(' + ');
        return `• ${x.title} (${legTxt}) @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€ · ${ci.badgeText}`;
      }
      const dt = x.commenceTime ? fmtDt(x.commenceTime) : '';
      return `• ${cleanBetLabel(x.label)} (${x.home} - ${x.away}${dt ? ` · ${dt}` : ''}) @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€ · ${ci.badgeText}`;
    });
    const title = `${agName} — Previsões de Hoje (${items.length} · por convicção & confiança)`;
    const body = itemLines.join('\n');
    alerts.push({ id: `batch_${aid}_${dayKey}_${items[0].id}`, type: 'conviction', at: now, title, body, badge, tgHtml });
  }

  // 2) Resultados Fechados (GREEN / RED / VOID)
  for (const x of (settled || []).filter((s) => !s.legacy).slice(0, 8)) {
    const ag = agById.get(x.agentId || (x.legs ? 'combinadas' : 'valor'));
    const agName = AGENT_NAMES[ag?.id] || ag?.name || 'Agente';
    const ic = x.status === 'GREEN' ? '🟢' : x.status === 'RED' ? '🔴' : '⚪';
    const pnlNum = Number(x.pnl) || 0;
    const pnlTxt = `${pnlNum >= 0 ? '+' : ''}${pnlNum.toFixed(2)}€`;
    const title = `${ic} ${x.status} (${pnlTxt}) — ${agName}`;
    const body = `${x.label || x.title}${x.home ? ` (${x.home} - ${x.away})` : ''}${x.score ? ` · 🏁 ${x.score}` : ''}${ag ? ` · Banca ${Number(ag.bankCurrent).toFixed(2)}€` : ''}`;
    const tgHtml = `${ic} <b>${esc(pnlTxt)}</b> · ${esc(agName)}${ag ? ` (${Number(ag.bankCurrent).toFixed(2)}€)` : ''}\n👉 ${esc(cleanBetLabel(x.label || x.title))} @${Number(x.odd || 0).toFixed(2)}${x.score ? ` · 🏁 ${esc(x.score)}` : ''}`;
    alerts.push({ id: `set_${x.id}_${x.status}`, type: 'settled', at: now, title, body, badge: `${ic} ${x.status}`, tgHtml });
  }

  // 3) Baixas Críticas (estrelas OUT nos próximos jogos)
  const critFound = [];
  for (const ev of events || []) {
    const ctx = contextMatches?.[String(ev.id)];
    if (!ctx) continue;
    for (const side of ['home', 'away']) {
      const teamCtx = ctx[side];
      const critList = (teamCtx?.injuries || []).filter(
        (j) => j.impact === 'alto' && !/questionable|day-to-day/i.test(j.status || '')
      );
      if (!critList.length) continue;
      critFound.push({
        id: `inj_${ev.id}_${side}_${critList[0].name}`.replace(/\s+/g, '_').toLowerCase(),
        team: side === 'home' ? ev.home_team : ev.away_team,
        match: `${ev.home_team} - ${ev.away_team}`,
        player: critList[0],
        count: critList.length,
      });
    }
  }
  for (const ci of critFound.slice(0, 3)) {
    const title = `🚑 Baixa crítica: ${ci.team}`;
    const body = `${ci.player.name}${ci.player.statSummary ? ` (${ci.player.statSummary})` : ''} — ${ci.player.status} para ${ci.match}`;
    const tgHtml = `🚑 <b>${esc(ci.team)}</b> — ${esc(ci.player.name)} (${esc(ci.player.status)})\n${esc(ci.match)}`;
    alerts.push({ id: ci.id, type: 'injury', at: now, title, body, badge: '🚑 Baixa crítica', tgHtml });
  }

  const telegramText = buildTelegramMessages(alerts).join(TG_DIV);
  return { alerts, telegramText };
}

export async function sendTelegramAlert(text, env = process.env) {
  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env?.TELEGRAM_CHAT_ID || '').trim();
  if (!text) return { sent: false, reason: 'empty' };
  if (!token || !chatId) {
    console.log('[TELEGRAM] Secrets TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID não configurados (alerta guardado apenas em alerts.json).');
    return { sent: false, reason: 'missing_secrets' };
  }
  const redact = (msg) => String(msg ?? '').replaceAll(token, '[REDACTED]');
  const bodyText = text.slice(0, 3900);

  // 1) Tenta broadcast via Worker (envia para o privado + todos os grupos ativados com /ativargrupo)
  const bUrl = String(env?.TELEGRAM_BROADCAST_URL || DEFAULT_BROADCAST_URL).trim();
  if (bUrl) {
    try {
      const authHash = createHash('sha256').update(token).digest('hex');
      const bRes = await fetch(bUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bot-Auth': authHash,
        },
        body: JSON.stringify({ text: bodyText }),
        signal: AbortSignal.timeout(9000),
      });
      if (bRes.ok) {
        const data = await bRes.json().catch(() => null);
        if (data?.sent > 0) {
          console.log(`[TELEGRAM] Alerta enviado com sucesso (${data.sent}/${data.targets} chats).`);
          return { sent: true, targets: data.targets, via: 'worker' };
        }
      } else {
        console.warn(`[TELEGRAM] Broadcast Worker HTTP ${bRes.status}; a usar envio direto.`);
      }
    } catch (err) {
      console.warn(`[TELEGRAM] Falha no broadcast Worker (${redact(err?.message || err)}); a usar envio direto.`);
    }
  }

  // 2) Fallback direto via Bot API (suporta múltiplos IDs separados por vírgula)
  const ids = chatId.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  let sentCount = 0;
  for (const tid of ids) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tid,
          text: bodyText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) sentCount++;
      else console.warn(`[TELEGRAM] Falha HTTP ${res.status} ao enviar alerta.`);
    } catch (err) {
      console.warn(`[TELEGRAM] Erro ao enviar alerta: ${redact(err?.message || err)}`);
    }
  }
  if (sentCount > 0) {
    console.log(`[TELEGRAM] Alerta enviado com sucesso (${sentCount}/${ids.length} direto).`);
    return { sent: true, targets: ids.length, via: 'direct' };
  }
  return { sent: false, reason: 'send_failed' };
}
