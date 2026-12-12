// Memoria de la plataforma (cron cada 10 min):
// 1) recomendación por partido usando lo aprendido   2) congela todos los pronósticos al inicio del partido
// 3) los liquida contra el resultado real            4) aprende: aciertos, calibración, pesos y mercados a evitar
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const now = () => new Date().toISOString();
const MK: Record<string, string> = { goals: "Goles", btts: "Ambos marcan", shots: "Remates", sot: "Remates a puerta", corners: "Corners", corners_home: "Corners local", corners_away: "Corners visitante", cards: "Tarjetas" };
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

// ---------- interpretar una sugerencia escrita del agente ----------
const nrm = (s: string) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function parsePick(p: any, hn: string, an: string) {
  const t = nrm(`${p.market} ${p.selection}`), sel = nrm(p.selection);
  const ln = /(mas|menos|over|under) (?:de )?(\d+(?:[.,]\d+)?)/.exec(t);
  const line = ln ? +ln[2].replace(",", ".") : null, dir = ln ? (/mas|over/.test(ln[1]) ? "over" : "under") : null;
  const word = (n: string) => nrm(n).split(/\s+/).filter((w) => w.length > 3);
  const has = (n: string) => word(n).some((w) => t.includes(w));
  const side = has(hn) && !has(an) ? "home" : has(an) && !has(hn) ? "away" : null;
  let market = "otro";
  if (/ambos marcan|btts/.test(t)) return { market: "btts", selection: /\bno\b/.test(sel) ? "no" : "yes", side: null, line: null };
  if (/doble oportunidad|o empate/.test(t) || /(^|\s)(1x|x2)(\s|$)/.test(t)) { const s = /empate/.test(sel) ? (side === "away" ? "away_draw" : "home_draw") : "home_away"; return { market: "dc", selection: s, side: null, line: null }; }
  if (/a puerta|al arco/.test(t)) market = "sot"; else if (/remate|disparo|tiro/.test(t)) market = "shots";
  else if (/corner|esquina/.test(t)) market = "corners"; else if (/tarjeta|amarilla/.test(t)) market = "cards"; else if (/gol/.test(t)) market = "goals";
  else if (/1x2|ganador|resultado|gana|victoria|empate/.test(t)) { const s = /empate/.test(sel) && !side ? "draw" : side || (has(hn) ? "home" : has(an) ? "away" : null); return s ? { market: "1x2", selection: s, side: null, line: null } : null; }
  if (market === "otro" || line == null || !dir) return null;
  return { market, selection: dir, side: /total/.test(t) ? null : side, line };
}

