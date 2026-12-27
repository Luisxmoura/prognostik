// Cloudflare Worker — Consultor IA gratuito sem expor chaves no GitHub Pages
// Suporta dois motores automaticamente:
//   1) Se env.GEMINI_API_KEY existir como Secret -> usa Gemini 2.5 Flash
//   2) Caso contrário -> usa Cloudflare Workers AI (env.AI): Google Gemma 4 26B A4B (thinking off) -> Llama 3.3 70B FP8 -> Llama 3.1 8B Fast

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const WORKERS_AI_MODELS = [
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct-fast',
];
const MAX_BODY_BYTES = 48000;
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

const ipBuckets = new Map();

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === 'https://luisxmoura.github.io') return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Prognostik-Invite, X-Prognostik-Sync',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(origin ? corsHeaders(origin) : {}),
    },
  });
}

function safeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a));
  const eb = new TextEncoder().encode(String(b));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

function checkRateLimit(ip) {
  const now = Date.now();
  const prev = (ipBuckets.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (prev.length >= RATE_LIMIT_MAX) {
    ipBuckets.set(ip, prev);
    return false;
  }
  prev.push(now);
  ipBuckets.set(ip, prev);
  if (ipBuckets.size > 2000) {
    for (const [k, arr] of ipBuckets.entries()) {
      const fresh = arr.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (!fresh.length) ipBuckets.delete(k);
      else ipBuckets.set(k, fresh);
    }
  }
  return true;
}

function sanitizeContents(rawContents) {
  if (!Array.isArray(rawContents)) return [];
  return rawContents
    .slice(-10)
    .map((m) => {
      const role = m?.role === 'model' ? 'model' : 'user';
      const txt = String(m?.parts?.[0]?.text ?? m?.text ?? '').slice(0, 2000).trim();
      return txt ? { role, parts: [{ text: txt }] } : null;
    })
    .filter(Boolean);
}

async function runGemini(systemPrompt, contents, apiKey) {
  const body = {
    contents,
    generationConfig: {
      temperature: 0.45,
      maxOutputTokens: 950,
    },
  };
  if (systemPrompt) {
    body.system_instruction = { parts: [{ text: systemPrompt }] };
  }
  const res = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': String(apiKey).trim(),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!text) throw new Error('Gemini devolveu resposta vazia.');
  return { text, provider: GEMINI_MODEL };
}

async function runWorkersAI(systemPrompt, contents, aiBinding) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  for (const m of contents) {
    messages.push({
      role: m.role === 'model' ? 'assistant' : 'user',
      content: m.parts[0].text,
    });
  }
  let lastErr = null;
  for (const model of WORKERS_AI_MODELS) {
    try {
      const opts = {
        messages,
        max_tokens: 950,
        temperature: 0.45,
      };
      // Gemma 4 has thinking mode ON by default on Workers AI; disable it so it doesn't exhaust max_tokens
      if (model.includes('gemma-4')) {
        opts.chat_template_kwargs = { enable_thinking: false };
      }
      const out = await aiBinding.run(model, opts);
      const rawText = out?.choices?.[0]?.message?.content || out?.response || '';
      const text = String(rawText).replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
      if (text) {
        return { text, provider: model };
      }
      lastErr = new Error(`${model} devolveu resposta vazia`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Workers AI indisponível.');
}

const SITE_BASE = 'https://luisxmoura.github.io/prognostik';
const EUROLEAGUE_LIVE_URL = 'https://feeds.incrowdsports.com/provider/euroleague-feeds/v2/competitions/E/seasons/E2026/games?limit=400';
const TG_ESPN_LEAGUES = [
  { path: 'basketball/nba', sport: 'B', league: 'NBA' },
  { path: 'soccer/por.1', sport: 'F', league: 'Primeira Liga' },
  { path: 'soccer/eng.1', sport: 'F', league: 'Premier League' },
  { path: 'soccer/esp.1', sport: 'F', league: 'La Liga' },
  { path: 'soccer/ita.1', sport: 'F', league: 'Serie A' },
  { path: 'soccer/ger.1', sport: 'F', league: 'Bundesliga' },
  { path: 'soccer/fra.1', sport: 'F', league: 'Ligue 1' },
];

const escTg = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const normTg = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

async function fetchSiteJson(file) {
  const res = await fetch(`${SITE_BASE}/${file}`, {
    cf: { cacheTtl: 30 },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return null;
  return res.json();
}

async function replyTg(chatId, html, token) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(html || '').slice(0, 3900),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(8000),
  });
  return res.ok;
}

const TG_GROUPS_KEY = 'tg_groups_v1';

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str ?? '')));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getOwnerChatIds(env) {
  return String(env?.TELEGRAM_CHAT_ID || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function loadTgGroups(env) {
  if (!env?.SYNC_KV) return [];
  try {
    const raw = await env.SYNC_KV.get(TG_GROUPS_KEY, { type: 'json' });
    return Array.isArray(raw) ? raw.filter((g) => g && g.id) : [];
  } catch {
    return [];
  }
}

async function saveTgGroups(env, list) {
  if (!env?.SYNC_KV) return false;
  const clean = list
    .filter((g) => g && g.id)
    .slice(0, 20)
    .map((g) => ({
      id: String(g.id),
      title: String(g.title || 'Grupo').slice(0, 80),
      addedAt: Number(g.addedAt) || Date.now(),
    }));
  await env.SYNC_KV.put(TG_GROUPS_KEY, JSON.stringify(clean));
  return true;
}

async function handleTelegramBroadcast(request, env) {
  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return json({ error: 'TELEGRAM_BOT_TOKEN não configurado.' }, 503, '');

  const expectedAuth = await sha256Hex(token);
  const provided = (request.headers.get('X-Bot-Auth') || '').trim().toLowerCase();
  if (!provided || !safeEqual(provided, expectedAuth)) {
    return json({ error: 'Não autorizado.' }, 401, '');
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'JSON inválido.' }, 400, '');
  }
  const msgList = Array.isArray(payload?.messages)
    ? payload.messages.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 10)
    : (payload?.text ? [String(payload.text).trim()] : []);
  if (!msgList.length) return json({ ok: true, targets: 0, sent: 0, failed: 0 }, 200, '');

  const groups = await loadTgGroups(env);
  const targets = [...new Set([...getOwnerChatIds(env), ...groups.map((g) => String(g.id))])];
  let sent = 0;
  let failed = 0;
  for (const tid of targets) {
    for (let i = 0; i < msgList.length; i++) {
      try {
        const ok = await replyTg(tid, msgList[i], token);
        if (ok) sent++;
        else failed++;
      } catch {
        failed++;
      }
      if (i < msgList.length - 1) await new Promise((r) => setTimeout(r, 150));
    }
  }
  return json({ ok: true, targets: targets.length, sent, failed }, 200, '');
}

