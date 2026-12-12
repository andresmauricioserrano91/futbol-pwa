// Carga datos de FotMob, calcula predicciones Poisson+xG y evalúa aciertos.
// ?mode=full (todas las ligas) | ?mode=live (solo ligas con partidos en curso o por empezar)
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const UA = "Mozilla/5.0 (compatible; futbol-predicciones/1.0)";
const PS = ["Top scorer","Assists","Goals + Assists","FotMob rating","Expected goals (xG)","Expected assist (xA)","Chances created","Clean sheets","Goals prevented","Yellow cards"];
const TS = ["Goals per match","Goals conceded per match","Average possession","Expected goals","xG conceded","Clean sheets","Shots on target per match","Big chances"];
const gs = (s?: string) => { const m = /(\d+)\s*-\s*(\d+)/.exec(s || ""); return m ? [+m[1], +m[2]] : null; };
const chunk = <T,>(a: T[], n = 500) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
async function up(t: string, rows: any[], onConflict: string) {
  for (const c of chunk(rows)) { const { error } = await sb.from(t).upsert(c, { onConflict }); if (error) throw new Error(`${t}: ${error.message}`); }
}

async function ingestLeague(lg: { id: number; slug: string }) {
  const html = await (await fetch(`https://www.fotmob.com/leagues/${lg.id}/overview/${lg.slug}`, { headers: { "User-Agent": UA } })).text();
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("sin __NEXT_DATA__");
  const pp = JSON.parse(m[1]).props.pageProps;
  const td = pp.table?.[0]?.data || {};
  // ligas con varias tablas (grupos, hexagonales, descenso): se unen; cada equipo queda en la primera tabla donde aparece
  const groups: { name: string | null; t: any }[] = td.table ? [{ name: null, t: td.table }] : (td.tables || []).map((x: any) => ({ name: x.leagueName || null, t: x.table || {} }));
  const tbl = groups[0]?.t || {};
  const teams = new Map<number, any>();
  for (const g of groups) for (const r of g.t.all || []) if (!teams.has(r.id)) teams.set(r.id, { id: r.id, name: r.name, short_name: r.shortName || r.name });
  const fx = pp.fixtures?.allMatches || [];
  for (const x of fx) for (const s of [x.home, x.away]) if (!teams.has(+s.id)) teams.set(+s.id, { id: +s.id, name: s.name, short_name: s.shortName || s.name });
  await up("teams", [...teams.values()], "id");
  await sb.from("leagues").update({ name: pp.details.name, country: pp.details.country, season: pp.details.selectedSeason, color: pp.details.leagueColor,
    legend: (td.legend || []).map((x: any) => ({ t: x.title, c: x.color })), updated_at: new Date().toISOString() }).eq("id", lg.id);
  const st: any[] = [], seen = new Set<string>();
  groups.forEach((G, gi) => { for (const v of ["all", "home", "away"]) (G.t[v] || []).forEach((r: any, i: number) => {
    const k = `${r.id}:${v}`; if (seen.has(k)) return; seen.add(k);
    const g = gs(r.scoresStr) || [0, 0];
    st.push({ league_id: lg.id, team_id: r.id, view: v, pos: i + 1, played: r.played, w: r.wins, d: r.draws, l: r.losses, gf: g[0], ga: g[1], pts: r.pts, qual_color: r.qualColor || null, grp: groups.length > 1 ? G.name : null, gi });
  }); });
  await up("standings", st, "league_id,team_id,view");
  await up("xg_table", groups.flatMap((G) => G.t.xg || []).filter((r: any, i: number, a: any[]) => a.findIndex((x: any) => x.id === r.id) === i).map((r: any) => ({ league_id: lg.id, team_id: r.id, xg: r.xg, xga: r.xgConceded, xpts: r.xPoints, xpos: r.xPosition })), "league_id,team_id");
  await up("matches", fx.map((x: any) => {
    const s = x.status, g = gs(s.scoreStr);
    const status = s.cancelled ? "cancelled" : s.finished ? "finished" : s.started ? "live" : "scheduled";
    return { id: +x.id, league_id: lg.id, round: String(x.roundName ?? x.round), home_id: +x.home.id, away_id: +x.away.id, utc_time: s.utcTime, status,
      home_goals: g ? g[0] : null, away_goals: g ? g[1] : null, page_url: x.pageUrl ? String(x.pageUrl).split("#")[0] : null, live_minute: s.liveTime?.short || null, updated_at: new Date().toISOString() };
  }), "id");
  const ld: any[] = [];
  for (const [kind, keep] of [["players", PS], ["teams", TS]] as const)
    for (const s of pp.stats?.[kind] || []) if ((keep as readonly string[]).includes(s.header))
      (s.topThree || []).forEach((x: any, i: number) => ld.push({ league_id: lg.id, kind, stat: s.header, rank: i + 1, name: x.name || x.teamName, team: x.teamName || null, value: x.value }));
  await sb.from("leaders").delete().eq("league_id", lg.id);
  await up("leaders", ld, "league_id,kind,stat,rank");
  return { teams: teams.size, matches: fx.length };
}