// ===== núcleo de pronósticos (idéntico en la app y en el servidor) =====
// entrada: nombres, predicciones de modelos (p_home.., exp_home..), probabilidades justas del mercado, mercados del modelo, memoria (by, blocked)
function buildProgs(hn: any, an: any, ms: any, fair: any, mk: any, by: any) {
  if (!ms.length) return [];
  const av = (k: any) => { const v = ms.map((p: any) => +p[k]).filter((x: any) => x >= 0); return v.length ? v.reduce((a: any, b: any) => a + b, 0) / v.length : null; };
  const pz = (l: any, k: any) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
  const out: any[] = [];
  // memoria: corrige cada mercado según su acierto real (pestaña Todo primero, luego el modelo)
  const add = (g: any, t: any, p: any, market: any, selection: any, line: any = null, side: any = null) => {
    if (p == null || !(p > 0 && p < 1)) return;
    const base = String(selection).split(":")[0], k1 = by?.[`todo|${market}:${base}`], k2 = by?.[`modelo|${market}`];
    const L = k1 && k1.n >= 8 ? k1 : (k2 && k2.n >= 8 && base == "over" ? k2 : null);
    const cal = L ? L.cal : 1, pa = Math.max(0.01, Math.min(0.99, p * cal));
    const bad = !!(k1 && k1.n >= 10 && k1.rate < k1.avg_p - 0.12);
    out.push({ g, t, p: pa, raw: p, cal, bad, market, selection, line, side, hist: k1 && k1.n >= 3 ? { n: k1.n, rate: k1.rate } : null });
  };
  let ph: any = av("p_home"), pd: any = av("p_draw"), pa: any = av("p_away");
  if (ph == null) return [];
  if (fair?.home) { ph = (ph + +fair.home) / 2; pd = (pd + +fair.draw) / 2; pa = (pa + +fair.away) / 2; }
  const s = ph + pd + pa; ph /= s; pd /= s; pa /= s;
  add("Resultado", `Gana ${hn}`, ph, "1x2", "home"); add("Resultado", "Empate", pd, "1x2", "draw"); add("Resultado", `Gana ${an}`, pa, "1x2", "away");
  add("Doble oportunidad", `${hn} o empate (1X)`, ph + pd, "dc", "home_draw"); add("Doble oportunidad", `${an} o empate (X2)`, pa + pd, "dc", "away_draw"); add("Doble oportunidad", `${hn} o ${an} (12)`, ph + pa, "dc", "home_away");
  add("Empate no apuesta", `${hn} (empate devuelve)`, ph / (ph + pa), "dnb", "home"); add("Empate no apuesta", `${an} (empate devuelve)`, pa / (ph + pa), "dnb", "away");
  const lh: any = av("exp_home"), la: any = av("exp_away");
  if (lh > 0 && la > 0) {
    const X: any[] = []; let n = 0;
    for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const p = pz(lh, i) * pz(la, j); X.push([i, j, p]); n += p; }
    X.forEach((x) => x[2] /= n);
    const S = (fn: any) => X.reduce((a: any, [i, j, p]: any) => a + (fn(i, j) ? p : 0), 0);
    for (const l of [0.5, 1.5, 2.5, 3.5, 4.5]) { const o = S((i: any, j: any) => i + j > l); add("Goles", `Más de ${l} goles`, o, "goals", `over:${l}`, l); add("Goles", `Menos de ${l} goles`, 1 - o, "goals", `under:${l}`, l); }
    for (const [nm, sd] of [[hn, "home"], [an, "away"]]) {
      const g = (i: any, j: any) => sd == "away" ? j : i;
      add("Goles por equipo", `${nm} marca`, S((i: any, j: any) => g(i, j) > 0), "goals", `over:0.5:${sd}`, 0.5, sd);
      add("Goles por equipo", `${nm} más de 1.5 goles`, S((i: any, j: any) => g(i, j) > 1), "goals", `over:1.5:${sd}`, 1.5, sd);
      add("Goles por equipo", `${nm} no marca`, S((i: any, j: any) => g(i, j) == 0), "goals", `under:0.5:${sd}`, 0.5, sd);
    }
    const bt = S((i: any, j: any) => i && j);
    add("Ambos marcan", "Ambos marcan: Sí", bt, "btts", "yes"); add("Ambos marcan", "Ambos marcan: No", 1 - bt, "btts", "no");
    add("Ambos marcan", "Ambos marcan y más de 2.5", S((i: any, j: any) => i && j && i + j > 2), "btts_o25", "yes");
    add("Hándicap", `${hn} -1.5 (gana por 2+)`, S((i: any, j: any) => i - j >= 2), "ah", "home:-1.5", -1.5, "home"); add("Hándicap", `${an} +1.5`, S((i: any, j: any) => i - j < 2), "ah", "away:1.5", 1.5, "away");
    add("Hándicap", `${an} -1.5 (gana por 2+)`, S((i: any, j: any) => j - i >= 2), "ah", "away:-1.5", -1.5, "away"); add("Hándicap", `${hn} +1.5`, S((i: any, j: any) => j - i < 2), "ah", "home:1.5", 1.5, "home");
    add("Portería a cero", `${hn} gana sin recibir gol`, S((i: any, j: any) => i > j && j == 0), "wtn", "home"); add("Portería a cero", `${an} gana sin recibir gol`, S((i: any, j: any) => j > i && i == 0), "wtn", "away");
    X.sort((a, b) => b[2] - a[2]).slice(0, 3).forEach(([i, j, p]: any) => add("Marcador exacto", `Marcador ${i}-${j}`, p, "cs", `${i}-${j}`));
  } else {
    const o = av("p_over25"), b = av("p_btts");
    if (o != null) { add("Goles", "Más de 2.5 goles", o, "goals", "over:2.5", 2.5); add("Goles", "Menos de 2.5 goles", 1 - o, "goals", "under:2.5", 2.5); }
    if (b != null) { add("Ambos marcan", "Ambos marcan: Sí", b, "btts", "yes"); add("Ambos marcan", "Ambos marcan: No", 1 - b, "btts", "no"); }
  }
  const MKS: any = { corners: "Corners totales", cards: "Tarjetas amarillas", shots: "Remates totales", sot: "Remates a puerta" };
  for (const x of mk || []) {
    const cs = String(x.market).startsWith("corners"), g = x.market == "corners_home" ? `Corners ${hn}` : x.market == "corners_away" ? `Corners ${an}` : MKS[x.market];
    if (!g) continue; const sd = x.market == "corners_home" ? "home" : x.market == "corners_away" ? "away" : null;
    add(cs ? "Corners" : g, `${g}: más de ${x.line}`, +x.prob, x.market, `over:${x.line}`, +x.line, sd);
    add(cs ? "Corners" : g, `${g}: menos de ${x.line}`, 1 - x.prob, x.market, `under:${x.line}`, +x.line, sd);
  }
  return out.map((x) => ({ ...x, o: 1 / x.p })).sort((a, b) => b.p - a.p);
}
// apostable: probable, con cuota que aún paga algo y sin historial malo
const betable = (l: any) => l.filter((x: any) => x.p >= 0.5 && x.p <= 0.87 && x.market != "dnb" && !x.bad);
const topBets = (l: any, k: any) => betable(l).filter((y: any, i: any, a: any) => a.findIndex((z: any) => z.g == y.g) == i).slice(0, k);
// ===== fin del núcleo =====

