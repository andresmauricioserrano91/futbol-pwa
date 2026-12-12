// Estadísticas por partido (FotMob) + probabilidades por mercado antes y durante el partido.
// Cada ejecución (cron cada 3 min): 1) partidos en vivo  2) previas (árbitro, h2h, alineaciones, contexto)  3) stats de jugados  4) mercados pre-partido (cada hora)
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const UA = "Mozilla/5.0 (compatible; futbol-predicciones/1.0)";
const T0 = Date.now(), BUDGET = 110e3, left = () => BUDGET - (Date.now() - T0);
const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, "")); return isNaN(n) ? null : n; };

async function page(url: string) {
  const html = await (await fetch("https://www.fotmob.com" + url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) })).text();
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("sin datos");
  return JSON.parse(m[1]).props.pageProps;
}
function parseStats(pp: any) {
  const groups = pp.content?.stats?.Periods?.All?.stats || [];
  const f: Record<string, any[]> = {};
  for (const g of groups) for (const s of g.stats || []) if (s.stats && s.stats[0] != null && !(s.title in f)) f[s.title] = s.stats;
  if (!Object.keys(f).length) return null;
  const side = (i: number) => ({ shots: num(f["Total shots"]?.[i]), sot: num(f["Shots on target"]?.[i]), corners: num(f["Corners"]?.[i]),
    yellows: num(f["Yellow cards"]?.[i]), reds: num(f["Red cards"]?.[i]), fouls: num(f["Fouls committed"]?.[i]),
    xg: num(f["Expected goals (xG)"]?.[i]), possession: num(f["Ball possession"]?.[i]), big_chances: num(f["Big chances"]?.[i]) });
  return [side(0), side(1)];
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { while (q.length && left() > 15e3) await fn(q.shift()!).catch(() => {}); }));
}
async function saveStats(m: any, pp: any, minute: string | null) {
  const st = parseStats(pp); if (!st) return false;
  await sb.from("match_stats").upsert(["home", "away"].map((side, i) => ({ match_id: m.id, side, team_id: i ? m.away_id : m.home_id, ...st[i], minute, updated_at: new Date().toISOString() })), { onConflict: "match_id,side" });
  return true;
}

// ---------- distribuciones ----------
const pois = (l: number, k: number) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
function pAtLeast(mean: number, k: number, disp = 1) { // P(X >= k), binomial negativa con varianza = disp*media
  if (k <= 0) return 1; if (mean <= 0) return 0;
  let pmf: (n: number, prev: number) => number, p0: number;
  if (disp <= 1.01) { p0 = Math.exp(-mean); pmf = (n, prev) => prev * mean / n; }
  else { const p = 1 / disp, r = mean * p / (1 - p); p0 = Math.pow(p, r); pmf = (n, prev) => prev * (n - 1 + r) / n * (1 - p); }
  let cdf = p0, cur = p0; for (let n = 1; n < k; n++) { cur = pmf(n, cur); cdf += cur; }
  return Math.max(0, Math.min(1, 1 - cdf));
}
const DISP: Record<string, number> = { shots: 1.35, sot: 1.25, corners: 1.5, cards: 1.3 };
const LINES: Record<string, number[]> = { shots: [20.5, 22.5, 24.5, 26.5], sot: [6.5, 7.5, 8.5, 9.5], corners: [7.5, 8.5, 9.5, 10.5], cards: [2.5, 3.5, 4.5, 5.5],
  corners_home: [3.5, 4.5, 5.5], corners_away: [2.5, 3.5, 4.5], goals: [0.5, 1.5, 2.5, 3.5] };

