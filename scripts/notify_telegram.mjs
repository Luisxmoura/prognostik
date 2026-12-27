// Alertas automáticos do Prognostik (Telegram + feed local alerts.json, 0 €).
// Nunca imprime tokens ou chat IDs em logs.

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

export function buildAlertMessages({
  settled = [],
  newPicks = [],
  newTickets = [],
  agentsState = { agents: [] },
  contextMatches = {},
  events = [],
  goldNew = null,
  goldSettled = [],
  now = Date.now(),
}) {
  const alerts = [];
  const lines = [];
  const agById = new Map((agentsState?.agents || []).map((a) => [a.id, a]));
  const fmtDt = (iso) => {
    try {
      return new Date(iso).toLocaleString('pt-PT', {
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Europe/Lisbon',
      });
    } catch {
      return '';
    }
  };

  // 0) Aposta de Ouro & Dobradinha de Ouro do dia (novas)
  if (goldNew?.ouro) {
    const o = goldNew.ouro;
    const dt = o.commenceTime ? fmtDt(o.commenceTime) : '';
    const title = `👑 Aposta de Ouro (${o.date || ''})`;
    const body = `${o.label} (${o.home} - ${o.away}${o.league ? ` · ${o.league}` : ''}) @${Number(o.odd).toFixed(2)}${dt ? ` · 🕒 ${dt}` : ''} · Prob. ${(Number(o.pModel || 0) * 100).toFixed(1)}% · Fund. ${o.fundScore ?? '—'}/100${o.consensus ? ` · ${o.consensus} agentes` : ''}${o.reasons?.[0] ? ` · ${o.reasons[0]}` : ''}`;
    alerts.push({
      id: `gold_new_${o.id}`,
      type: 'gold',
      at: now,
      title,
      body,
      badge: '👑 Aposta Ouro',
    });
    lines.push(`<b>${esc(title)}</b>\n${esc(body)}`);
  }
  if (goldNew?.dobradinha) {
    const d = goldNew.dobradinha;
    const legsJoined = (d.legs || [])
      .map((l) => `• ${l.label} (${l.home} - ${l.away}) @${Number(l.odd).toFixed(2)}`)
      .join(' | ');
    const title = `⚡ Dobradinha de Ouro @${Number(d.odd).toFixed(2)} (${d.date || ''})`;
    const body = `${legsJoined} · Prob. ${(Number(d.pModel || 0) * 100).toFixed(1)}% · Fund. ${d.avgFund ?? '—'}/100`;
    alerts.push({
      id: `gold_new_${d.id}`,
      type: 'gold',
      at: now,
      title,
      body,
      badge: '⚡ Dobradinha',
    });
    lines.push(`<b>${esc(title)}</b>\n${esc(body)}`);
  }

  // 0b) Resultados da Aposta de Ouro & Dobradinha de Ouro (GREEN / RED / VOID)
  for (const x of (goldSettled || [])) {
    const ic = x.status === 'GREEN' ? '🟢' : x.status === 'RED' ? '🔴' : '⚪';
    const isDob = x.kind === 'dobradinha' || Array.isArray(x.legs);
    if (isDob) {
      const legSummary = (x.legs || [])
        .map((l) => {
          const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : '⏳';
          return `${lic} ${l.label} (${l.home} - ${l.away}${l.score ? ` · 🏁 ${l.score}` : ''})`;
        })
        .join(' | ');
      const title = `${ic} Dobradinha de Ouro: ${x.status} (${x.date || ''})`;
      const body = `@${Number(x.odd).toFixed(2)} · ${legSummary}`;
      alerts.push({
        id: `gold_set_${x.id}_${x.status}`,
        type: 'gold_settled',
        at: now,
        title,
        body,
        badge: `${ic} Dobradinha ${x.status}`,
      });
      lines.push(`<b>${esc(title)}</b>\n${esc(body)}`);
    } else {
      const title = `${ic} Aposta de Ouro: ${x.status} (${x.date || ''})`;
      const body = `${x.label} (${x.home} - ${x.away}) @${Number(x.odd).toFixed(2)}${x.score ? ` · 🏁 ${x.score}` : ''}`;
      alerts.push({
        id: `gold_set_${x.id}_${x.status}`,
        type: 'gold_settled',
        at: now,
        title,
        body,
        badge: `${ic} Ouro ${x.status}`,
      });
      lines.push(`<b>${esc(title)}</b>\n${esc(body)}`);
    }
  }

  // 1) Previsões pré-jogo dos agentes (agrupadas por agente — todas as picks do lançamento)
  const byAgentNew = new Map();
  for (const x of [...newPicks, ...newTickets]) {
    if (!x || x.legacy) continue;
    const aid = x.agentId || (Array.isArray(x.legs) ? 'combinadas' : 'valor');
    if (!byAgentNew.has(aid)) byAgentNew.set(aid, []);
    byAgentNew.get(aid).push(x);
  }
  const dayKey = new Date(now).toISOString().slice(0, 10);
  for (const [aid, items] of byAgentNew.entries()) {
    const agName = AGENT_NAMES[aid] || agById.get(aid)?.name || aid;
    const hasHigh = items.some((x) => Number(x.fundScore ?? 0) >= 68 || x.stakeTier === 'alta' || Number(x.ev ?? 0) >= 0.045);
    const badge = hasHigh ? '🔥 Alta convicção' : '🩺 Pré-jogo';
    if (items.length === 1) {
      const x = items[0];
      const isCombo = Array.isArray(x.legs);
      const title = isCombo ? `${agName}: ${x.title}` : `${agName}: ${x.label}`;
      const matchTxt = isCombo ? `${x.legs.length} jogos` : `${x.home} - ${x.away}`;
      const dt = !isCombo && x.commenceTime ? fmtDt(x.commenceTime) : '';
      const fundTxt = x.fundScore != null ? ` · Fund. ${x.fundScore}/100` : '';
      const reason = !isCombo && x.scouting?.reasons?.[0] ? ` · ${x.scouting.reasons[0]}` : '';
      const body = `${matchTxt}${dt ? ` · 🕒 ${dt}` : ''} @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€${fundTxt}${reason}`;
      alerts.push({
        id: `conv_${x.id}`,
        type: 'conviction',
        at: now,
        title,
        body,
        badge,
      });
      lines.push(`${hasHigh ? '🔥' : '🩺'} <b>${esc(title)}</b>\n${esc(body)}`);
      continue;
    }
    const itemLines = items.slice(0, 8).map((x) => {
      const isCombo = Array.isArray(x.legs);
      const fundTxt = x.fundScore != null ? ` · Fund. ${x.fundScore}/100` : '';
      if (isCombo) {
        const legTxt = (x.legs || []).map((l) => `${l.label} @${Number(l.odd).toFixed(2)}`).join(' + ');
        return `• ${x.title} (${legTxt}) @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€${fundTxt}`;
      }
      const dt = x.commenceTime ? fmtDt(x.commenceTime) : '';
      const reason = x.scouting?.reasons?.[0] ? ` · ${x.scouting.reasons[0]}` : '';
      return `• ${x.label} (${x.home} - ${x.away}${dt ? ` · 🕒 ${dt}` : ''}) @${Number(x.odd).toFixed(2)} · Stake ${Number(x.stake).toFixed(2)}€${fundTxt}${reason}`;
    });
    const title = `${agName} — Previsões Pré-Jogo (${items.length} · boletim médico verificado)`;
    const body = itemLines.join('\n');
    alerts.push({
      id: `batch_${aid}_${dayKey}_${items[0].id}`,
      type: 'conviction',
      at: now,
      title,
      body,
      badge,
    });
    lines.push(`${hasHigh ? '🔥' : '🩺'} <b>${esc(title)}</b>\n${esc(body)}`);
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
    alerts.push({
      id: `set_${x.id}_${x.status}`,
      type: 'settled',
      at: now,
      title,
      body,
      badge: `${ic} ${x.status}`,
    });
    lines.push(`${ic} <b>${esc(x.status)} ${esc(pnlTxt)}</b> — ${esc(agName)}\n${esc(body)}`);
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
    alerts.push({
      id: ci.id,
      type: 'injury',
      at: now,
      title,
      body,
      badge: '🚑 Baixa crítica',
    });
    lines.push(`🚑 <b>${esc(title)}</b>\n${esc(body)}`);
  }

  const telegramText = lines.length
    ? `<b>📊 Prognostik — Atualização</b>\n\n${lines.join('\n\n')}`
    : '';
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
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 3900),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.warn(`[TELEGRAM] Falha HTTP ${res.status} ao enviar alerta.`);
      return { sent: false, reason: `http_${res.status}` };
    }
    console.log('[TELEGRAM] Alerta enviado com sucesso.');
    return { sent: true };
  } catch (err) {
    console.warn(`[TELEGRAM] Erro ao enviar alerta: ${redact(err?.message || err)}`);
    return { sent: false, reason: 'network_error' };
  }
}