// ---------- evaluar contra el resultado ----------
function settleOne(f: any, m: any, st: any) {
  const gh = m.home_goals, ga = m.away_goals, o = gh > ga ? "home" : gh < ga ? "away" : "draw";
  const H = st.home || {}, A = st.away || {};
  const val = (k: string) => { const a = k === "cards" ? (H.yellows ?? 0) + (H.reds ?? 0) : H[k], b = k === "cards" ? (A.yellows ?? 0) + (A.reds ?? 0) : A[k];
    if (k !== "goals" && (H[k === "cards" ? "yellows" : k] == null || A[k === "cards" ? "yellows" : k] == null)) return null;
    const x = k === "goals" ? gh : a, y = k === "goals" ? ga : b; return f.side === "home" ? x : f.side === "away" ? y : x + y; };
  let hit: boolean | null = null, outcome = "";
  if (f.market === "1x2") { hit = f.selection === o; outcome = `${gh}-${ga}`; }
  else if (f.market === "dc") { hit = f.selection === "home_draw" ? o !== "away" : f.selection === "away_draw" ? o !== "home" : o !== "draw"; outcome = `${gh}-${ga}`; }
  else if (f.market === "ah") { const mine = f.side === "away" ? ga : gh, oth = f.side === "away" ? gh : ga; hit = mine + +f.line > oth; outcome = `${gh}-${ga}`; }
  else if (f.market === "wtn") { hit = f.selection === "home" ? gh > ga && ga === 0 : ga > gh && gh === 0; outcome = `${gh}-${ga}`; }
  else if (f.market === "cs") { hit = f.full === `${gh}-${ga}`; outcome = `${gh}-${ga}`; }
  else if (f.market === "btts_o25") { hit = gh > 0 && ga > 0 && gh + ga > 2; outcome = `${gh}-${ga}`; }
  else if (f.market === "btts") { const y = gh > 0 && ga > 0; hit = f.selection === "yes" ? y : !y; outcome = y ? "ambos marcaron" : "no marcaron ambos"; }
  else { const k = f.market.startsWith("corners") ? "corners" : f.market; const v = val(k); if (v == null) return null;
    hit = f.selection === "over" ? v > +f.line : v < +f.line; outcome = `${v} ${MK[k] ? MK[k].toLowerCase() : k}`; }
  let brier = null;
  if (f.probs) { const p = f.probs; brier = +((+p.home - (o === "home" ? 1 : 0)) ** 2 + (+p.draw - (o === "draw" ? 1 : 0)) ** 2 + (+p.away - (o === "away" ? 1 : 0)) ** 2).toFixed(4); }
  else if (f.prob != null) brier = +((+f.prob - (hit ? 1 : 0)) ** 2).toFixed(4);
  const pnl = f.odds ? +(hit ? +f.odds - 1 : -1).toFixed(3) : null; // por unidad apostada
  return { outcome, hit, brier, pnl, settled_at: now() };
}

