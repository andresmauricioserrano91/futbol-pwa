// Agente de IA con Gemini + búsqueda en Google.
// POST {mode:"predict"}            -> analiza partidos de las próximas 48 h y guarda predicción 'gemini'
// POST {mode:"chat", question, league_id} -> responde preguntas con datos de la base + web
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const KEY = Deno.env.get("GEMINI_API_KEY")!;
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest"];
// La búsqueda integrada de Gemini requiere facturación activa en Google AI Studio: actívala con el secreto GEMINI_SEARCH=1
const SEARCH = Deno.env.get("GEMINI_SEARCH") === "1";
const TODAY = () => `Fecha y hora actual: ${new Date().toISOString().slice(0, 16)} UTC. Los datos son reales y de la temporada en curso; no los trates como simulación.`;

// Noticias recientes desde Google News RSS (gratis, sin clave)
async function news(team: string, extra = "lesión OR lesionado OR baja OR alineación OR injury OR lineup") {
  try {
    const q = encodeURIComponent(`"${team}" (${extra}) when:7d`);
    const xml = await (await fetch(`https://news.google.com/rss/search?q=${q}&hl=es-419&gl=US&ceid=US:es-419`, { signal: AbortSignal.timeout(8000) })).text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8).map((m) => {
      const g = (t: string) => (new RegExp(`<${t}>([\\s\\S]*?)<\/${t}>`).exec(m[1])?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      return { title: g("title"), uri: g("link"), date: g("pubDate").slice(0, 16) };
    });
    return items.filter((i) => i.title);
  } catch { return []; }
}
const newsTxt = (team: string, ns: any[]) => `${team}:\n` + (ns.map((n) => `- ${n.date} | ${n.title}`).join("\n") || "- sin noticias recientes");
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };

async function gemini(prompt: string, search = true) {
  let last = "", searchErr = "";
  for (const useSearch of search && SEARCH ? [true, false] : [false]) for (const model of MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${KEY}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], ...(useSearch ? { tools: [{ google_search: {} }] } : {}),
        generationConfig: { temperature: 0.3 } }),
    });
    if (!r.ok) { last = `${model}${useSearch ? "+search" : ""}: ${r.status} ${(await r.text()).slice(0, 160)}`; if (useSearch) searchErr += last + " | "; continue; }
    const j = await r.json(), c = j.candidates?.[0];
    const text = (c?.content?.parts || []).map((p: any) => p.text || "").join("");
    const sources = (c?.groundingMetadata?.groundingChunks || []).map((g: any) => g.web).filter(Boolean).map((w: any) => ({ title: w.title, uri: w.uri })).slice(0, 8);
    if (text) return { text, sources, model, searched: useSearch, searchErr };
  }
  throw new Error("Gemini no respondió: " + last);
}

async function teamBlock(leagueId: number, teamId: number, name: string) {
  const [{ data: st }, { data: xg }, { data: ms }] = await Promise.all([
    sb.from("standings").select("view,pos,played,w,d,l,gf,ga,pts").eq("league_id", leagueId).eq("team_id", teamId),
    sb.from("xg_table").select("xg,xga,xpts,xpos").eq("league_id", leagueId).eq("team_id", teamId).maybeSingle(),
    sb.from("matches").select("home_id,away_id,home_goals,away_goals,utc_time").eq("league_id", leagueId).eq("status", "finished")
      .or(`home_id.eq.${teamId},away_id.eq.${teamId}`).order("utc_time", { ascending: false }).limit(6),
  ]);
  const v = (k: string) => { const r = (st || []).find((x) => x.view === k); return r ? `${r.pos}º, ${r.played} PJ, ${r.w}G-${r.d}E-${r.l}P, goles ${r.gf}-${r.ga}, ${r.pts} pts` : "s/d"; };
  const ids = new Set((ms || []).flatMap((m) => [m.home_id, m.away_id]));
  const { data: tn } = await sb.from("teams").select("id,short_name").in("id", [...ids]);
  const N = new Map((tn || []).map((t) => [t.id, t.short_name]));
  const last = (ms || []).map((m) => `${N.get(m.home_id)} ${m.home_goals}-${m.away_goals} ${N.get(m.away_id)}`).join("; ");
  return `${name}: general ${v("all")} | local ${v("home")} | visita ${v("away")} | xG ${xg?.xg ?? "?"} a favor, ${xg?.xga ?? "?"} en contra, xPts ${xg?.xpts ?? "?"} (posición xG ${xg?.xpos ?? "?"}) | últimos: ${last}`;
}