const pois = (l: number, k: number) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };

async function predictLeague(leagueId: number) {
  const { data: ms } = await sb.from("matches").select("id,home_id,away_id,utc_time,status,home_goals,away_goals").eq("league_id", leagueId);
  const { data: xg } = await sb.from("xg_table").select("team_id,xg,xga").eq("league_id", leagueId);
  const fin = (ms || []).filter((m) => m.status === "finished" && m.home_goals != null);
  if (fin.length < 10) return 0;
  const S: Record<number, any> = {};
  const T = (id: number) => (S[id] ??= { hn: 0, hgf: 0, hga: 0, an: 0, agf: 0, aga: 0 });
  let th = 0, ta = 0;
  for (const m of fin) { th += m.home_goals; ta += m.away_goals;
    const h = T(m.home_id), a = T(m.away_id); h.hn++; h.hgf += m.home_goals; h.hga += m.away_goals; a.an++; a.agf += m.away_goals; a.aga += m.home_goals; }
  const ah = th / fin.length, aa = ta / fin.length, avg = (ah + aa) / 2;
  const X = new Map((xg || []).map((r) => [r.team_id, r]));
  const games = (id: number) => (S[id]?.hn || 0) + (S[id]?.an || 0);
  const shr = (r: number, n: number) => (r * n + 3) / (n + 3); // encoge hacia 1 con pocos partidos
  // fuerza = 50% goles reales en esa condición + 50% xG global (por partido), relativo a la media
  const att = (id: number, home: boolean) => { const s = T(id), n = home ? s.hn : s.an, base = home ? ah : aa;
    const g = n ? (home ? s.hgf : s.agf) / n / base : 1; const x = X.get(id); const gx = x && games(id) ? (+x.xg / games(id)) / avg : g;
    return shr(0.5 * g + 0.5 * gx, n); };
  const def = (id: number, home: boolean) => { const s = T(id), n = home ? s.hn : s.an, base = home ? aa : ah;
    const g = n ? (home ? s.hga : s.aga) / n / base : 1; const x = X.get(id); const gx = x && games(id) ? (+x.xga / games(id)) / avg : g;
    return shr(0.5 * g + 0.5 * gx, n); };
  const now = Date.now(), horizon = now + 10 * 864e5;
  const up_ = (ms || []).filter((m) => m.status === "scheduled" && +new Date(m.utc_time) < horizon && +new Date(m.utc_time) > now);
  const rows = up_.map((m) => {
    const lh = ah * att(m.home_id, true) * def(m.away_id, false), la = aa * att(m.away_id, false) * def(m.home_id, true);
    let ph = 0, pd = 0, pa = 0, o25 = 0, btts = 0; const sc: any[] = [];
    for (let i = 0; i <= 9; i++) for (let j = 0; j <= 9; j++) { const p = pois(lh, i) * pois(la, j);
      if (i > j) ph += p; else if (i === j) pd += p; else pa += p; if (i + j > 2) o25 += p; if (i && j) btts += p; sc.push([i, j, p]); }
    const t = ph + pd + pa; ph /= t; pd /= t; pa /= t; sc.sort((a, b) => b[2] - a[2]);
    const pick = ph >= pd && ph >= pa ? "home" : pa >= pd ? "away" : "draw";
    return { match_id: m.id, model: "poisson", phase: "pre", p_home: +ph.toFixed(4), p_draw: +pd.toFixed(4), p_away: +pa.toFixed(4),
      exp_home: +lh.toFixed(2), exp_away: +la.toFixed(2), p_over25: +o25.toFixed(4), p_btts: +btts.toFixed(4),
      top_scores: sc.slice(0, 5).map(([i, j, p]) => ({ s: `${i}-${j}`, p: +p.toFixed(4) })), pick, confidence: +Math.max(ph, pd, pa).toFixed(4) };
  });
  if (rows.length) {
    await sb.from("predictions").delete().eq("model", "poisson").eq("phase", "pre").in("match_id", rows.map((r) => r.match_id));
    for (const c of chunk(rows)) { const { error } = await sb.from("predictions").insert(c); if (error) throw new Error(error.message); }
  }
  return rows.length;
}