// ---------- 4) aprender ----------
async function learn() {
  // por páginas: el servidor devuelve como máximo 1000 filas por consulta
  const fs: any[] = [];
  for (let i = 0; i < 50; i++) {
    const { data } = await sb.from("forecasts").select("source,market,selection,prob,hit,brier,pnl,odds").not("settled_at", "is", null).not("hit", "is", null).order("id").range(i * 1000, i * 1000 + 999);
    fs.push(...(data || [])); if (!data || data.length < 1000) break;
  }
  const by: Record<string, any> = {};
  const acc = (k: string, f: any) => { const b = (by[k] ??= { n: 0, hits: 0, exp: 0, brier: 0, bets: 0, pnl: 0 });
    b.n++; b.hits += f.hit ? 1 : 0; b.exp += +f.prob || 0; b.brier += +f.brier || 0; if (f.pnl != null) { b.bets++; b.pnl += +f.pnl; } };
  for (const f of fs || []) { acc(`${f.source}|${f.market}`, f); if (f.source === "todo") acc(`todo|${f.market}:${String(f.selection).split(":")[0]}`, f); }
  for (const b of Object.values(by)) { b.rate = +(b.hits / b.n).toFixed(3); b.avg_p = +(b.exp / b.n).toFixed(3); b.brier = +(b.brier / b.n).toFixed(4);
    b.roi = b.bets ? +(b.pnl / b.bets).toFixed(3) : null; b.cal = +clamp((b.hits + 3) / (b.exp + 3), 0.75, 1.15).toFixed(3); }
  const B = (s: string) => by[`${s}|1x2`];
  const bm = B("mercado"), mods = [B("poisson"), B("gemini")].filter((x) => x && x.n >= 5);
  let wm = 0.5;
  if (bm && bm.n >= 20 && mods.length) { const ba = mods.reduce((a, x) => a + x.brier, 0) / mods.length; wm = +clamp(bm.brier / (bm.brier + ba), 0.2, 0.6).toFixed(2); }
  const blocked = Object.entries(by).filter(([k, b]: any) => /^(pick|rec_|todo)/.test(k) && b.n >= 10 && b.rate < b.avg_p - 0.15).map(([k]) => k);
  const cal: Record<string, number> = {}; for (const [k, b] of Object.entries(by) as any) if (k.startsWith("pick|") && b.n >= 8) cal[k.split("|")[1]] = b.cal;
  const pct = (v: number) => Math.round(v * 100) + "%";
  const lines = Object.entries(by).filter(([, b]: any) => b.n >= 5).sort((a: any, b: any) => b[1].n - a[1].n).slice(0, 14)
    .map(([k, b]: any) => `${k.replace("|", " / ")}: ${b.hits}/${b.n} aciertos (${pct(b.rate)}; prometía ${pct(b.avg_p)})${b.roi != null ? `, rendimiento ${b.roi >= 0 ? "+" : ""}${pct(b.roi)} por unidad` : ""}`);
  const note = lines.length ? `HISTORIAL REAL DE TUS PRONÓSTICOS (aprende de él): ${lines.join("; ")}.${blocked.length ? ` Mercados con bajo acierto, evítalos o sé más conservador: ${blocked.join(", ")}.` : ""} Si un mercado acierta menos de lo que prometía, baja sus probabilidades; si acierta más, puedes subirlas un poco.` : "";
  await sb.from("learning").upsert({ key: "summary", value: { by, wm, blocked, cal, note, n: (fs || []).length }, updated_at: now() });
  return { settled: (fs || []).length, wm, blocked };
}