// tendencias por condición: lo que hace el local en casa y el visitante fuera (goles, ambos marcan, vallas invictas)
async function splitBlock(leagueId: number, teamId: number, name: string, home: boolean) {
  const { data: ms } = await sb.from("matches").select("home_goals,away_goals,utc_time").eq("league_id", leagueId).eq("status", "finished")
    .eq(home ? "home_id" : "away_id", teamId).order("utc_time", { ascending: false }).limit(10);
  const g = (ms || []).filter((m) => m.home_goals != null).map((m) => home ? [m.home_goals, m.away_goals] : [m.away_goals, m.home_goals]);
  if (!g.length) return `${name} ${home ? "en casa" : "fuera"}: sin partidos.`;
  const n = g.length, P = (f: (x: number[]) => boolean) => `${Math.round(g.filter(f).length / n * 100)}%`;
  return `${name} ${home ? "EN CASA" : "FUERA"} (últimos ${n}): marca ${(g.reduce((a, x) => a + x[0], 0) / n).toFixed(2)} y recibe ${(g.reduce((a, x) => a + x[1], 0) / n).toFixed(2)} por partido; gana ${P((x) => x[0] > x[1])}, empata ${P((x) => x[0] === x[1])}, pierde ${P((x) => x[0] < x[1])}; marcó en ${P((x) => x[0] > 0)}, valla invicta ${P((x) => x[1] === 0)}, ambos marcan ${P((x) => x[0] > 0 && x[1] > 0)}, más de 1.5 ${P((x) => x[0] + x[1] > 1)}, más de 2.5 ${P((x) => x[0] + x[1] > 2)}. Secuencia (más reciente primero): ${g.map((x) => x.join("-")).join(", ")}.`;
}

const MK: Record<string, string> = { goals: "Goles totales", btts: "Ambos marcan", shots: "Remates totales", sot: "Remates a puerta totales", corners: "Corners totales", corners_home: "Corners local", corners_away: "Corners visitante", cards: "Tarjetas amarillas totales" };
const pct = (v: any) => `${Math.round(+v * 100)}%`;
async function statsBlock(matchId: number, home: string, away: string, phase = "pre") {
  const [{ data: c }, { data: mk }, { data: mt }] = await Promise.all([
    sb.from("match_context").select("preview,h2h,insights,lineups,extra,bookie").eq("match_id", matchId).maybeSingle(),
    sb.from("market_preds").select("market,line,prob,expected").eq("match_id", matchId).eq("phase", phase).order("market").order("line"),
    sb.from("matches").select("referee").eq("id", matchId).maybeSingle(),
  ]);
  const out: string[] = [], pv: any = c?.preview;
  const prof = (n: string, t: any, cond: string) => t ? `${n} (${cond}, ${t.n} partidos): ${t.shots} remates/partido (${t.sot} a puerta, precisión ${t.shots ? Math.round(t.sot / t.shots * 100) : "?"}%), concede ${t.shots_c} remates (${t.sot_c} a puerta); corners ${t.corners} a favor y ${t.corners_c} en contra; ${t.yellows} amarillas y ${t.fouls} faltas por partido.` : `${n}: sin estadísticas por partido aún.`;
  if (pv) { out.push(prof(home, pv.home, "en casa"), prof(away, pv.away, "fuera"));
    if (pv.exp) out.push(`Esperado por el modelo: remates ${pv.exp.shots_home}-${pv.exp.shots_away}, a puerta ${pv.exp.sot_home}-${pv.exp.sot_away}, corners ${pv.exp.corners_home}-${pv.exp.corners_away}, amarillas totales ${pv.exp.cards}.`); }
  const ref = mt?.referee || pv?.referee;
  if (ref) out.push(`Árbitro: ${ref}${pv?.ref ? ` — ${pv.ref.n} partidos esta temporada en la base, ${pv.ref.cards} amarillas y ${pv.ref.fouls} faltas por partido.` : " (sin historial en la base)."}`);
  const h = c?.h2h;
  if (h?.summary) out.push(`Historial cara a cara: ${h.teams?.[0]} ${h.summary[0]} victorias, ${h.summary[1]} empates, ${h.teams?.[1]} ${h.summary[2]} victorias. Últimos: ${(h.matches || []).slice(0, 6).map((x: any) => `${x.date} ${x.home} ${x.score} ${x.away}`).join("; ")}`);
  if (c?.insights?.length) out.push(`Datos destacados (en inglés, tradúcelos): ${c.insights.join(" | ")}`);
  out.push(...ctxBlock(c, home, away));
  if (mk?.length) out.push(`PROBABILIDADES DEL MODELO POR MERCADO (${phase === "live" ? "en vivo" : "previa"}): ` + mk.map((x) => x.market === "btts" ? `${MK.btts} ${pct(x.prob)}` : `${MK[x.market] || x.market} más de ${x.line}: ${pct(x.prob)}`).join("; ") +
    `. Valores esperados: ${[...new Map(mk.filter((x) => x.expected != null).map((x) => [x.market, `${MK[x.market] || x.market} ${x.expected}`])).values()].join(", ")}.`);
  return out.join("\n");
}