// ---------- perfiles de equipos y árbitros ----------
async function profiles(leagueId: number) {
  const { data } = await sb.from("match_stats").select("match_id,side,team_id,shots,sot,corners,yellows,fouls,matches!inner(league_id,status,home_id,away_id,referee)")
    .eq("matches.league_id", leagueId).eq("matches.status", "finished").limit(5000);
  const byMatch = new Map<number, any>();
  for (const r of data || []) { const o = byMatch.get(r.match_id) || { m: (r as any).matches }; o[r.side] = r; byMatch.set(r.match_id, o); }
  const T: Record<string, any> = {}, R: Record<string, any> = {}, L = { n: 0, shots: 0, sot: 0, corners: 0, cards: 0 };
  const acc = (key: string, own: any, opp: any) => { const t = (T[key] ??= { n: 0, shots: 0, sot: 0, corners: 0, yellows: 0, fouls: 0, shots_c: 0, sot_c: 0, corners_c: 0 });
    t.n++; t.shots += own.shots || 0; t.sot += own.sot || 0; t.corners += own.corners || 0; t.yellows += own.yellows || 0; t.fouls += own.fouls || 0;
    t.shots_c += opp.shots || 0; t.sot_c += opp.sot || 0; t.corners_c += opp.corners || 0; };
  for (const { m, home, away } of byMatch.values()) { if (!home || !away || home.shots == null) continue;
    acc(`${m.home_id}:home`, home, away); acc(`${m.away_id}:away`, away, home);
    L.n++; L.shots += home.shots + away.shots; L.sot += home.sot + away.sot; L.corners += home.corners + away.corners; L.cards += (home.yellows || 0) + (away.yellows || 0);
    if (m.referee) { const r = (R[m.referee] ??= { n: 0, cards: 0, fouls: 0 }); r.n++; r.cards += (home.yellows || 0) + (away.yellows || 0); r.fouls += (home.fouls || 0) + (away.fouls || 0); } }
  const avg = (t: any) => t && t.n ? Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k === "n" ? v : +(v as number / t.n).toFixed(2)])) : null;
  const lg = L.n ? { n: L.n, shots: L.shots / L.n, sot: L.sot / L.n, corners: L.corners / L.n, cards: L.cards / L.n } : null;
  return { team: (id: number, side: string) => avg(T[`${id}:${side}`]), ref: (name?: string) => name && R[name] ? avg(R[name]) : null, lg };
}
// mezcla con la media de la liga cuando hay pocos partidos
const shr = (v: number | undefined, n: number, prior: number, k = 3) => v == null ? prior : (v * n + prior * k) / (n + k);