async function evaluate() {
  const { data } = await sb.from("predictions").select("id,p_home,p_draw,p_away,pick,matches!inner(status,home_goals,away_goals)")
    .is("correct", null).eq("matches.status", "finished").limit(1000);
  for (const p of data || []) { const m: any = (p as any).matches; if (m.home_goals == null) continue;
    const o = m.home_goals > m.away_goals ? "home" : m.home_goals < m.away_goals ? "away" : "draw";
    const brier = (+p.p_home - (o === "home" ? 1 : 0)) ** 2 + (+p.p_draw - (o === "draw" ? 1 : 0)) ** 2 + (+p.p_away - (o === "away" ? 1 : 0)) ** 2;
    await sb.from("predictions").update({ correct: p.pick === o, brier: +brier.toFixed(4) }).eq("id", p.id); }
  return data?.length || 0;
}

Deno.serve(async (req) => {
  const mode = new URL(req.url).searchParams.get("mode") === "live" ? "live" : "full";
  // freno anti-abuso: no repetir el mismo modo antes de 2 minutos
  const { data: last } = await sb.from("runs").select("started_at").eq("job", "ingest-" + mode).eq("ok", true).order("started_at", { ascending: false }).limit(1);
  if (last?.[0] && Date.now() - +new Date(last[0].started_at) < 120e3) return Response.json({ skipped: "reciente" });
  let { data: leagues } = await sb.from("leagues").select("id,slug").eq("active", true);
  if (mode === "live") {
    const a = new Date(Date.now() - 150 * 60e3).toISOString(), b = new Date(Date.now() + 10 * 60e3).toISOString();
    const { data: act } = await sb.from("matches").select("league_id").gte("utc_time", a).lte("utc_time", b).in("status", ["scheduled", "live"]);
    const ids = new Set((act || []).map((x) => x.league_id));
    leagues = (leagues || []).filter((l) => ids.has(l.id));
    if (!leagues.length) return Response.json({ skipped: "sin partidos en curso" });
  }
  const detail: Record<string, unknown> = {}; let ok = true;
  for (const lg of leagues || []) {
    try { detail[lg.id] = await ingestLeague(lg); if (mode === "full") (detail[lg.id] as any).preds = await predictLeague(lg.id); }
    catch (e) { ok = false; detail[lg.id] = String(e); }
  }
  detail.evaluated = await evaluate();
  await sb.from("runs").insert({ job: "ingest-" + mode, ok, detail });
  return Response.json({ ok, detail });
});