const POS = (p: number | null) => p == null ? "" : p === 11 ? "POR" : p < 40 ? "DEF" : p < 80 ? "MED" : "DEL";
const bog = (t: string) => new Date(t).toLocaleString("es-CO", { timeZone: "America/Bogota", weekday: "long", hour: "2-digit", minute: "2-digit" });
function ctxBlock(c: any, home: string, away: string) {
  const out: string[] = [], x = c?.extra, lu = c?.lineups, b = c?.bookie;
  if (x) {
    out.push(`CONTEXTO: ${x.league || ""} ${x.round ? "jornada/fase " + x.round : ""}${x.leg ? " (ida/vuelta: " + JSON.stringify(x.leg) + ")" : ""}; hora ${bog(x.kickoff)} (Colombia)${x.stadium ? `; estadio ${x.stadium.name}, ${x.stadium.city}, ${x.stadium.surface || ""}` : ""}${x.weather ? `; clima ${x.weather.temp}°C ${x.weather.desc}, lluvia ${x.weather.rain}%` : ""}.`);
    const ld = (n: string, l: any) => l ? `${n}: ${l.rest_days ?? "?"} días de descanso, ${l.games_14d} partidos en 14 días (todas las competiciones), forma ${l.form || "?"}` : "";
    out.push(`ESTADO FÍSICO / CARGA: ${ld(home, x.home_load)}. ${ld(away, x.away_load)}. Menos de 4 días de descanso o 4+ partidos en 14 días indica fatiga y rotaciones.`);
    const r = x.referee;
    if (r) out.push(`ÁRBITRO (FotMob, temporada): ${r.name}, ${r.matches ?? "?"} partidos; amarillas ${r.yellowCards?.v ?? "?"}/partido (media liga ${r.yellowCards?.avg ?? "?"}), faltas ${r.fouls?.v ?? "?"}/partido (media ${r.fouls?.avg ?? "?"}), ${r.redCards ?? 0} rojas, ${r.penalties ?? 0} penales.`);
  }
  if (lu?.home) {
    const t = (n: string, v: any) => v ? `${n} ${v.formation || ""} (DT ${v.coach || "?"}), rating medio titulares ${v.avg_rating ?? "?"}: ${(v.starters || []).map((p: any) => `${p.name} ${POS(p.pos)}${p.rating ? " " + p.rating : ""}`).join(", ")}.
  Bajas ${n}: ${(v.out || []).map((p: any) => `${p.name} (${p.type === "injury" ? "lesión" : p.type === "suspension" ? "suspensión" : p.type || "baja"}${p.rating ? ", rating " + p.rating : ""}${p.back ? ", vuelve " + p.back : ""})`).join("; ") || "ninguna"}${v.key_out?.length ? ` — CLAVES: ${v.key_out.join(", ")}` : ""}.` : "";
    out.push(`ALINEACIONES ${lu.type === "confirmed" ? "CONFIRMADAS" : "PROBABLES"}:\n  ${t(home, lu.home)}\n  ${t(away, lu.away)}`);
  }
  if (b?.odds) {
    const pc = (v: number) => Math.round(v * 100) + "%", mv = (v: number) => v ? (v > 0 ? "+" : "") + Math.round(v * 100) + "%" : "0%";
    out.push(`MERCADO DE APUESTAS (${b.books} casas, consenso): 1 ${b.odds.home} / X ${b.odds.draw} / 2 ${b.odds.away}; prob. justa sin margen ${pc(b.fair.home)}/${pc(b.fair.draw)}/${pc(b.fair.away)}; margen de la casa ${pc(b.margin)}. Movimiento desde apertura: local ${mv(b.move.home)}, empate ${mv(b.move.draw)}, visita ${mv(b.move.away)} (cuota que baja = entra dinero a ese lado).${b.odds.over25 ? ` Más/menos 2.5 goles: ${b.odds.over25}/${b.odds.under25} (justa más de 2.5 ${pc(b.ou_fair_over)}).` : ""}${b.value?.length ? ` Ventaja del modelo vs cuota: ${b.value.map((v: any) => `${v.pick} @${v.odds} modelo ${pc(v.model_p)} vs mercado ${pc(v.fair_p ?? 0)} (+${Math.round(v.edge * 100)}%)`).join("; ")}. Si la ventaja supera +25%, lo más probable es que el modelo tenga pocos datos: el mercado suele ser más preciso; no la recomiendes sin respaldo fuerte.` : ""}${b.fav_overpriced ? " El favorito del mercado paga menos de lo que vale según el modelo (posible protección de la casa)." : ""}`);
  } else out.push("MERCADO DE APUESTAS: sin cuotas reales cargadas; razona con el sesgo típico del público (favorito, equipo grande, más goles).");
  return out;
}

function parseJSON(t: string) {
  const m = /```json\s*([\s\S]*?)```/.exec(t) || /(\{[\s\S]*\})/.exec(t);
  return m ? JSON.parse(m[1]) : null;
}