function preExpect(P: any, m: any) {
  const H = P.team(m.home_id, "home"), A = P.team(m.away_id, "away"), lg = P.lg; if (!lg) return null;
  const hs = lg.shots / 2, hc = lg.corners / 2, hy = lg.cards / 2, hsot = lg.sot / 2;
  const nH = H?.n || 0, nA = A?.n || 0;
  const e = {
    shots_home: (shr(H?.shots, nH, hs) + shr(A?.shots_c, nA, hs)) / 2, shots_away: (shr(A?.shots, nA, hs) + shr(H?.shots_c, nH, hs)) / 2,
    sot_home: (shr(H?.sot, nH, hsot) + shr(A?.sot_c, nA, hsot)) / 2, sot_away: (shr(A?.sot, nA, hsot) + shr(H?.sot_c, nH, hsot)) / 2,
    corners_home: (shr(H?.corners, nH, hc) + shr(A?.corners_c, nA, hc)) / 2, corners_away: (shr(A?.corners, nA, hc) + shr(H?.corners_c, nH, hc)) / 2,
    cards: 0, ref: P.ref(m.referee), H, A,
  };
  const teamCards = shr(H?.yellows, nH, hy) + shr(A?.yellows, nA, hy);
  e.cards = e.ref && e.ref.n >= 3 ? 0.5 * teamCards + 0.5 * e.ref.cards : teamCards;
  return e;
}
function marketRows(id: number, phase: string, e: any, cur: any = null, rem = 1) {
  const rows: any[] = [], now = new Date().toISOString();
  const add = (market: string, mean: number, have = 0) => { const remMean = phase === "live" ? mean : mean;
    for (const line of LINES[market]) rows.push({ match_id: id, phase, market, line, prob: +pAtLeast(remMean, Math.ceil(line) - have, DISP[market.split("_")[0]] || 1).toFixed(4), expected: +(have + remMean).toFixed(2), updated_at: now }); };
  const c = cur || { shots: 0, sot: 0, corners: 0, cards: 0, corners_home: 0, corners_away: 0 };
  add("shots", (e.shots_home + e.shots_away) * rem, c.shots); add("sot", (e.sot_home + e.sot_away) * rem, c.sot);
  add("corners", (e.corners_home + e.corners_away) * rem, c.corners); add("corners_home", e.corners_home * rem, c.corners_home);
  add("corners_away", e.corners_away * rem, c.corners_away); add("cards", e.cards * rem, c.cards);
  return rows;
}
function goalRows(id: number, phase: string, lh: number, la: number, gh = 0, ga = 0) {
  let ph = 0, pd = 0, pa = 0, btts = 0; const over = [0, 0, 0, 0];
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const p = pois(lh, i) * pois(la, j), H = gh + i, A = ga + j;
    if (H > A) ph += p; else if (H === A) pd += p; else pa += p; if (H && A) btts += p; LINES.goals.forEach((l, k) => { if (H + A > l) over[k] += p; }); }
  const t = ph + pd + pa, now = new Date().toISOString();
  const rows = LINES.goals.map((line, k) => ({ match_id: id, phase, market: "goals", line, prob: +(over[k] / t).toFixed(4), expected: +(gh + ga + lh + la).toFixed(2), updated_at: now }));
  rows.push({ match_id: id, phase, market: "btts", line: 0, prob: +(btts / t).toFixed(4), expected: null as any, updated_at: now });
  return { rows, ph: ph / t, pd: pd / t, pa: pa / t, btts: btts / t, o25: over[2] / t };
}
async function replaceMarkets(id: number, phase: string, rows: any[]) {
  await sb.from("market_preds").delete().eq("match_id", id).eq("phase", phase);
  if (rows.length) await sb.from("market_preds").insert(rows);
}