async function handleTelegramUpdate(request, env) {
  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return json({ error: 'TELEGRAM_BOT_TOKEN não configurado no Worker.' }, 503, '');

  const whSecret = String(env?.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (whSecret) {
    const provided = (request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '').trim();
    if (!provided || !safeEqual(provided, whSecret)) {
      return json({ error: 'Webhook secret inválido.' }, 401, '');
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return json({ ok: true }, 200, '');
  }
  const msg = update?.message || update?.edited_message;
  const chatId = String(msg?.chat?.id || '').trim();
  const fromId = String(msg?.from?.id || '').trim();
  const chatType = String(msg?.chat?.type || 'private');
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const rawText = String(msg?.text || '').trim();
  if (!chatId || !rawText) return json({ ok: true }, 200, '');

  const ownerIds = getOwnerChatIds(env);
  const isOwner = ownerIds.length === 0 || ownerIds.some((id) => safeEqual(fromId, id) || (!isGroup && safeEqual(chatId, id)));
  const cmd = rawText.split(/\s+/)[0].toLowerCase().replace(/@[a-z0-9_]+$/i, '');

  // Comandos de gestão de grupos (apenas proprietário)
  if (cmd === '/ativargrupo') {
    if (!isOwner) {
      await replyTg(chatId, '🔒 Apenas o proprietário do Prognostik pode ativar grupos.', token);
      return json({ ok: true }, 200, '');
    }
    if (!isGroup) {
      await replyTg(chatId, 'ℹ️ Adiciona o <b>@PrognostikBot</b> ao teu grupo e escreve <code>/ativargrupo</code> lá dentro!', token);
      return json({ ok: true }, 200, '');
    }
    const groups = await loadTgGroups(env);
    const title = String(msg?.chat?.title || 'Grupo').slice(0, 80);
    const next = [...groups.filter((g) => !safeEqual(String(g.id), chatId)), { id: chatId, title, addedAt: Date.now() }];
    const saved = await saveTgGroups(env, next);
    if (!saved) {
      await replyTg(chatId, '⚠️ Armazenamento KV indisponível neste momento.', token);
      return json({ ok: true }, 200, '');
    }
    await replyTg(
      chatId,
      [
        `✅ <b>Grupo ativado: ${escTg(title)}</b>`,
        '',
        'Este grupo passa a receber automaticamente:',
        '• 👑 Aposta de Ouro, ⚡ Dobradinha &amp; 🎰 Euromilhões',
        '• 🩺 Previsões pré-jogo de cada agente',
        '• 🟢 GREEN / 🔴 RED assim que terminam',
        '',
        'Comandos: /apostas · /ouro · /euromilhoes · /resumo · /hoje · /jogo · /agentes · /aovivo',
        '💬 Para perguntar à IA no grupo, escreve <code>@PrognostikBot &lt;pergunta&gt;</code> ou responde a uma mensagem do bot.',
      ].join('\n'),
      token
    );
    return json({ ok: true }, 200, '');
  }

  if (cmd === '/desativargrupo') {
    if (!isOwner) {
      await replyTg(chatId, '🔒 Apenas o proprietário do Prognostik pode gerir grupos.', token);
      return json({ ok: true }, 200, '');
    }
    if (!isGroup) {
      await replyTg(chatId, 'ℹ️ Usa <code>/desativargrupo</code> dentro do grupo que queres desligar.', token);
      return json({ ok: true }, 200, '');
    }
    const groups = await loadTgGroups(env);
    const next = groups.filter((g) => !safeEqual(String(g.id), chatId));
    await saveTgGroups(env, next);
    await replyTg(chatId, '🔕 <b>Grupo desativado.</b> Este grupo deixou de receber alertas automáticos.', token);
    return json({ ok: true }, 200, '');
  }

  if (cmd === '/grupos') {
    if (!isOwner) {
      await replyTg(chatId, '🔒 Apenas o proprietário do Prognostik pode ver os grupos ativos.', token);
      return json({ ok: true }, 200, '');
    }
    const groups = await loadTgGroups(env);
    const txt = groups.length
      ? `👥 <b>Grupos ativos (${groups.length})</b>\n\n${groups.map((g) => `• <b>${escTg(g.title)}</b> (<code>${escTg(g.id)}</code>)`).join('\n')}`
      : '👥 Ainda não há grupos ativos. Adiciona o bot a um grupo e escreve <code>/ativargrupo</code> lá dentro.';
    await replyTg(chatId, txt, token);
    return json({ ok: true }, 200, '');
  }

  const groups = isGroup ? await loadTgGroups(env) : [];
  const isAllowedGroup = isGroup && groups.some((g) => safeEqual(String(g.id), chatId));
  const isAllowedChat = (!isGroup && isOwner) || isAllowedGroup || (isGroup && ownerIds.some((id) => safeEqual(chatId, id)));
  if (!isAllowedChat) {
    if (!isGroup || rawText.startsWith('/')) {
      await replyTg(chatId, '🔒 Este bot é privado do proprietário do Prognostik.', token);
    }
    return json({ ok: true }, 200, '');
  }

  // Em grupos, só responde a comandos, menções @PrognostikBot ou respostas a mensagens do bot
  if (isGroup) {
    const isMention = /@prognostikbot\b/i.test(rawText);
    const isReplyToBot = msg?.reply_to_message?.from?.is_bot === true;
    if (!rawText.startsWith('/') && !isMention && !isReplyToBot) {
      return json({ ok: true }, 200, '');
    }
  }
  const cleanText = rawText.replace(/@prognostikbot\b/gi, '').trim() || rawText;

  try {
    if (cmd === '/start' || cmd === '/ajuda' || cmd === '/help') {
      const help = [
        '🤖 <b>Prognostik Bot — Comandos</b>',
        '',
        '/resumo — Retrospetiva do dia e revisão das apostas de amanhã',
        '/apostas — Apostas de hoje por convicção e confiança',
        '/hoje — Jogos das próximas 24h e picks dos agentes',
        '/ouro — Aposta Ouro, Dobradinha (~2x) e histórico',
        '/euromilhoes — Combinada jackpot (alta prob. + odd alta)',
        '/jogo &lt;equipa&gt; — Ficha rápida (odds, 11, lesões e H2H)',
        '/agentes — Banca combinada, ranking, ROI e CLV',
        '/combinadas — As 5 combinadas guardadas mais recentes',
        '/aovivo — Jogos a decorrer agora (ESPN + EuroLeague)',
        '/alertas — Últimos alertas (convicção, fechos, baixas)',
        ...(isOwner ? ['', '<b>Gestão de grupos (admin):</b>', '/ativargrupo · /desativargrupo · /grupos'] : []),
        '',
        isGroup
          ? '💬 Para perguntar à IA neste grupo, escreve <code>@PrognostikBot &lt;pergunta&gt;</code> ou responde a uma mensagem do bot.'
          : '💬 Ou escreve qualquer pergunta livre (ex.: <i>"analisa Arsenal"</i>, <i>"lesões Hawks"</i>, <i>"melhor aposta hoje"</i>) para falar com a IA!',
      ].join('\n');
      await replyTg(chatId, help, token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/resumo' || cmd === '/retrospetiva') {
      const agData = await fetchSiteJson('agents.json');
      const r = agData?.lastRetrospective;
      if (!r) {
        await replyTg(chatId, '🌙 A primeira retrospetiva diária corre automaticamente às <b>23:55 UTC</b> (com revisão de onze, lesões e odds para o dia seguinte).', token);
        return json({ ok: true }, 200, '');
      }
      const dShort = r.date ? `${r.date.slice(8, 10)}/${r.date.slice(5, 7)}` : '';
      const pnlTxt = `${r.pnl >= 0 ? '+' : ''}${Number(r.pnl || 0).toFixed(2)}€`;
      const gIc = (s) => (s === 'GREEN' ? '🟢' : s === 'RED' ? '🔴' : s === 'VOID' ? '⚪' : '⏳');
      const agLines = (r.agents || []).map((a) => `${a.icon} <b>${escTg(a.name)}</b>: ${a.greens}G/${a.reds}R (${a.pnl >= 0 ? '+' : ''}${Number(a.pnl || 0).toFixed(2)}€) · ${Number(a.bankCurrent).toFixed(2)}€`);
      const rc = r.recheck;
      const rcBlocks = rc ? [
        '━━━━━━━━━━━━━━',
        '',
        '🔎 <b>REVISÃO DE AMANHÃ</b>',
        `✅ ${rc.confirmedCount || 0} confirmadas  |  🔧 ${(rc.adjusted || []).length} ajustadas  |  🚫 ${(rc.cancelled || []).length} anuladas`,
        ...(rc.adjusted || []).slice(0, 5).map((x) => `🔧 <b>${escTg(x.label)}</b> — ${escTg(x.reason)}`),
        ...(rc.cancelled || []).slice(0, 5).map((x) => `🚫 <b>${escTg(x.label)}</b> — anulada (${escTg(x.reason)})`),
      ] : [];
      const out = [
        `🌙 <b>RETROSPETIVA DO DIA</b>${dShort ? ` · ${escTg(dShort)}` : ''}`,
        '',
        `📊 <b>${r.greens}G / ${r.reds}R</b> · <b>${pnlTxt}</b> · Banca <b>${Number(r.totalBank).toFixed(2)}€</b>`,
        ...(r.bestAgent ? [`🏆 Destaque: ${r.bestAgent.icon} <b>${escTg(r.bestAgent.name)}</b> (${r.bestAgent.pnl >= 0 ? '+' : ''}${Number(r.bestAgent.pnl).toFixed(2)}€)`] : []),
        ...(r.gold ? [`👑 Ouro: ${gIc(r.gold.ouroStatus)} ${escTg(r.gold.ouroStatus || '⏳')}  |  ⚡ Dobr.: ${gIc(r.gold.dobStatus)} ${escTg(r.gold.dobStatus || '⏳')}`] : []),
        '',
        ...agLines,
        ...(rcBlocks.length ? ['', ...rcBlocks] : []),
      ].join('\n');
      await replyTg(chatId, out, token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/apostas' || cmd === '/picks') {
      const arg = normTg(rawText.replace(/^\/(?:apostas|picks)(?:@[a-z0-9_]+)?\s*/i, '').trim());
      const tokens = arg ? arg.split(/\s+/) : [];
      const showAll = tokens.includes('todos') || tokens.includes('semana') || tokens.includes('tudo');
      const aliasMap = {
        conservador: 'conservador', cons: 'conservador',
        valor: 'valor', ev: 'valor', cacador: 'valor',
        futebol: 'futebol', fut: 'futebol', soccer: 'futebol',
        basket: 'basket', nba: 'basket', basquetebol: 'basket',
        combinadas: 'combinadas', comb: 'combinadas', dupla: 'combinadas', tripla: 'combinadas',
      };
      const agTok = tokens.find((t) => t !== 'todos' && t !== 'semana' && t !== 'tudo' && t !== 'hoje') || '';
      const filterId = agTok ? (aliasMap[agTok] || agTok) : '';
      const [sim, agData] = await Promise.all([fetchSiteJson('sim.json'), fetchSiteJson('agents.json')]);
      const agentsList = agData?.agents || [];
      const agById = new Map(agentsList.map((a) => [a.id, a]));
      const order = ['conservador', 'valor', 'futebol', 'basket', 'combinadas'];
      const nowMs = Date.now();
      const cutoff = nowMs - 3 * 36e5;
      const cleanLbl = (lbl) => String(lbl ?? '').replace(/^Dupla Hipótese\s+/i, '').replace(/\s*\(Empate Anula\)\s*$/i, '').replace(/\s*\(BTTS\)\s*$/i, '').trim();
      const isTodayTg = (iso) => {
        const ms = Date.parse(iso || '');
        if (!Number.isFinite(ms)) return false;
        try {
          const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' });
          const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit', hour12: false });
          const mDay = dayFmt.format(new Date(ms));
          if (mDay === dayFmt.format(new Date(nowMs))) return true;
          if (mDay === dayFmt.format(new Date(nowMs + 864e5))) {
            const [hh, mm] = timeFmt.format(new Date(ms)).split(':').map(Number);
            return hh < 5 || (hh === 5 && mm <= 30);
          }
          return false;
        } catch {
          return ms >= cutoff && ms <= nowMs + 24 * 36e5;
        }
      };
      const convInfo = (x) => {
        const confPct = Math.round(Number(x?.fundScore ?? x?.conf ?? ((Number(x?.pModel) || 0.5) * 100)));
        const rawT = String(x?.stakeTier || '').toLowerCase();
        const tier = (rawT === 'alta' || rawT === 'media' || rawT === 'moderada') ? rawT : (confPct >= 68 ? 'alta' : confPct >= 55 ? 'media' : 'moderada');
        const rank = tier === 'alta' ? 3 : tier === 'media' ? 2 : 1;
        const icon = tier === 'alta' ? '🔥' : tier === 'media' ? '⚡' : '🛡️';
        const label = tier === 'alta' ? 'Alta' : tier === 'media' ? 'Média' : 'Moderada';
        return { rank, icon, label, confPct };
      };
      const fmtShortTg = (iso) => {
        if (!iso) return '';
        try {
          const ms = Date.parse(iso);
          if (!Number.isFinite(ms)) return '';
          const hh = new Date(ms).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
          const key = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
          if (key(ms) === key(nowMs)) return `Hoje ${hh}`;
          if (key(ms) === key(nowMs + 864e5)) return `Amanhã ${hh}`;
          const wd = new Date(ms).toLocaleDateString('pt-PT', { weekday: 'short', timeZone: 'Europe/Lisbon' }).replace('.', '');
          return `${wd ? wd[0].toUpperCase() + wd.slice(1) : ''} ${hh}`;
        } catch {
          return '';
        }
      };
      const nums = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];

      const byAg = new Map();
      let futureCount = 0;
      for (const p of sim?.picks || []) {
        if (p.legacy || p.status !== 'PENDING') continue;
        const tm = Date.parse(p.commenceTime || '');
        if (Number.isFinite(tm) && tm < cutoff) continue;
        const aid = p.agentId || 'valor';
        if (filterId && aid !== filterId) continue;
        if (!showAll && !isTodayTg(p.commenceTime)) { futureCount++; continue; }
        if (!byAg.has(aid)) byAg.set(aid, []);
        byAg.get(aid).push(p);
      }
      for (const tk of sim?.tickets || []) {
        if (tk.legacy || tk.status !== 'PENDING') continue;
        const aid = tk.agentId || 'combinadas';
        if (filterId && aid !== filterId) continue;
        if (!showAll && (tk.legs || []).some((l) => l.commenceTime && !isTodayTg(l.commenceTime))) { futureCount++; continue; }
        if (!byAg.has(aid)) byAg.set(aid, []);
        byAg.get(aid).push(tk);
      }

      const targetIds = order.filter((id) => byAg.get(id)?.length);
      if (!targetIds.length) {
        const hint = filterId ? ` para <b>${escTg(filterId)}</b>` : '';
        const futHint = futureCount > 0 ? `\nHá <b>${futureCount}</b> aposta(s) agendada(s) para os próximos dias — usa <code>/apostas todos</code>.` : '';
        await replyTg(chatId, `🤖 Sem apostas de <b>hoje</b>${hint}.${futHint}\nUsa <code>/ouro</code> ou <code>/hoje</code> para ver as sugestões do dia.`, token);
        return json({ ok: true }, 200, '');
      }

      for (let ai = 0; ai < targetIds.length; ai++) {
        const aid = targetIds[ai];
        const ag = agById.get(aid);
        const items = byAg.get(aid).sort((a, b) => {
          const ca = convInfo(a), cb = convInfo(b);
          return (cb.rank - ca.rank) || (cb.confPct - ca.confPct) || ((Number(b.ev) || 0) - (Number(a.ev) || 0));
        });
        const isCombos = items.every((x) => Array.isArray(x.legs));
        const cap = isCombos ? 4 : 8;
        const shown = items.slice(0, cap);
        const countTxt = isCombos
          ? `${items.length} ${items.length === 1 ? 'combinada' : 'combinadas'}`
          : `${items.length} ${items.length === 1 ? 'aposta' : 'apostas'}`;
        const scopeLbl = showAll ? 'Todas' : 'Hoje';
        const header = `${ag?.icon || '🤖'} <b>${escTg((ag?.name || aid).toUpperCase())}</b> · ${countTxt} (${scopeLbl})${ag ? ` · ${(+ag.bankCurrent || 100).toFixed(2)}€` : ''}\n🩺 <i>Ordenado por convicção e confiança</i>`;
        const blocks = shown.map((x, idx) => {
          const ci = convInfo(x);
          const convLine = `${ci.icon} <b>${ci.label}</b> · Conf. <b>${ci.confPct}%</b>`;
          if (Array.isArray(x.legs)) {
            const legLines = x.legs.map((l, li) => {
              const dt = fmtShortTg(l.commenceTime);
              return `${nums[li] || `<b>${li + 1}.</b>`} ${escTg(l.home)} vs ${escTg(l.away)}\n👉 <b>${escTg(cleanLbl(l.label))}</b> (@${(+l.odd).toFixed(2)}${dt ? ` · ${escTg(dt)}` : ''})`;
            });
            return `${legLines.join('\n\n')}\n\n💰 Odd total <b>@${(+x.odd).toFixed(2)}</b>  |  💶 ${(+x.stake).toFixed(2)}€\n${convLine}`;
          }
          const dt = fmtShortTg(x.commenceTime);
          return `<b>${idx + 1}.</b> ${escTg(x.home)} vs ${escTg(x.away)}\n👉 <b>${escTg(cleanLbl(x.label))}</b>\n💰 <b>@${(+x.odd).toFixed(2)}</b>  |  💶 ${(+x.stake).toFixed(2)}€${dt ? `  |  🕒 ${escTg(dt)}` : ''}\n${convLine}`;
        });
        await replyTg(chatId, `${header}\n\n${blocks.join('\n\n')}`.slice(0, 3900), token);
        if (ai < targetIds.length - 1) await new Promise((r) => setTimeout(r, 150));
      }
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/agentes' || cmd === '/banca') {
      const agData = await fetchSiteJson('agents.json');
      const agents = [...(agData?.agents || [])].sort((a, b) => (+b.bankCurrent || 100) - (+a.bankCurrent || 100));
      if (!agents.length) {
        await replyTg(chatId, 'Sem dados de agentes disponíveis neste momento.', token);
        return json({ ok: true }, 200, '');
      }
      const totStart = agents.reduce((s, a) => s + (+a.bankStart || 100), 0);
      const totBank = agents.reduce((s, a) => s + (+a.bankCurrent || 100), 0);
      const totPnl = totBank - totStart;
      const lines = [
        `💼 <b>Banca Combinada:</b> ${totBank.toFixed(2)}€ (${totPnl >= 0 ? '+' : ''}${totPnl.toFixed(2)}€ vs ${totStart.toFixed(0)}€)`,
        '',
        ...agents.map((a, i) => {
          const st = a.stats || {};
          const pl = (+a.bankCurrent || 100) - (+a.bankStart || 100);
          const roi = st.staked ? `${st.roi >= 0 ? '+' : ''}${(st.roi * 100).toFixed(1)}%` : '—';
          const clv = st.clvCount ? ` · CLV ${st.clvAvg >= 0 ? '+' : ''}${(st.clvAvg * 100).toFixed(1)}%` : '';
          const rng = a.strategy?.mode === 'combos' ? '4€–8€' : '5€–10€';
          return `${i + 1}. ${a.icon || ''} <b>${escTg(a.name)}</b>: ${(+a.bankCurrent || 100).toFixed(2)}€ (${pl >= 0 ? '+' : ''}${pl.toFixed(2)}€)\n   ${st.greens || 0}G/${st.reds || 0}R · ROI ${roi}${clv} · Gestão ${rng}`;
        }),
      ];
      await replyTg(chatId, lines.join('\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/combinadas') {
      const ch = await fetchSiteJson('combos_history.json');
      const day = ch?.days?.[0];
      if (!day?.combos?.length) {
        await replyTg(chatId, 'Ainda não há combinadas guardadas.', token);
        return json({ ok: true }, 200, '');
      }
      const lines = [`🎯 <b>5 Combinadas Guardadas (${escTg(day.date)})</b>`, ''];
      for (const c of day.combos) {
        const ic = c.status === 'GREEN' ? '🟢' : c.status === 'RED' ? '🔴' : c.status === 'VOID' ? '⚪' : '⏳';
        const legsTxt = (c.legs || []).map((l) => `   • ${escTg(l.label)} (${escTg(l.home)} - ${escTg(l.away)}) @${(+l.odd).toFixed(2)}${l.score ? ` [${escTg(l.score)}]` : ''}`).join('\n');
        lines.push(`${ic} <b>#${c.idx} ${escTg(c.name)}</b> — Odd @${(+c.odd).toFixed(2)} (prob. ${((+c.pModel || 0) * 100).toFixed(1)}%)\n${legsTxt}`);
      }
      await replyTg(chatId, lines.join('\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/alertas') {
      const al = await fetchSiteJson('alerts.json');
      const list = (al?.alerts || []).slice(0, 5);
      if (!list.length) {
        await replyTg(chatId, 'Sem alertas registados neste momento.', token);
        return json({ ok: true }, 200, '');
      }
      const lines = ['🔔 <b>Últimos Alertas Prognostik</b>', '', ...list.map((a) => `<b>${escTg(a.title)}</b>\n${escTg(a.body)}`)];
      await replyTg(chatId, lines.join('\n\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/aovivo') {
      const liveList = [];
      const [espnRes, euRes] = await Promise.all([
        Promise.allSettled(
          TG_ESPN_LEAGUES.map(async (lg) => {
            const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${lg.path}/scoreboard`, { signal: AbortSignal.timeout(5000) });
            if (!r.ok) return [];
            const d = await r.json();
            const hits = [];
            for (const ev of d?.events || []) {
              const comp = ev?.competitions?.[0];
              if (comp?.status?.type?.state !== 'in') continue;
              const cs = comp?.competitors || [];
              if (cs.length !== 2) continue;
              const h = cs.find((c) => c.homeAway === 'home') || cs[0];
              const a = cs.find((c) => c.homeAway === 'away') || cs[1];
              hits.push(`🔴 <b>${escTg(lg.league)}</b>: ${escTg(h?.team?.shortDisplayName || h?.team?.displayName)} <b>${escTg(h?.score || '0')}-${escTg(a?.score || '0')}</b> ${escTg(a?.team?.shortDisplayName || a?.team?.displayName)} (${escTg(comp?.status?.displayClock || comp?.status?.type?.shortDetail || 'Ao vivo')})`);
            }
            return hits;
          })
        ),
        fetch(EUROLEAGUE_LIVE_URL, { signal: AbortSignal.timeout(5000) })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) =>
            (d?.data || [])
              .filter((g) => String(g?.status || '').toLowerCase() === 'live')
              .map((g) => `🔴 <b>EuroLeague</b>: ${escTg(g.home?.name)} <b>${g.home?.score ?? 0}-${g.away?.score ?? 0}</b> ${escTg(g.away?.name)} (${escTg(g.minute || 'Ao vivo')})`)
          )
          .catch(() => []),
      ]);
      for (const r of espnRes) if (r.status === 'fulfilled') liveList.push(...r.value);
      liveList.push(...(euRes || []));
      const out = liveList.length
        ? `📡 <b>Jogos ao Vivo Agora (${liveList.length})</b>\n\n${liveList.slice(0, 15).join('\n')}`
        : '📡 Sem jogos a decorrer neste momento nas ligas monitorizadas.';
      await replyTg(chatId, out, token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/ouro') {
      const [sim, odds, ctxData, combosHist] = await Promise.all([
        fetchSiteJson('sim.json'),
        fetchSiteJson('odds.json'),
        fetchSiteJson('context.json'),
        fetchSiteJson('combos_history.json'),
      ]);
      const goldDays = (combosHist?.days || []).filter((d) => d?.gold && (d.gold.ouro || d.gold.dobradinha));
      const latestGoldDay = goldDays[0] || null;
      const latestAgeMs = latestGoldDay ? Date.now() - (Date.parse(`${latestGoldDay.date}T00:00:00Z`) || 0) : Infinity;
      if (latestGoldDay && latestAgeMs <= 48 * 36e5) {
        const stBadge = (st) => (st === 'GREEN' ? '🟢 GREEN' : st === 'RED' ? '🔴 RED' : st === 'VOID' ? '⚪ VOID' : '⏳ Em jogo');
        const cleanLbl = (lbl) => String(lbl ?? '').replace(/^Dupla Hipótese\s+/i, '').replace(/\s*\(Empate Anula\)\s*$/i, '').replace(/\s*\(BTTS\)\s*$/i, '').trim();
        const fmtShortTg = (iso) => {
          if (!iso) return '';
          try {
            const ms = Date.parse(iso);
            const hh = new Date(ms).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
            const key = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
            if (key(ms) === key(Date.now())) return `Hoje ${hh}`;
            if (key(ms) === key(Date.now() + 864e5)) return `Amanhã ${hh}`;
            const wd = new Date(ms).toLocaleDateString('pt-PT', { weekday: 'short', timeZone: 'Europe/Lisbon' }).replace('.', '');
            return `${wd ? wd[0].toUpperCase() + wd.slice(1) : ''} ${hh}`;
          } catch {
            return '';
          }
        };
        const nums = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
        const spIco = { F: '⚽', B: '🏀', T: '🎾' };
        const blocks = [];
        const o = latestGoldDay.gold.ouro;
        const d = latestGoldDay.gold.dobradinha;
        if (o) {
          const dt = fmtShortTg(o.commenceTime);
          blocks.push([
            `👑 <b>APOSTA DE OURO</b> — ${stBadge(o.status)}`,
            '',
            `${spIco[o.sport] || '🏟️'} ${escTg(o.home)} vs ${escTg(o.away)}`,
            `👉 <b>${escTg(cleanLbl(o.label))}</b>`,
            `💰 <b>@${(+o.odd).toFixed(2)}</b>${dt ? `  |  🕒 ${escTg(dt)}` : ''}  |  📊 ${((+o.pModel || 0) * 100).toFixed(0)}%`,
            ...(o.score ? [`🏁 Resultado: <b>${escTg(o.score)}</b>`] : []),
          ].join('\n'));
        }
        if (d) {
          const legBlocks = (d.legs || []).map((l, i) => {
            const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : (nums[i] || `<b>${i + 1}.</b>`);
            const dt = fmtShortTg(l.commenceTime);
            return `${lic} ${escTg(l.home)} vs ${escTg(l.away)}\n👉 <b>${escTg(cleanLbl(l.label))}</b> (@${(+l.odd).toFixed(2)}${dt ? ` · ${escTg(dt)}` : ''})${l.score ? ` · 🏁 ${escTg(l.score)}` : ''}`;
          });
          blocks.push([
            `⚡ <b>DOBRADINHA DE OURO</b> · <b>@${(+d.odd).toFixed(2)}</b> — ${stBadge(d.status)}`,
            '',
            legBlocks.join('\n\n'),
          ].join('\n'));
        }
        const recent = goldDays.slice(0, 5);
        if (recent.length > 1) {
          let oG = 0, oR = 0, dG = 0, dR = 0;
          const hLines = [];
          for (const gd of recent) {
            const os = gd.gold?.ouro?.status;
            const ds = gd.gold?.dobradinha?.status;
            if (os === 'GREEN') oG++; else if (os === 'RED') oR++;
            if (ds === 'GREEN') dG++; else if (ds === 'RED') dR++;
            const oIc = os === 'GREEN' ? '🟢' : os === 'RED' ? '🔴' : os === 'VOID' ? '⚪' : '⏳';
            const dIc = ds === 'GREEN' ? '🟢' : ds === 'RED' ? '🔴' : ds === 'VOID' ? '⚪' : '⏳';
            hLines.push(`${escTg(gd.date.slice(8, 10))}/${escTg(gd.date.slice(5, 7))} · Ouro ${os ? oIc : '—'} · Dobr. ${ds ? dIc : '—'}`);
          }
          blocks.push([`📜 <b>HISTÓRICO</b> (${oG}G/${oR}R · ${dG}G/${dR}R)`, '', ...hLines].join('\n'));
        }
        if (latestGoldDay.gold?.euromilhoes) {
          const eu = latestGoldDay.gold.euromilhoes;
          blocks.push(`🎰 Euromilhões hoje: <b>@${(+eu.odd).toFixed(2)}</b> (${(eu.legs || []).length}J) — usa /euromilhoes`);
        }
        await replyTg(chatId, blocks.join('\n\n━━━━━━━━━━━━━━\n\n'), token);
        return json({ ok: true }, 200, '');
      }
      const now = Date.now();
      const maxT = now + 40 * 36e5;
      const pend = (sim?.picks || []).filter((p) => {
        if (p.legacy || p.status !== 'PENDING') return false;
        const t = Date.parse(p.commenceTime || '');
        return Number.isFinite(t) && t >= now - 15 * 60 * 1000 && t <= maxT;
      });
      // Contar consenso por evento+seleção
      const grp = new Map();
      for (const p of pend) {
        const k = `${p.eventId}:${p.market}:${p.side}`;
        const cur = grp.get(k) || { p, count: 0, agents: [] };
        cur.count++;
        cur.agents.push(p.agentId);
        grp.set(k, cur);
      }
      const sorted = [...grp.values()].sort(
        (a, b) => (b.count - a.count) || ((b.p.fundScore || 0) + (b.p.ev || 0) * 300) - ((a.p.fundScore || 0) + (a.p.ev || 0) * 300)
      );
      const best = sorted[0];
      if (!best) {
        await replyTg(chatId, '👑 Sem Aposta Ouro pendente nas próximas 40h — consulta /hoje para ver os jogos disponíveis.', token);
        return json({ ok: true }, 200, '');
      }
      const byEv = new Map();
      for (const item of sorted) {
        const eid = String(item.p.eventId || '');
        if (eid && !byEv.has(eid)) byEv.set(eid, item);
      }
      const uniq = [...byEv.values()];
      let dbl = null, dblDist = 1e9;
      for (let i = 0; i < uniq.length; i++) {
        for (let j = i + 1; j < uniq.length; j++) {
          const o = (+uniq[i].p.odd) * (+uniq[j].p.odd);
          const inBand = o >= 1.80 && o <= 2.45;
          const score = (inBand ? 0 : 10) + Math.abs(o - 2.00) - (uniq[i].count + uniq[j].count) * 0.08;
          if (score < dblDist) { dblDist = score; dbl = [uniq[i], uniq[j]]; }
        }
      }
      const combo = uniq.length >= 3 ? uniq.slice(0, 3) : (uniq.length === 2 ? uniq.slice(0, 2) : null);

      const p = best.p;
      const ctx = ctxData?.matches?.[String(p.eventId)];
      const dt = new Date(p.commenceTime).toLocaleString('pt-PT', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
      const lines = [
        '👑 <b>Aposta Ouro (Hoje / Amanhã)</b>',
        `<b>${escTg(p.label)}</b> · <b>@${(+p.odd).toFixed(2)}</b>`,
        `${escTg(p.home)} - ${escTg(p.away)} (${escTg(p.league || '')})`,
        `🕒 ${escTg(dt)} · Consenso: ${best.count} agente(s) (${escTg(best.agents.join(', '))})`,
        `📊 Fund. ${p.fundScore ?? '—'}/100 · Prob. ${((+p.pModel || 0) * 100).toFixed(1)}% · EV ${(+p.ev || 0) >= 0 ? '+' : ''}${((+p.ev || 0) * 100).toFixed(1)}%`,
      ];
      if (p.scouting?.reasons?.length) lines.push(`🎯 ${escTg(p.scouting.reasons.slice(0, 3).join(' · '))}`);
      if (ctx?.home?.injuryImpact?.critical || ctx?.away?.injuryImpact?.critical) {
        lines.push(`🚑 Casa: ${escTg(ctx.home?.injuryImpact?.summary || 'OK')}\n🚑 Fora: ${escTg(ctx.away?.injuryImpact?.summary || 'OK')}`);
      }
      if (dbl) {
        const dOdd = ((+dbl[0].p.odd) * (+dbl[1].p.odd)).toFixed(2);
        lines.push('', `⚡ <b>Dobradinha de Ouro (~2×) · @${dOdd}</b>`);
        for (const x of dbl) lines.push(`• ${escTg(x.p.label)} (${escTg(x.p.home)} - ${escTg(x.p.away)}) <b>@${(+x.p.odd).toFixed(2)}</b>`);
      }
      if (combo) {
        const cOdd = combo.reduce((pr, x) => pr * (+x.p.odd || 1), 1).toFixed(2);
        lines.push('', `🏆 <b>Combinada de Ouro (${combo.length} jogos) · @${cOdd}</b>`);
        for (const x of combo) lines.push(`• ${escTg(x.p.label)} (${escTg(x.p.home)} - ${escTg(x.p.away)}) <b>@${(+x.p.odd).toFixed(2)}</b>`);
      }
      await replyTg(chatId, lines.join('\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/euromilhoes' || cmd === '/jackpot') {
      const combosHist = await fetchSiteJson('combos_history.json');
      const euroDays = (combosHist?.days || []).filter((d) => d?.gold?.euromilhoes);
      const latest = euroDays[0] || null;
      const latestAgeMs = latest ? Date.now() - (Date.parse(`${latest.date}T00:00:00Z`) || 0) : Infinity;
      if (!latest || latestAgeMs > 72 * 36e5) {
        await replyTg(
          chatId,
          '🎰 O <b>Euromilhões Prognostik</b> do dia é gerado automaticamente no próximo ciclo (0 €).\n\nEnquanto isso, já podes gerar e personalizar (5J / 6J / 7J) no separador <b>🎯 Combinadas</b>:\nhttps://luisxmoura.github.io/prognostik/',
          token
        );
        return json({ ok: true }, 200, '');
      }
      const eu = latest.gold.euromilhoes;
      const oddNum = +eu.odd || 0;
      const stBadge = (st) => (st === 'GREEN' ? '🟢 GREEN' : st === 'RED' ? '🔴 RED' : st === 'VOID' ? '⚪ VOID' : '⏳ Em jogo');
      const cleanLbl = (lbl) => String(lbl ?? '').replace(/^Dupla Hipótese\s+/i, '').replace(/\s*\(Empate Anula\)\s*$/i, '').replace(/\s*\(BTTS\)\s*$/i, '').trim();
      const fmtShortTg = (iso) => {
        if (!iso) return '';
        try {
          const ms = Date.parse(iso);
          const hh = new Date(ms).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
          const key = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
          if (key(ms) === key(Date.now())) return `Hoje ${hh}`;
          if (key(ms) === key(Date.now() + 864e5)) return `Amanhã ${hh}`;
          const wd = new Date(ms).toLocaleDateString('pt-PT', { weekday: 'short', timeZone: 'Europe/Lisbon' }).replace('.', '');
          return `${wd ? wd[0].toUpperCase() + wd.slice(1) : ''} ${hh}`;
        } catch {
          return '';
        }
      };
      const nums = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
      const legBlocks = (eu.legs || []).map((l, i) => {
        const lic = l.status === 'GREEN' ? '🟢' : l.status === 'RED' ? '🔴' : l.status === 'VOID' ? '⚪' : (nums[i] || `<b>${i + 1}.</b>`);
        const dt = fmtShortTg(l.commenceTime);
        return `${lic} ${escTg(l.home)} vs ${escTg(l.away)}\n👉 <b>${escTg(cleanLbl(l.label))}</b> (@${(+l.odd).toFixed(2)}${dt ? ` · ${escTg(dt)}` : ''})${l.score ? ` · 🏁 ${escTg(l.score)}` : ''}`;
      });
      const blocks = [
        [
          `🎰 <b>EUROMILHÕES PROGNOSTIK</b> · <b>@${oddNum.toFixed(2)}</b> — ${stBadge(eu.status)}`,
          `💶 1€ → <b>${oddNum.toFixed(2)}€</b>  |  2€ → <b>${(oddNum * 2).toFixed(2)}€</b>  |  5€ → <b>${(oddNum * 5).toFixed(2)}€</b>`,
          `📊 Prob. <b>${((+eu.pModel || 0) * 100).toFixed(2)}%</b>  |  Fund. <b>${eu.avgFund ?? '—'}/100</b>`,
          '',
          legBlocks.join('\n\n'),
        ].join('\n'),
      ];
      if (euroDays.length > 1) {
        let eG = 0, eR = 0;
        const hLines = euroDays.slice(0, 5).map((gd) => {
          const ex = gd.gold.euromilhoes;
          if (ex.status === 'GREEN') eG++; else if (ex.status === 'RED') eR++;
          const ic = ex.status === 'GREEN' ? '🟢' : ex.status === 'RED' ? '🔴' : ex.status === 'VOID' ? '⚪' : '⏳';
          return `${escTg(gd.date.slice(8, 10))}/${escTg(gd.date.slice(5, 7))} · ${ic} @${(+ex.odd || 0).toFixed(2)} (${(ex.legs || []).length}J)`;
        });
        blocks.push([`📜 <b>HISTÓRICO EUROMILHÕES</b> (${eG}G/${eR}R)`, '', ...hLines].join('\n'));
      }
      await replyTg(chatId, blocks.join('\n\n━━━━━━━━━━━━━━\n\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/jogo') {
      const arg = rawText.replace(/^\/jogo(?:@[a-z0-9_]+)?\s*/i, '').trim();
      if (!arg) {
        await replyTg(chatId, 'Usa: <code>/jogo Arsenal</code> ou <code>/jogo Lakers</code>', token);
        return json({ ok: true }, 200, '');
      }
      const [odds, ctxData] = await Promise.all([fetchSiteJson('odds.json'), fetchSiteJson('context.json')]);
      const q = normTg(arg);
      const ev = (odds?.events || [])
        .filter((e) => normTg(`${e.home_team} ${e.away_team}`).includes(q))
        .sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time))[0];
      if (!ev) {
        await replyTg(chatId, `Não encontrei jogos ativos para <b>${escTg(arg)}</b>.`, token);
        return json({ ok: true }, 200, '');
      }
      const ctx = ctxData?.matches?.[String(ev.id)];
      const dt = new Date(ev.commence_time).toLocaleString('pt-PT', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
      const h2h = ev.bookmakers?.[0]?.markets?.find((m) => m.key === 'h2h')?.outcomes || [];
      const hO = h2h.find((o) => o.name === ev.home_team)?.price;
      const dO = h2h.find((o) => o.name === 'Draw')?.price;
      const aO = h2h.find((o) => o.name === ev.away_team)?.price;
      const lines = [
        `🏟️ <b>${escTg(ev.home_team)} - ${escTg(ev.away_team)}</b>`,
        `🏆 ${escTg(ev.sport_title)} · 🕒 ${escTg(dt)}`,
        h2h.length ? `💰 1X2: ${h2h.map((o) => `${escTg(o.name)} <b>@${o.price}</b>`).join(' · ')}` : '',
        hO && dO && aO ? `🛡️ 1X <b>@${(1 / (1 / hO + 1 / dO)).toFixed(2)}</b> · X2 <b>@${(1 / (1 / dO + 1 / aO)).toFixed(2)}</b>` : '',
      ].filter(Boolean);
      if (ctx) {
        lines.push('');
        const fmtSide = (lbl, t) => {
          if (!t) return '';
          const parts = [`<b>${escTg(lbl)}</b>${t.rank ? ` (#${t.rank})` : ''}: ${escTg(t.record || '—')}${t.splitRec ? ` | Split ${escTg(t.splitRec)}` : ''}${t.form ? ` | Forma ${escTg(t.form)}` : ''}`];
          if (t.injuryImpact?.summary) parts.push(`   🚑 ${escTg(t.injuryImpact.summary)}`);
          if (t.starters?.length) parts.push(`   👥 ${t.startersMatch ? `(${escTg(t.startersMatch)}) ` : ''}${escTg(t.starters.slice(0, 6).join(', '))}${t.starters.length > 6 ? '...' : ''}`);
          return parts.join('\n');
        };
        lines.push(fmtSide(ev.home_team, ctx.home));
        lines.push(fmtSide(ev.away_team, ctx.away));
        if (ctx.h2h?.summary) lines.push(`⚔️ H2H: ${escTg(ctx.h2h.summary)}`);
      }
      await replyTg(chatId, lines.filter(Boolean).join('\n'), token);
      return json({ ok: true }, 200, '');
    }

    if (cmd === '/hoje') {
      const [odds, sim] = await Promise.all([fetchSiteJson('odds.json'), fetchSiteJson('sim.json')]);
      const now = Date.now();
      const next24 = (odds?.events || [])
        .filter((e) => {
          const t = Date.parse(e.commence_time || '');
          return t >= now - 15 * 60 * 1000 && t <= now + 24 * 36e5;
        })
        .sort((a, b) => Date.parse(a.commence_time) - Date.parse(b.commence_time))
        .slice(0, 6);
      const pend = (sim?.picks || []).filter((p) => !p.legacy && p.status === 'PENDING').slice(0, 5);
      const cleanLbl = (lbl) => String(lbl ?? '').replace(/^Dupla Hipótese\s+/i, '').replace(/\s*\(Empate Anula\)\s*$/i, '').replace(/\s*\(BTTS\)\s*$/i, '').trim();
      const blocks = [];
      if (pend.length) {
        const pLines = pend.map((p, i) => `<b>${i + 1}.</b> ${escTg(p.home)} vs ${escTg(p.away)}\n👉 <b>${escTg(cleanLbl(p.label))}</b>\n💰 <b>@${(+p.odd).toFixed(2)}</b>  |  💶 ${(+p.stake).toFixed(2)}€`);
        blocks.push(`🤖 <b>APOSTAS ATIVAS</b>\n\n${pLines.join('\n\n')}`);
      }
      if (next24.length) {
        const gLines = next24.map((e) => {
          const hh = new Date(e.commence_time).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' });
          return `🕒 <b>${hh}</b> · ${escTg(e.home_team)} vs ${escTg(e.away_team)}`;
        });
        blocks.push(`📅 <b>PRÓXIMAS 24H</b>\n\n${gLines.join('\n')}`);
      } else {
        blocks.push('📅 Sem jogos agendados nas próximas 24h.');
      }
      await replyTg(chatId, blocks.join('\n\n━━━━━━━━━━━━━━\n\n'), token);
      return json({ ok: true }, 200, '');
    }

    // Pergunta livre -> Consultor IA (Workers AI / Gemini) com dados reais + 7 pilares
    const [odds, ctxData, agData, sim] = await Promise.all([
      fetchSiteJson('odds.json'),
      fetchSiteJson('context.json'),
      fetchSiteJson('agents.json'),
      fetchSiteJson('sim.json'),
    ]);
    const qNorm = normTg(cleanText);
    const qTokens = qNorm.split(' ').filter((w) => w.length >= 4);
    const allEvs = odds?.events || [];
    const matched = allEvs
      .filter((e) => {
        const hay = normTg(`${e.home_team} ${e.away_team} ${e.sport_title}`);
        return qTokens.some((t) => hay.includes(t));
      })
      .slice(0, 2)
      .map((e) => {
        const h2hBook = e.bookmakers?.[0]?.markets?.find((m) => m.key === 'h2h')?.outcomes || [];
        return {
          jogo: `${e.home_team} - ${e.away_team}`,
          liga: e.sport_title,
          data: e.commence_time,
          odds: h2hBook.map((o) => `${o.name} @${o.price}`),
          contexto: ctxData?.matches?.[String(e.id)] || null,
        };
      });
    const agSummary = (agData?.agents || []).map((a) => ({
      nome: a.name,
      banca: a.bankCurrent,
      G: a.stats?.greens || 0,
      R: a.stats?.reds || 0,
    }));
    const pendPicks = (sim?.picks || [])
      .filter((p) => !p.legacy && p.status === 'PENDING')
      .slice(0, 5)
      .map((p) => ({ ag: p.agentId, jogo: `${p.home} - ${p.away}`, pick: p.label, odd: p.odd, stake: p.stake, fund: p.fundScore }));

    const sys = `És o Bot Telegram do Prognostik. Responde sempre em português europeu, conciso (máx. 12 linhas), direto e usando APENAS os dados reais fornecidos. Não recomendes underdogs extremos (@8+). Menciona estatísticas reais (remates à baliza, FG%/3P%, defesa, baixas críticas, H2H, descanso/B2B) se existirem.\nDados: ${JSON.stringify({ jogosRelevantes: matched, agentes: agSummary, picksPendentes: pendPicks })}`;
    const contents = [{ role: 'user', parts: [{ text: cleanText }] }];
    const aiRes = env?.GEMINI_API_KEY
      ? await runGemini(sys, contents, env.GEMINI_API_KEY)
      : await runWorkersAI(sys, contents, env.AI);
    const formatted = escTg(aiRes.text).replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');
    await replyTg(chatId, formatted, token);
  } catch (e) {
    await replyTg(chatId, `⚠️ Erro temporário ao processar pedido: ${escTg(e?.message || 'desconhecido')}`, token);
  }
  return json({ ok: true }, 200, '');
}

const MAX_SYNC_BYTES = 120_000;

async function hashSyncKey(rawCode) {
  const norm = String(rawCode || '').trim().toLowerCase();
  if (norm.length < 6 || norm.length > 64) return '';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`prognostik:${norm}`));
  return 'sync:' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeSyncState(raw) {
  const bankIn = raw?.bank;
  const betsIn = Array.isArray(bankIn?.bets) ? bankIn.bets.slice(0, 500) : [];
  const start = Number.isFinite(+bankIn?.start) && +bankIn.start > 0 ? +bankIn.start : 100;
  const favTeams = Array.isArray(raw?.favTeams)
    ? [...new Set(raw.favTeams.map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 100)
    : [];
  const sl = Number(raw?.riskCfg?.stopLossPct);
  const mx = Number(raw?.riskCfg?.maxStakePct);
  const riskCfg = {
    stopLossPct: Number.isFinite(sl) && sl >= 1 && sl <= 50 ? sl : 5,
    maxStakePct: Number.isFinite(mx) && mx >= 0.5 && mx <= 10 ? mx : 2,
  };
  const updatedAt = Number.isFinite(+raw?.updatedAt) && +raw.updatedAt > 0 ? Math.floor(+raw.updatedAt) : Date.now();
  return {
    updatedAt,
    bank: { start, bets: betsIn },
    favTeams,
    riskCfg,
    bankAutoSettle: raw?.bankAutoSettle !== false,
    casa: String(raw?.casa || 'best').slice(0, 32),
  };
}

async function handleCloudSync(request, env, origin) {
  if (!isAllowedOrigin(origin)) return json({ error: 'Origem não autorizada.' }, 403, '');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!checkRateLimit(ip)) return json({ error: 'Demasiados pedidos. Aguarda alguns segundos.' }, 429, origin);
  if (!env?.SYNC_KV) return json({ error: 'Armazenamento de sincronização não configurado.' }, 503, origin);

  const key = await hashSyncKey(request.headers.get('X-Prognostik-Sync') || '');
  if (!key) return json({ error: 'Código de sincronização inválido (mín. 6 caracteres).' }, 400, origin);

  if (request.method === 'GET') {
    const stored = await env.SYNC_KV.get(key, { type: 'json' });
    return json({ ok: true, state: stored || null }, 200, origin);
  }

  if (request.method !== 'PUT' && request.method !== 'POST') {
    return json({ error: 'Método não permitido. Usa GET, PUT ou POST.' }, 405, origin);
  }

  const rawBody = await request.text();
  if (rawBody.length > MAX_SYNC_BYTES) return json({ error: 'Dados demasiado grandes.' }, 413, origin);
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: 'JSON inválido.' }, 400, origin);
  }
  const cleanState = sanitizeSyncState(payload);
  const existing = await env.SYNC_KV.get(key, { type: 'json' });
  if (!payload?.force && existing && Number(existing.updatedAt || 0) > cleanState.updatedAt) {
    return json({ ok: true, conflict: true, state: existing }, 200, origin);
  }
  await env.SYNC_KV.put(key, JSON.stringify(cleanState));
  return json({ ok: true, state: cleanState }, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/telegram' && request.method === 'POST') {
      return handleTelegramUpdate(request, env);
    }
    if (url.pathname === '/telegram-broadcast' && request.method === 'POST') {
      return handleTelegramBroadcast(request, env);
    }

    const origin = request.headers.get('Origin') || '';
    const allowed = isAllowedOrigin(origin);

    if (request.method === 'OPTIONS') {
      if (!allowed) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/sync') {
      return handleCloudSync(request, env, origin);
    }

    if (!allowed) {
      return json({ error: 'Origem não autorizada.' }, 403, '');
    }

    if (request.method !== 'POST') {
      return json({ error: 'Método não permitido. Usa POST.' }, 405, origin);
    }

    if (env?.INVITE_TOKEN) {
      const provided = (request.headers.get('X-Prognostik-Invite') || '').trim();
      if (!provided || !safeEqual(provided, String(env.INVITE_TOKEN).trim())) {
        return json({ error: 'Convite necessário ou inválido para usar a IA na cloud.' }, 401, origin);
      }
    }

    if (!env?.GEMINI_API_KEY && !env?.AI) {
      return json({ error: 'Nenhum motor IA configurado (GEMINI_API_KEY ou binding AI).' }, 503, origin);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!checkRateLimit(ip)) {
      return json({ error: 'Demasiados pedidos. Aguarda alguns segundos.' }, 429, origin);
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return json({ error: 'Pedido demasiado grande.' }, 413, origin);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json({ error: 'JSON inválido.' }, 400, origin);
    }

    const systemPrompt = String(payload?.systemPrompt || '').slice(0, 22000);
    const contents = sanitizeContents(payload?.contents);
    if (!contents.length) {
      return json({ error: 'Mensagem vazia.' }, 400, origin);
    }

    try {
      const result = env.GEMINI_API_KEY
        ? await runGemini(systemPrompt, contents, env.GEMINI_API_KEY)
        : await runWorkersAI(systemPrompt, contents, env.AI);
      return json(result, 200, origin);
    } catch (e) {
      return json({ error: e?.message || 'Falha ao contactar o motor IA.' }, 502, origin);
    }
  },
};