// ---------- 1) recomendación con lo aprendido ----------
async function recommend(L: any) {
  const { data: ms } = await sb.from("matches").select("id,home_id,away_id,home:teams!matches_home_id_fkey(short_name),away:teams!matches_away_id_fkey(short_name),match_context(bookie,picks,preview,lineups,house)")
    .eq("status", "scheduled").gte("utc_time", now()).lte("utc_time", new Date(Date.now() + 72 * 3600e3).toISOString());
  const ids = (ms || []).map((m) => m.id);
  const [{ data: pr }, { data: mk }] = await Promise.all([
    sb.from("predictions").select("match_id,model,p_home,p_draw,p_away").in("match_id", ids).in("model", ["poisson", "gemini"]),
    sb.from("market_preds").select("match_id,prob").in("match_id", ids).eq("phase", "pre").eq("market", "goals").eq("line", 2.5)]);
  let n = 0;
  for (const m of ms || [] as any[]) {
    const c: any = (m as any).match_context || {}, b = c.bookie, OD = b?.odds, hn = (m as any).home?.short_name, an = (m as any).away?.short_name;
    const thin = (c.preview?.home?.n || 0) < 3 || (c.preview?.away?.n || 0) < 3;
    const wm = thin ? Math.min(0.3, L.wm) : L.wm;
    const mods = (pr || []).filter((p) => p.match_id === m.id), mp = (k: string) => mods.length ? mods.reduce((a, p: any) => a + +p["p_" + k], 0) / mods.length : null;
    const cand: any[] = [];
    const add = (t: string, mkt: string, sel: string, o: number, pm: number | null, pf: number, est = false) => {
      if (!o || o <= 1 || pm == null) return; const p = wm * pm + (1 - wm) * pf, ev = p * o - 1;
      if (L.blocked.includes(`rec_valor|${mkt}`)) return;
      cand.push({ t, market: mkt, selection: sel, o: +o.toFixed(2), p: +p.toFixed(3), ev: +ev.toFixed(3), est, k: ev > 0 ? +Math.min(0.03, (ev / (o - 1)) / 4).toFixed(4) : 0 }); };
    if (OD) { const f = b.fair, mg = 1 + (b.margin || 0);
      add(`Gana ${hn}`, "1x2", "home", OD.home, mp("home"), f.home); add("Empate", "1x2", "draw", OD.draw, mp("draw"), f.draw); add(`Gana ${an}`, "1x2", "away", OD.away, mp("away"), f.away);
      if (mp("home") != null) { add(`${hn} o empate (1X)`, "dc", "home_draw", 1 / ((f.home + f.draw) * mg), mp("home")! + mp("draw")!, f.home + f.draw, true);
        add(`${an} o empate (X2)`, "dc", "away_draw", 1 / ((f.away + f.draw) * mg), mp("away")! + mp("draw")!, f.away + f.draw, true); }
      const o25 = (mk || []).find((x) => x.match_id === m.id);
      if (o25 && OD.over25 && b.ou_fair_over != null) { add("Más de 2.5 goles", "goals", "over", OD.over25, +o25.prob, b.ou_fair_over); add("Menos de 2.5 goles", "goals", "under", OD.under25, 1 - +o25.prob, 1 - b.ou_fair_over); } }
    const val = cand.filter((x) => x.ev > 0.02 && x.p >= 0.4 && x.ev < 0.25).sort((a, b) => b.ev * b.p - a.ev * a.p)[0] || null;
    const safe = cand.filter((x) => x.o >= 1.25).sort((a, b) => b.p - a.p)[0] || null;
    // sugerencias del agente corregidas por su acierto histórico en ese mercado
    const tps = (c.picks || []).map((x: any) => { const pp = parsePick(x, hn, an), cf = pp ? L.cal[pp.market] ?? 1 : 1;
      return { ...x, prob_adj: +clamp(+x.prob * cf, 0.01, 0.99).toFixed(3), cal: cf, blocked: pp ? L.blocked.includes(`pick|${pp.market}`) : false }; });
    const tp = tps.filter((x: any) => !x.blocked).sort((a: any, b: any) => b.prob_adj - a.prob_adj)[0] || null;
    const warn = [c.lineups?.type !== "confirmed" ? "la alineación aún no está confirmada (sale ~1 h antes; el agente actualiza el análisis)" : "", thin ? "el modelo tiene pocos partidos de estos equipos y se le dio menos peso" : "", !OD ? "no hay cuotas reales de este partido" : ""].filter(Boolean);
    await sb.from("match_context").upsert({ match_id: m.id, rec: { at: now(), val, safe: safe && (!val || safe.t !== val.t) ? safe : null, tp, warn, wm, thin, learned: L.n || 0, est: cand.some((x) => x.est) } }, { onConflict: "match_id" });
    n++;
  }
  return n;
}