// ---------- 1) en vivo ----------
const minuteOf = (s?: string | null) => { if (!s) return null; if (/HT|desc|half/i.test(s)) return 45; const m = /(\d+)(?:\+(\d+))?/.exec(s); return m ? Math.min(90, +m[1]) : null; };
async function live() {
  const a = new Date(Date.now() - 150 * 60e3).toISOString(), b = new Date(Date.now() + 2 * 60e3).toISOString();
  const { data: ms } = await sb.from("matches").select("id,league_id,home_id,away_id,utc_time,status,page_url,referee")
    .not("page_url", "is", null).gte("utc_time", a).lte("utc_time", b).in("status", ["scheduled", "live"]);
  const profs = new Map<number, any>(); let n = 0;
  await pool(ms || [], 4, async (m) => {
    const pp = await page(m.page_url);
    const hs = pp.header?.status || {}, sc = /(\d+)\s*-\s*(\d+)/.exec(hs.scoreStr || "");
    const status = hs.cancelled ? "cancelled" : hs.finished ? "finished" : hs.started ? "live" : "scheduled";
    const minute = hs.liveTime?.short || null;
    await sb.from("matches").update({ status, home_goals: sc ? +sc[1] : null, away_goals: sc ? +sc[2] : null, live_minute: minute, updated_at: new Date().toISOString() }).eq("id", m.id);
    if (status !== "live") return;
    await saveStats(m, pp, minute);
    const t = minuteOf(minute) ?? Math.min(90, Math.max(1, (Date.now() - +new Date(m.utc_time)) / 60e3));
    const rem = Math.max(0, 90 - t) / 90, st = parseStats(pp);
    if (!profs.has(m.league_id)) profs.set(m.league_id, await profiles(m.league_id));
    const e = preExpect(profs.get(m.league_id), m);
    const { data: po } = await sb.from("predictions").select("exp_home,exp_away").eq("match_id", m.id).eq("model", "poisson").maybeSingle();
    const gh = sc ? +sc[1] : 0, ga = sc ? +sc[2] : 0;
    // ritmo en vivo: a partir del minuto 15 se mezcla 50% previa + 50% lo que está pasando
    const w = t >= 15 ? 0.5 : 0, pace = (v: number | null | undefined, pre: number) => (1 - w) * pre + w * ((v ?? 0) / t * 90);
    let lh = (po?.exp_home ?? 1.4), la = (po?.exp_away ?? 1.1);
    if (st) { lh = pace(st[0].xg, lh); la = pace(st[1].xg, la); }
    const g = goalRows(m.id, "live", lh * rem, la * rem, gh, ga);
    let rows = g.rows;
    if (e && st) {
      const live_e = { ...e, shots_home: pace(st[0].shots, e.shots_home), shots_away: pace(st[1].shots, e.shots_away), sot_home: pace(st[0].sot, e.sot_home), sot_away: pace(st[1].sot, e.sot_away),
        corners_home: pace(st[0].corners, e.corners_home), corners_away: pace(st[1].corners, e.corners_away), cards: pace((st[0].yellows || 0) + (st[1].yellows || 0), e.cards) };
      rows = rows.concat(marketRows(m.id, "live", live_e, { shots: (st[0].shots || 0) + (st[1].shots || 0), sot: (st[0].sot || 0) + (st[1].sot || 0), corners: (st[0].corners || 0) + (st[1].corners || 0),
        corners_home: st[0].corners || 0, corners_away: st[1].corners || 0, cards: (st[0].yellows || 0) + (st[1].yellows || 0) }, rem));
    }
    await replaceMarkets(m.id, "live", rows);
    await sb.from("predictions").delete().eq("match_id", m.id).eq("model", "live");
    await sb.from("predictions").insert({ match_id: m.id, model: "live", phase: "live", p_home: +g.ph.toFixed(4), p_draw: +g.pd.toFixed(4), p_away: +g.pa.toFixed(4),
      exp_home: +(gh + lh * rem).toFixed(2), exp_away: +(ga + la * rem).toFixed(2), p_over25: +g.o25.toFixed(4), p_btts: +g.btts.toFixed(4),
      pick: g.ph >= g.pd && g.ph >= g.pa ? "home" : g.pa >= g.pd ? "away" : "draw", confidence: +Math.max(g.ph, g.pd, g.pa).toFixed(4), reasoning: `Minuto ${minute ?? Math.round(t)}` });
    n++;
  });
  return n;
}

// ---------- 2) previas: árbitro, h2h, alineaciones y contexto ----------
async function previews() {
  const { data: ms } = await sb.from("matches").select("id,utc_time,home_id,away_id,page_url,referee,match_context(updated_at,h2h,lineups_at,lineups)")
    .eq("status", "scheduled").not("page_url", "is", null).gte("utc_time", new Date().toISOString())
    .lte("utc_time", new Date(Date.now() + 72 * 3600e3).toISOString()).order("utc_time").limit(120);
  const now = Date.now();
  const todo = (ms || []).filter((m: any) => { const mc = m.match_context || {}, at = mc.h2h?.at || 0, lat = +new Date(mc.lineups_at || 0), ko = +new Date(m.utc_time) - now;
    const lineupDue = ko < 100 * 60e3 && mc.lineups?.type !== "confirmed" && now - lat > 8 * 60e3; // alineación confirmada ~1 h antes
    return lineupDue || !at || !mc.lineups_at || (!m.referee && now - at > 3 * 3600e3) || now - at > 12 * 3600e3; })
    .sort((a: any, b: any) => +new Date(a.utc_time) - +new Date(b.utc_time)).slice(0, 14);
  let n = 0;
  await pool(todo, 4, async (m: any) => {
    const pp = await page(m.page_url), c = pp.content || {}, ib = c.matchFacts?.infoBox || {};
    const referee = ib.Referee?.text || null;
    const h = c.h2h || {}, teams = pp.header?.teams || [];
    const past = (h.matches || []).filter((x: any) => x.finished || x.status?.finished).slice(0, 12).map((x: any) => ({ date: (x.time?.utcTime || "").slice(0, 10), comp: x.league?.name, home: x.home?.name, away: x.away?.name, score: x.status?.scoreStr || null }));
    const h2h = { at: Date.now(), summary: h.summary || null, teams: teams.map((t: any) => t.name), matches: past };
    const insights = (c.matchFacts?.insights || []).filter((i: any) => i.text).map((i: any) => { const t = teams.find((x: any) => x.id == i.teamId); return (t ? t.name + ": " : "") + i.text; }).slice(0, 10);
    await sb.from("matches").update({ referee }).eq("id", m.id);
    const { lineups, extra } = context(pp, m);
    await sb.from("match_context").upsert({ match_id: m.id, h2h, insights, lineups, extra, lineups_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "match_id" });
    n++;
  });
  return n;
}