async function predict() {
  const now = new Date(), h48 = new Date(Date.now() + 48 * 3600e3);
  const { data: ms } = await sb.from("matches").select("id,league_id,home_id,away_id,utc_time,leagues(name),home:teams!matches_home_id_fkey(name),away:teams!matches_away_id_fkey(name)")
    .eq("status", "scheduled").gte("utc_time", now.toISOString()).lte("utc_time", h48.toISOString()).order("utc_time").limit(60);
  const { data: done } = await sb.from("predictions").select("match_id,created_at,p_home,p_draw,p_away,exp_home,exp_away").eq("model", "gemini").in("match_id", (ms || []).map((m) => m.id));
  const { data: lus } = await sb.from("match_context").select("match_id,lineups_at,lineups->>type,fair:bookie->fair,fat:house->fair_at").in("match_id", (ms || []).map((m) => m.id));
  const LU = new Map((lus || []).map((l: any) => [l.match_id, l]));
  const fresh = new Map((done || []).map((d) => [d.match_id, +new Date(d.created_at)]));
  // repetir si la última tiene más de 20 h (así se analiza ~2 veces: el día antes y cerca del inicio)
  // y de nuevo cuando salen las alineaciones confirmadas (~1 h antes)
  const conf = (m: any) => { const l: any = LU.get(m.id); return l?.type === "confirmed" && +new Date(l.lineups_at) > (fresh.get(m.id) || 0); };
  // también: si las cuotas se movieron 4+ puntos desde el último análisis (entró dinero o hubo noticias)
  // y cada 3 h en las últimas 8 h antes del partido (bajas y cambios de última hora)
  const moved = (m: any) => { const l: any = LU.get(m.id), f = l?.fair, a = l?.fat; if (!f || !a || !fresh.has(m.id)) return 0;
    return Math.max(...["home", "draw", "away"].map((k) => Math.abs((+f[k] || 0) - (+a[k] || 0)))); };
  const near = (m: any) => fresh.has(m.id) && +new Date(m.utc_time) - Date.now() < 8 * 3600e3 && Date.now() - fresh.get(m.id)! > 3 * 3600e3;
  const why = (m: any) => !fresh.has(m.id) ? "" : conf(m) ? "salieron las alineaciones confirmadas" : moved(m) >= 0.04 ? `las cuotas se movieron ${Math.round(moved(m) * 100)} puntos desde tu último análisis` : near(m) ? "faltan pocas horas: revisa bajas y cambios de última hora" : "actualización diaria";
  const pri = (m: any) => conf(m) ? 3 : moved(m) >= 0.04 ? 2 : near(m) ? 1 : 0;
  const todo = (ms || []).filter((m) => !fresh.has(m.id) || Date.now() - fresh.get(m.id)! > 20 * 3600e3 || conf(m) || moved(m) >= 0.04 || near(m))
    .sort((a: any, b: any) => pri(b) - pri(a)).slice(0, 4);
  const prev = new Map((done || []).map((d: any) => [d.match_id, d]));
  const out: any[] = [];
  for (const m of todo as any[]) {
    try {
      const { data: po } = await sb.from("predictions").select("p_home,p_draw,p_away,exp_home,exp_away").eq("match_id", m.id).eq("model", "poisson").maybeSingle();
      const { data: h2h } = await sb.from("matches").select("home_id,home_goals,away_goals,utc_time").eq("status", "finished")
        .or(`and(home_id.eq.${m.home_id},away_id.eq.${m.away_id}),and(home_id.eq.${m.away_id},away_id.eq.${m.home_id})`);
      const ctx = [await teamBlock(m.league_id, m.home_id, m.home.name), await teamBlock(m.league_id, m.away_id, m.away.name),
        "TENDENCIAS POR CONDICIÓN (clave para goles y ambos marcan):", await splitBlock(m.league_id, m.home_id, m.home.name, true), await splitBlock(m.league_id, m.away_id, m.away.name, false)].join("\n");
      const sblock = await statsBlock(m.id, m.home.name, m.away.name);
      const [nh, na] = await Promise.all([news(m.home.name), news(m.away.name)]);
      const prompt = `${TODAY()}
Eres un analista profesional de fútbol que predice resultados. Partido: ${m.home.name} (local) vs ${m.away.name} (visitante), ${m.leagues.name}, ${m.utc_time} UTC.
DATOS DE LA BASE (temporada actual):
${ctx}
Cara a cara esta temporada: ${(h2h || []).map((x) => `${x.home_id === m.home_id ? m.home.name : m.away.name} local ${x.home_goals}-${x.away_goals}`).join("; ") || "ninguno"}
${sblock}
${(await sb.from("learning").select("value").eq("key", "summary").maybeSingle()).data?.value?.note || ""}
${(() => { const d: any = prev.get(m.id); return d ? `TU ANÁLISIS ANTERIOR (${new Date(d.created_at).toISOString().slice(0, 16)} UTC): local ${d.p_home}, empate ${d.p_draw}, visita ${d.p_away}, goles ${d.exp_home}-${d.exp_away}. MOTIVO DE ESTE NUEVO ANÁLISIS: ${why(m)}. Ajusta tus probabilidades según lo que cambió; no repitas el análisis anterior si nada lo justifica.\n` : ""; })()}Modelo estadístico Poisson+xG: local ${po?.p_home ?? "?"}, empate ${po?.p_draw ?? "?"}, visita ${po?.p_away ?? "?"}, goles esperados ${po?.exp_home ?? "?"}-${po?.exp_away ?? "?"}.

NOTICIAS DE LOS ÚLTIMOS 7 DÍAS (titulares de Google News):
${newsTxt(m.home.name, nh)}
${newsTxt(m.away.name, na)}

${SEARCH ? "Además, busca en la web lesionados, suspendidos, alineaciones probables y cuotas de este partido. " : ""}PIENSA COMO LA CASA DE APUESTAS: la casa fija cuotas para ganar sin importar el resultado; el público carga al favorito, a los equipos grandes, a "ambos marcan" y a "más goles", y la casa protege esos lados bajando su cuota. Identifica: (1) qué lado está cargando el público según el movimiento de cuotas y la popularidad; (2) qué resultado le conviene a la casa (el que hace perder a la mayoría); (3) si los datos reales (alineaciones, bajas claves, descanso, árbitro, fase del torneo, localía, hora, clima) respaldan o contradicen la cuota; (4) dónde hay valor (probabilidad propia mayor que la implícita de la cuota). No inventes cuotas: usa solo las del bloque MERCADO.
DECIDE COMO EL ADMINISTRADOR DE LA CASA: si tú fijaras las cuotas de este partido, ¿qué probabilidad real darías a cada mercado, dónde pondrías la línea de goles y corners, y qué lado protegerías? Tus probabilidades finales deben ser las de ese administrador (frías, sin sesgo del público) y tus "picks" deben ser las apuestas que a la casa le dolería pagar porque el público las está despreciando o porque la cuota quedó alta.
Ten en cuenta explícitamente: alineaciones y bajas (lesión o suspensión) y su peso real (rating), estado físico por descanso y carga de partidos, condición local/visitante, instancia del torneo (qué se juega cada uno), árbitro designado y hora del partido.
Extrae de las noticias solo bajas y datos que aparezcan explícitamente; no inventes jugadores ni cuotas (deja "injuries" vacío y "odds" en 0 si no hay datos). Combina todo con los datos y el modelo; ajusta el modelo solo cuando la información lo justifique.
Responde SOLO con un bloque \`\`\`json con este formato:
{"p_home":0.00,"p_draw":0.00,"p_away":0.00,"exp_home":0.0,"exp_away":0.0,"p_over25":0.00,"p_btts":0.00,"pick":"home|draw|away","score":"2-1","confidence":0.00,
"injuries":[{"team":"","player":"","status":""}],"odds":{"home":0.0,"draw":0.0,"away":0.0,"bookmaker":""},
"reasoning":"4 a 6 viñetas cortas en español que empiecen con • y citen datos concretos",
"preview":"previa narrada de 160 a 230 palabras, como un analista de televisión: incluye alineaciones y bajas claves, descanso y carga, fase del torneo y hora; compara remates, precisión, goles y xG por condición de local/visitante, corners, disciplina y árbitro, historial y forma; cierra con lo que ofrece el mercado, qué le conviene a la casa y tu estimación 1X2",
"house":{"public_side":"lado que carga el público y por qué","house_side":"resultado que más le conviene a la casa","why":"explicación con datos y cuotas","trap":"apuesta trampa a evitar o vacío","value":[{"market":"","selection":"","odds":0.0,"prob":0.00}]},
"picks":[{"market":"Goles totales","selection":"Más de 2.5","prob":0.00,"why":"dato concreto que lo respalda"}]}
En "picks" da de 3 a 5 sugerencias en distintos mercados (goles, ambos marcan, remates, corners, tarjetas, 1X2), con la probabilidad del modelo ajustada por tu análisis; prioriza las de mayor probabilidad y respaldo en datos.
Las probabilidades suman 1. confidence (0 a 1) mide qué tan seguro estás del pick.`;
      const g = await gemini(prompt);
      if (!g.sources.length) g.sources = [...nh, ...na].slice(0, 10).map(({ title, uri }) => ({ title, uri }));
      const j = parseJSON(g.text);
      if (!j) throw new Error("respuesta sin JSON");
      // ---- segundo agente: jefe de riesgo de la casa. Revisa el análisis contra los datos y corrige ----
      let review = "";
      try {
        const rp = `${TODAY()}
Eres el JEFE DE RIESGO de una casa de apuestas. Un analista propuso el análisis de abajo para ${m.home.name} (local) vs ${m.away.name} (visitante). Tu trabajo es evitar pérdidas: busca errores y exceso de confianza.
DATOS:
${ctx}
${sblock}
${(await sb.from("learning").select("value").eq("key", "summary").maybeSingle()).data?.value?.note || ""}
ANÁLISIS DEL ANALISTA:
${JSON.stringify({ p_home: j.p_home, p_draw: j.p_draw, p_away: j.p_away, exp_home: j.exp_home, exp_away: j.exp_away, p_over25: j.p_over25, p_btts: j.p_btts, picks: j.picks, reasoning: j.reasoning })}
REGLAS DE REVISIÓN:
1) Cada pick debe estar respaldado por al menos 2 datos independientes (tendencia por condición, xG, modelo, árbitro, alineaciones, mercado). Si las TENDENCIAS POR CONDICIÓN lo contradicen (p. ej. "ambos marcan" o "más de 2.5" cuando el local casi no marca en casa o el visitante no recibe fuera), elimínalo o bájale la probabilidad.
2) El favorito visitante y el equipo "grande" suelen estar sobrevalorados: no des más de 50% a una victoria visitante sin respaldo fuerte; considera siempre el empate.
3) Los mercados con mal historial en la memoria deben bajar o eliminarse.
4) Prefiere mercados de menor varianza (doble oportunidad, menos/más de 1.5 o 3.5, corners y tarjetas con tendencia clara) sobre 1X2 ajustados.
5) Las probabilidades deben ser realistas: si los datos son mixtos, acércalas al 50%.
Responde SOLO con \`\`\`json {"p_home":0.00,"p_draw":0.00,"p_away":0.00,"exp_home":0.0,"exp_away":0.0,"p_over25":0.00,"p_btts":0.00,"picks":[{"market":"","selection":"","prob":0.00,"why":"datos que lo respaldan"}],"changes":"viñetas que empiecen con • explicando qué corregiste y por qué (o • Sin cambios)"} con 3 a 5 picks finales.`;
        const r = parseJSON((await gemini(rp, false)).text);
        if (r && +r.p_home > 0 && +r.p_away > 0) {
          for (const k of ["p_home", "p_draw", "p_away", "exp_home", "exp_away", "p_over25", "p_btts"]) if (r[k] != null && +r[k] >= 0) j[k] = +r[k];
          if (Array.isArray(r.picks) && r.picks.length) j.picks = r.picks;
          review = String(r.changes || "");
          j.pick = (["home", "draw", "away"] as const).reduce((a, k) => +j["p_" + k] > +j["p_" + a] ? k : a, "home" as string);
        }
      } catch (_) { /* si la revisión falla, se publica el análisis original */ }
      { let rz: any = j.reasoning; try { if (typeof rz === "string" && rz.trim().startsWith("[")) rz = JSON.parse(rz); } catch (_) { /* texto */ }
        j.reasoning = Array.isArray(rz) ? rz.join("\n") : String(rz ?? ""); }
      if (review) j.reasoning = j.reasoning + "\n\nREVISIÓN DEL JEFE DE RIESGO:\n" + review;
      const s = (+j.p_home || 0) + (+j.p_draw || 0) + (+j.p_away || 0) || 1;
      await sb.from("predictions").delete().eq("match_id", m.id).eq("model", "gemini").is("correct", null);
      const { error } = await sb.from("predictions").insert({ match_id: m.id, model: "gemini", phase: "pre",
        p_home: +(j.p_home / s).toFixed(4), p_draw: +(j.p_draw / s).toFixed(4), p_away: +(j.p_away / s).toFixed(4),
        exp_home: j.exp_home, exp_away: j.exp_away, p_over25: j.p_over25, p_btts: j.p_btts, pick: j.pick, confidence: j.confidence,
        top_scores: j.score ? [{ s: j.score }] : null, reasoning: j.reasoning });
      if (error) throw new Error(error.message);
      await sb.from("match_context").upsert({ match_id: m.id, summary: j.preview || j.reasoning, picks: j.picks || [], house: j.house ? { ...j.house, fair_at: (LU.get(m.id) as any)?.fair || null, reason: why(m) || "primer análisis" } : null, injuries: j.injuries || [], sources: g.sources, updated_at: new Date().toISOString() }, { onConflict: "match_id" });
      const { count: real } = await sb.from("odds").select("match_id", { count: "exact", head: true }).eq("match_id", m.id).eq("source", "the-odds-api");
      if (+j.odds?.home > 1 && !real) await sb.from("odds").upsert({ match_id: m.id, source: "gemini-web", bookmaker: j.odds.bookmaker || "web", home: j.odds.home, draw: j.odds.draw, away: j.odds.away, updated_at: new Date().toISOString() }, { onConflict: "match_id,bookmaker" });
      out.push({ id: m.id, ok: true, model: g.model, searched: g.searched, searchErr: g.searchErr.slice(0, 600) });
    } catch (e) { out.push({ id: m.id, ok: false, err: String(e).slice(0, 300) }); }
  }
  await sb.from("runs").insert({ job: "agent-predict", ok: out.every((o) => o.ok), detail: { pending: (ms || []).length, out } });
  return { analyzed: out };
}