// ---------- 2) congelar pronósticos al inicio ----------
async function freeze(L: any) {
  const { data: ms } = await sb.from("matches").select("id,status,utc_time,home:teams!matches_home_id_fkey(name,short_name),away:teams!matches_away_id_fkey(name,short_name),match_context(picks,bookie,rec)")
    .is("frozen_at", null).lte("utc_time", new Date(Date.now() + 10 * 60e3).toISOString()).gte("utc_time", new Date(Date.now() - 400 * 864e5).toISOString())
    .neq("status", "cancelled").order("utc_time", { ascending: false }).limit(150);
  const ids = (ms || []).map((m) => m.id);
  const [{ data: pr }, { data: mk }] = await Promise.all([
    sb.from("predictions").select("match_id,model,p_home,p_draw,p_away,pick,exp_home,exp_away,p_over25,p_btts").in("match_id", ids).in("model", ["poisson", "gemini"]),
    sb.from("market_preds").select("match_id,market,line,prob").in("match_id", ids).eq("phase", "pre")]);
  let n = 0;
  for (const m of ms || [] as any[]) {
    const c: any = (m as any).match_context || {}, rows: any[] = [], hn = (m as any).home?.name, an = (m as any).away?.name;
    const late = m.status !== "scheduled" && +new Date(m.utc_time) < Date.now() - 30 * 60e3; // reconstruido después del inicio
    for (const p of (pr || []).filter((x) => x.match_id === m.id) as any[]) {
      const pick = p.pick || (["home", "draw", "away"] as const).reduce((a, k) => +p["p_" + k] > +p["p_" + a] ? k : a, "home" as string);
      rows.push({ source: p.model, market: "1x2", selection: pick, prob: +p["p_" + pick], probs: { home: +p.p_home, draw: +p.p_draw, away: +p.p_away }, label: "Resultado 1X2" }); }
    const b = c.bookie;
    if (b?.fair) { const f = b.fair, s = (["home", "draw", "away"] as const).reduce((a, k) => f[k] > f[a] ? k : a, "home" as "home" | "draw" | "away");
      rows.push({ source: "mercado", market: "1x2", selection: s, prob: +f[s].toFixed(4), odds: b.odds?.[s], probs: f, label: "Favorito de las casas" }); }
    for (const x of (mk || []).filter((x) => x.match_id === m.id))
      rows.push({ source: "modelo", market: x.market, selection: x.market === "btts" ? "yes" : "over", side: x.market === "corners_home" ? "home" : x.market === "corners_away" ? "away" : null, line: x.market === "btts" ? null : x.line, prob: x.prob, label: `${MK[x.market]}${x.market === "btts" ? ": sí" : " más de " + x.line}` });
    for (const p of c.picks || []) { const q = parsePick(p, hn, an);
      rows.push({ source: "pick", market: q?.market || "otro", selection: q ? `${q.selection}${q.line != null ? ":" + q.line : ""}${q.side ? ":" + q.side : ""}` : nrm(p.selection).slice(0, 60), side: q?.side || null, line: q?.line ?? null, prob: +p.prob || null, label: `${p.market}: ${p.selection}` }); }
    // pronósticos de la pestaña Todo: sus 3 mejores, para medir su acierto real
    const pm = (pr || []).filter((x) => x.match_id === m.id);
    for (const x of topBets(buildProgs((m as any).home?.short_name, (m as any).away?.short_name, pm, b?.fair, (mk || []).filter((x) => x.match_id === m.id), L?.by), 3))
      rows.push({ source: "todo", market: x.market, selection: x.selection, side: x.side, line: x.line, prob: +x.p.toFixed(4), label: x.t });
    for (const [k, r] of [["rec_valor", c.rec?.val], ["rec_segura", c.rec?.safe]] as const) if (r)
      rows.push({ source: k, market: r.market, selection: r.selection, side: null, line: r.market === "goals" ? 2.5 : null, prob: r.p, odds: r.o, stake: r.k || null, label: r.t });
    const clean = rows.map((r) => ({ match_id: m.id, side: null, line: null, odds: null, stake: null, probs: null, ...r, created_at: late ? m.utc_time : now() }));
    if (clean.length) await sb.from("forecasts").upsert(clean, { onConflict: "match_id,source,market,selection", ignoreDuplicates: true });
    await sb.from("matches").update({ frozen_at: now() }).eq("id", m.id); n++;
  }
  return n;
}