// alineaciones, bajas (lesión/suspensión), descanso y carga, fase del torneo, estadio, clima, árbitro
function context(pp: any, m: any) {
  const c = pp.content || {}, lu = c.lineup || {}, ib = c.matchFacts?.infoBox || {}, g = pp.general || {};
  const pl = (x: any) => ({ name: x.name, pos: x.positionId ?? x.usualPlayingPositionId ?? null, rating: x.performance?.seasonRating ?? null,
    goals: x.performance?.seasonGoals ?? null, assists: x.performance?.seasonAssists ?? null, value: x.marketValue ?? null, age: x.age ?? null });
  const team = (t: any) => {
    if (!t) return null;
    const st = (t.starters || []).map(pl), out = (t.unavailable || []).map((x: any) => ({ ...pl(x), type: x.unavailability?.type || null, back: x.unavailability?.expectedReturn || null }));
    const rs = st.map((x: any) => x.rating).filter((v: any) => v), ro = out.map((x: any) => x.rating).filter((v: any) => v);
    return { formation: t.formation || null, coach: t.coach?.name || null, starters: st, out, bench: (t.subs || []).slice(0, 9).map((x: any) => x.name),
      avg_rating: rs.length ? +(rs.reduce((a: number, b: number) => a + b, 0) / rs.length).toFixed(2) : null,
      key_out: out.filter((x: any) => (x.rating || 0) >= 6.9 || (x.value || 0) >= 15e6).map((x: any) => x.name),
      out_rating: ro.length ? +(ro.reduce((a: number, b: number) => a + b, 0) / ro.length).toFixed(2) : null,
      value: t.totalStarterMarketValue || null, age: t.averageStarterAge || null };
  };
  const ko = +new Date(m.utc_time);
  const load = (form: any[]) => {
    const ds = (form || []).map((f: any) => +new Date(f.date?.utcTime || f.tooltipText?.utcTime || 0)).filter((d: number) => d && d < ko).sort((a: number, b: number) => b - a);
    return { rest_days: ds[0] ? +((ko - ds[0]) / 864e5).toFixed(1) : null, games_14d: ds.filter((d: number) => ko - d <= 14 * 864e5).length,
      form: (form || []).map((f: any) => f.resultString).join("") };
  };
  const tf = c.matchFacts?.teamForm || [];
  const rs = Object.fromEntries((ib.Referee?.stats || []).map((x: any) => [x.type, x.valueType === "perMatch" ? { v: x.value, avg: x.average ?? null } : x.value]));
  const w = c.weather;
  return {
    lineups: { type: lu.lineupType || null, home: team(lu.homeTeam), away: team(lu.awayTeam) },
    extra: { round: g.leagueRoundName || ib.Tournament?.roundName || null, leg: ib.legInfo || null, league: g.leagueName || null,
      stadium: ib.Stadium ? { name: ib.Stadium.name, city: ib.Stadium.city, capacity: ib.Stadium.capacity, surface: ib.Stadium.surface } : null,
      weather: w ? { temp: w.temperature, desc: w.description, rain: w.precipChance, wind: w.windSpeed } : null,
      kickoff: m.utc_time, home_load: load(tf[0]), away_load: load(tf[1]),
      referee: ib.Referee ? { name: ib.Referee.text, country: ib.Referee.country, ...rs } : null }
  };
}