// ---------- comentario en vivo (cada 15 min por partido) ----------
async function liveNotes() {
  const { data: ms } = await sb.from("matches").select("id,home_goals,away_goals,live_minute,home:teams!matches_home_id_fkey(name),away:teams!matches_away_id_fkey(name),leagues(name),match_context(live_at,picks,live_state)").eq("status", "live").limit(20);
  const { data: rs } = await sb.from("match_stats").select("match_id,side,reds").in("match_id", (ms || []).map((m) => m.id));
  const state = (m: any) => { const r = (k: string) => (rs || []).find((x) => x.match_id === m.id && x.side === k)?.reds ?? 0; return `${m.home_goals ?? 0}-${m.away_goals ?? 0}|${r("home")}-${r("away")}`; };
  // cada 12 min, o al instante si hubo gol o expulsión desde el último comentario
  const changed = (m: any) => m.match_context?.live_state?.s !== state(m);
  const todo = (ms || []).filter((m: any) => !m.match_context?.live_at || changed(m) || Date.now() - +new Date(m.match_context.live_at) > 12 * 60e3)
    .sort((a: any, b: any) => (changed(b) ? 1 : 0) - (changed(a) ? 1 : 0)).slice(0, 4);
  const out: any[] = [];
  for (const m of todo as any[]) {
    try {
      const [{ data: st }, { data: lp }] = await Promise.all([
        sb.from("match_stats").select("side,shots,sot,corners,yellows,reds,fouls,xg,possession,big_chances").eq("match_id", m.id),
        sb.from("predictions").select("p_home,p_draw,p_away,exp_home,exp_away").eq("match_id", m.id).eq("model", "live").maybeSingle()]);
      const S = (k: string) => (st || []).find((x) => x.side === k) || {} as any, H = S("home"), A = S("away");
      const row = (n: string, a: any, b: any) => `${n}: ${a ?? "?"} - ${b ?? "?"}`;
      const prompt = `${TODAY()}
Eres un analista de fútbol comentando EN VIVO para apostadores informados. ${m.leagues.name}: ${m.home.name} ${m.home_goals ?? 0}-${m.away_goals ?? 0} ${m.away.name}, minuto ${m.live_minute || "?"}.
ESTADÍSTICAS EN VIVO (local - visitante):
${[row("xG", H.xg, A.xg), row("Remates", H.shots, A.shots), row("A puerta", H.sot, A.sot), row("Ocasiones claras", H.big_chances, A.big_chances), row("Posesión %", H.possession, A.possession), row("Corners", H.corners, A.corners), row("Amarillas", H.yellows, A.yellows), row("Rojas", H.reds, A.reds), row("Faltas", H.fouls, A.fouls)].join("\n")}
Probabilidad final según el modelo en vivo: local ${lp ? pct(lp.p_home) : "?"}, empate ${lp ? pct(lp.p_draw) : "?"}, visita ${lp ? pct(lp.p_away) : "?"}; goles finales esperados ${lp?.exp_home ?? "?"}-${lp?.exp_away ?? "?"}.
${await statsBlock(m.id, m.home.name, m.away.name, "live")}
Sugerencias de la previa: ${JSON.stringify(m.match_context?.picks || [])}
${m.match_context?.live_state?.s && changed(m) ? `CAMBIO DESDE TU ÚLTIMO COMENTARIO: antes ${m.match_context.live_state.s.replace("|", " (rojas ").concat(")")}, ahora ${state(m).replace("|", " (rojas ").concat(")")}. Reajusta todo según este cambio.` : ""}
PIENSA COMO EL TRADER EN VIVO DE LA CASA: tras cada gol, expulsión o cambio de ritmo la casa mueve las cuotas; decide qué cuota bajarías, cuál subirías y dónde el público se equivoca. Sugiere las apuestas que hoy tienen la cuota más alta de lo que deberían.
Responde SOLO con \`\`\`json {"note":"3 o 4 viñetas que empiecen con • : quién domina y por qué (xG, remates, ocasiones), cómo va cada sugerencia de la previa y qué cambió","picks":[{"market":"","selection":"","prob":0.00,"why":""}]} con 2 o 3 sugerencias en vivo basadas en las probabilidades del modelo en vivo y el ritmo del partido.`;
      const g = await gemini(prompt, false);
      const j = parseJSON(g.text); if (!j) throw new Error("sin JSON");
      await sb.from("match_context").upsert({ match_id: m.id, live_note: j.note, live_picks: j.picks || [], live_at: new Date().toISOString(), live_state: { s: state(m), at: new Date().toISOString() } }, { onConflict: "match_id" });
      out.push({ id: m.id, ok: true });
    } catch (e) { out.push({ id: m.id, ok: false, err: String(e).slice(0, 200) }); }
  }
  if (out.length) await sb.from("runs").insert({ job: "agent-live", ok: out.every((o) => o.ok), detail: out });
  return { live: out };
}