// ---------- 3) liquidar contra el resultado real ----------
async function settle() {
  const { data: fs } = await sb.from("forecasts").select("*,matches!inner(status,home_goals,away_goals,stats_at,utc_time)").is("settled_at", null).eq("matches.status", "finished").limit(1500);
  const mids = [...new Set((fs || []).map((f) => f.match_id))];
  const { data: st } = await sb.from("match_stats").select("match_id,side,shots,sot,corners,yellows,reds").in("match_id", mids);
  const S = new Map<number, any>(); for (const r of st || []) { const o = S.get(r.match_id) || {}; o[r.side] = r; S.set(r.match_id, o); }
  let n = 0;
  for (const f of fs || [] as any[]) {
    const m = f.matches; if (m.home_goals == null) continue;
    const ff = { ...f, full: f.selection, selection: String(f.selection).split(":")[0] };
    if (f.market === "otro") { await sb.from("forecasts").update({ outcome: "no evaluable", settled_at: now() }).eq("id", f.id); continue; }
    const needStats = !["1x2", "dc", "btts", "goals", "ah", "wtn", "cs", "btts_o25"].includes(f.market);
    if (needStats && !m.stats_at && Date.now() - +new Date(m.utc_time) < 3 * 864e5) continue; // esperar estadísticas finales
    const r = settleOne(ff, m, S.get(f.match_id) || {});
    await sb.from("forecasts").update(r || { outcome: "sin datos", settled_at: now() }).eq("id", f.id); n++;
  }
  return n;
}

Deno.serve(async () => {
  const out: Record<string, unknown> = {};
  let L: any = { wm: 0.5, blocked: [], cal: {}, n: 0 };
  try { const { data } = await sb.from("learning").select("value").eq("key", "summary").maybeSingle(); if (data) L = data.value; } catch (_) { /* sin memoria aún */ }
  try { out.frozen = await freeze(L); } catch (e) { out.frozen = String(e).slice(0, 200); }
  try { out.settled = await settle(); } catch (e) { out.settled = String(e).slice(0, 200); }
  try { out.learn = await learn(); const { data } = await sb.from("learning").select("value").eq("key", "summary").maybeSingle(); if (data) L = data.value; } catch (e) { out.learn = String(e).slice(0, 200); }
  try { out.recs = await recommend(L); } catch (e) { out.recs = String(e).slice(0, 200); }
  await sb.from("runs").insert({ job: "memory", ok: true, detail: out });
  return Response.json(out);
});