// ---------- 3) estadísticas de partidos jugados (relleno histórico) ----------
async function backfill() {
  const { data: ms } = await sb.from("matches").select("id,home_id,away_id,page_url,referee").eq("status", "finished").is("stats_at", null).not("page_url", "is", null)
    .order("utc_time", { ascending: false }).limit(24);
  let n = 0;
  await pool(ms || [], 6, async (m) => {
    const pp = await page(m.page_url);
    await saveStats(m, pp, "FT");
    const referee = pp.content?.matchFacts?.infoBox?.Referee?.text || m.referee || null;
    await sb.from("matches").update({ stats_at: new Date().toISOString(), referee }).eq("id", m.id);
    n++;
  });
  return n;
}

// ---------- 4) mercados pre-partido ----------
async function preMarkets() {
  const { data: ms } = await sb.from("matches").select("id,league_id,home_id,away_id,referee,match_context(extra)").eq("status", "scheduled")
    .gte("utc_time", new Date().toISOString()).lte("utc_time", new Date(Date.now() + 10 * 864e5).toISOString());
  const { data: pos } = await sb.from("predictions").select("match_id,exp_home,exp_away").eq("model", "poisson").in("match_id", (ms || []).map((m) => m.id));
  const PO = new Map((pos || []).map((p) => [p.match_id, p])); const profs = new Map<number, any>(); let n = 0;
  for (const m of ms || []) {
    if (left() < 10e3) break;
    if (!profs.has(m.league_id)) profs.set(m.league_id, await profiles(m.league_id));
    const e = preExpect(profs.get(m.league_id), m), po = PO.get(m.id);
    const fr = (m as any).match_context?.extra?.referee; // promedio del árbitro en FotMob (temporada, todas las competiciones)
    if (e && fr?.yellowCards?.v && (!e.ref || e.ref.n < 5)) { e.ref = { n: fr.matches || 0, cards: fr.yellowCards.v, fouls: fr.fouls?.v ?? null, src: "fotmob" };
      const tc = e.cards; e.cards = 0.5 * tc + 0.5 * fr.yellowCards.v; }
    let rows: any[] = []; if (po) rows = goalRows(m.id, "pre", +po.exp_home, +po.exp_away).rows; if (e) rows = rows.concat(marketRows(m.id, "pre", e));
    if (e) await sb.from("match_context").upsert({ match_id: m.id, preview: { home: e.H, away: e.A, referee: m.referee, ref: e.ref,
      exp: { shots_home: +e.shots_home.toFixed(1), shots_away: +e.shots_away.toFixed(1), sot_home: +e.sot_home.toFixed(1), sot_away: +e.sot_away.toFixed(1),
        corners_home: +e.corners_home.toFixed(1), corners_away: +e.corners_away.toFixed(1), cards: +e.cards.toFixed(1) } }, updated_at: new Date().toISOString() }, { onConflict: "match_id" });
    await replaceMarkets(m.id, "pre", rows); n++;
  }
  return n;
}

Deno.serve(async () => {
  const detail: Record<string, unknown> = {};
  for (const [k, fn] of [["live", live], ["previews", previews], ["backfill", backfill]] as const) {
    try { if (left() > 20e3) detail[k] = await fn(); } catch (e) { detail[k] = String(e).slice(0, 200); }
  }
  const { data: last } = await sb.from("runs").select("started_at").eq("job", "stats-markets").order("started_at", { ascending: false }).limit(1);
  if (!last?.[0] || Date.now() - +new Date(last[0].started_at) > 55 * 60e3) {
    try { detail.markets = await preMarkets(); await sb.from("runs").insert({ job: "stats-markets", ok: true, detail: { n: detail.markets } }); } catch (e) { detail.markets = String(e).slice(0, 200); }
  }
  await sb.from("runs").insert({ job: "stats", ok: true, detail });
  return Response.json(detail);
});