async function chat(question: string, leagueId: number) {
  const since = new Date(Date.now() - 3600e3).toISOString();
  const { count } = await sb.from("runs").select("id", { count: "exact", head: true }).eq("job", "agent-chat").gte("started_at", since);
  if ((count || 0) >= 40) return { text: "Se alcanzó el límite de 40 consultas por hora. Intenta más tarde.", sources: [] };
  const [{ data: lg }, { data: st }, { data: xg }, { data: tm }] = await Promise.all([
    sb.from("leagues").select("name,season").eq("id", leagueId).single(),
    sb.from("standings").select("team_id,pos,played,w,d,l,gf,ga,pts").eq("league_id", leagueId).eq("view", "all").order("pos"),
    sb.from("xg_table").select("team_id,xg,xga,xpts").eq("league_id", leagueId),
    sb.from("teams").select("id,name"),
  ]);
  const N = new Map((tm || []).map((t) => [t.id, t.name])), X = new Map((xg || []).map((x) => [x.team_id, x]));
  const table = (st || []).map((r) => { const x: any = X.get(r.team_id) || {}; return `${r.pos}. ${N.get(r.team_id)} ${r.played}PJ ${r.w}-${r.d}-${r.l} ${r.gf}-${r.ga} ${r.pts}pts xG ${x.xg} xGC ${x.xga} xPts ${x.xpts}`; }).join("\n");
  const { data: nx } = await sb.from("matches").select("id,home_id,away_id,utc_time").eq("league_id", leagueId).eq("status", "scheduled").order("utc_time").limit(12);
  const { data: pr } = await sb.from("predictions").select("match_id,model,p_home,p_draw,p_away,pick").in("match_id", (nx || []).map((m) => m.id));
  const next = (nx || []).map((m) => { const ps = (pr || []).filter((p) => p.match_id === m.id).map((p) => `${p.model}: ${Math.round(p.p_home * 100)}/${Math.round(p.p_draw * 100)}/${Math.round(p.p_away * 100)}`).join(", ");
    return `${m.utc_time.slice(0, 10)} ${N.get(m.home_id)} vs ${N.get(m.away_id)} ${ps ? "(" + ps + ")" : ""}`; }).join("\n");
  const { data: acc } = await sb.from("predictions").select("model,correct").not("correct", "is", null);
  const accTxt = ["poisson", "gemini"].map((k) => { const a = (acc || []).filter((p) => p.model === k); return `${k}: ${a.filter((p) => p.correct).length}/${a.length}`; }).join(", ");
  const ns = await news(lg?.name || "", "lesión OR injury OR baja OR previa OR preview OR pronóstico");
  const prompt = `${TODAY()}
Eres el agente analista de una plataforma de predicción de fútbol. Responde en español, claro y con cifras, en viñetas cortas. Usa los datos de la base y las noticias; ${SEARCH ? "busca en la web lo que falte. " : "no inventes datos que no estén aquí. "}Si algo es incierto, dilo.
NOTICIAS RECIENTES RELACIONADAS:
${ns.map((n) => `- ${n.date} | ${n.title}`).join("\n") || "- ninguna"}
Liga: ${lg?.name} ${lg?.season}
TABLA:
${table}
PRÓXIMOS PARTIDOS (prob. local/empate/visita %):
${next}
ACIERTOS HISTÓRICOS DE LOS MODELOS: ${accTxt}

Pregunta del usuario: ${question}`;
  const g = await gemini(prompt);
  if (!g.sources.length) g.sources = ns.slice(0, 6).map(({ title, uri }) => ({ title, uri }));
  await sb.from("runs").insert({ job: "agent-chat", ok: true, detail: { q: question.slice(0, 200), model: g.model } });
  return { text: g.text, sources: g.sources, model: g.model, searched: g.searched, searchErr: g.searchErr.slice(0, 600) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const b = await req.json().catch(() => ({}));
    if (b.mode === "chat") {
      const q = String(b.question || "").slice(0, 1000).trim();
      if (!q) return Response.json({ error: "pregunta vacía" }, { status: 400, headers: cors });
      return Response.json(await chat(q, +b.league_id || 47), { headers: cors });
    }
    if (b.mode === "live") return Response.json(await liveNotes(), { headers: cors });
    const { data: last } = await sb.from("runs").select("started_at").eq("job", "agent-predict").order("started_at", { ascending: false }).limit(1);
    if (last?.[0] && Date.now() - +new Date(last[0].started_at) < 20 * 60e3) return Response.json({ skipped: "reciente" }, { headers: cors });
    return Response.json(await predict(), { headers: cors });
  } catch (e) { return Response.json({ error: String(e) }, { status: 500, headers: cors }); }
});
