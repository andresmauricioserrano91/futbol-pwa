// Cuotas reales (The Odds API, secreto ODDS_API_KEY) + lectura "desde la casa de apuestas":
// probabilidad justa sin margen, margen, movimiento de línea apertura→actual y ventaja del modelo frente al mercado.
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const KEY = Deno.env.get("ODDS_API_KEY");
const SPORT: Record<number, string> = { 47: "soccer_epl", 87: "soccer_spain_la_liga", 55: "soccer_italy_serie_a", 54: "soccer_germany_bundesliga",
  53: "soccer_france_ligue_one", 42: "soccer_uefa_champs_league",
  73: "soccer_uefa_europa_league", 112: "soccer_argentina_primera_division", 268: "soccer_brazil_campeonato", 230: "soccer_mexico_ligamx", 130: "soccer_usa_mls",
  273: "soccer_chile_campeonato", 45: "soccer_conmebol_copa_libertadores" };
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/\b(fc|cf|ac|as|ss|sc|afc|cd|rc|rcd|ud|sd|ca|club|de|del|la|1\.|calcio|olympique|stade|sport|sporting|vfb|vfl|tsg|borussia|real)\b/g, " ")
  .replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2);
const sim = (a: string, b: string) => { const A = norm(a), B = norm(b); if (!A.length || !B.length) return 0;
  return A.filter((x) => B.some((y) => y.startsWith(x) || x.startsWith(y))).length / Math.min(A.length, B.length); };
const med = (xs: number[]) => { const s = xs.filter((x) => x > 1).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

async function fetchLeague(lid: number, matches: any[]) {
  const r = await fetch(`https://api.the-odds-api.com/v4/sports/${SPORT[lid]}/odds/?apiKey=${KEY}&regions=eu&markets=h2h,totals&oddsFormat=decimal`, { signal: AbortSignal.timeout(20000) });
  const left = +(r.headers.get("x-requests-remaining") || 0);
  if (!r.ok) throw new Error(`odds ${r.status}`);
  const evs = await r.json(); let n = 0;
  for (const e of evs) {
    const t = +new Date(e.commence_time);
    const m = matches.find((x) => Math.abs(+new Date(x.utc_time) - t) < 3 * 3600e3 && sim(x.home, e.home_team) >= 0.5 && sim(x.away, e.away_team) >= 0.5);
    if (!m) continue;
    const rows: any[] = [];
    for (const b of e.bookmakers || []) {
      const row: any = { match_id: m.id, source: "the-odds-api", bookmaker: b.title, updated_at: new Date().toISOString() };
      for (const mk of b.markets || []) {
        if (mk.key === "h2h") for (const o of mk.outcomes) { if (o.name === e.home_team) row.home = o.price; else if (o.name === e.away_team) row.away = o.price; else row.draw = o.price; }
        if (mk.key === "totals") for (const o of mk.outcomes) if (o.point === 2.5) { if (o.name === "Over") row.over25 = o.price; else row.under25 = o.price; }
      }
      if (row.home) rows.push(row);
    }
    if (!rows.length) continue;
    const cons: any = { match_id: m.id, source: "the-odds-api", bookmaker: "Consenso", updated_at: new Date().toISOString() };
    for (const k of ["home", "draw", "away", "over25", "under25"]) cons[k] = med(rows.map((x) => x[k]));
    rows.push(cons);
    const { data: prev } = await sb.from("odds").select("bookmaker,home,draw,away,over25,open_home,open_draw,open_away,open_over25").eq("match_id", m.id).eq("source", "the-odds-api");
    const P = new Map((prev || []).map((p: any) => [p.bookmaker, p]));
    for (const x of rows) { const p: any = P.get(x.bookmaker) || {};
      x.open_home = p.open_home ?? p.home ?? x.home; x.open_draw = p.open_draw ?? p.draw ?? x.draw; x.open_away = p.open_away ?? p.away ?? x.away; x.open_over25 = p.open_over25 ?? p.over25 ?? x.over25; }
    await sb.from("odds").delete().eq("match_id", m.id).neq("source", "the-odds-api");
    await sb.from("odds").upsert(rows, { onConflict: "match_id,bookmaker" });
    await bookie(m.id, cons, rows.length - 1); n++;
  }
  return { n, events: evs.length, left };
}

// Lectura desde la casa: el público suele cargar al favorito, a los equipos grandes y al "más goles";
// la casa protege ese lado acortando su cuota. Si el modelo ve al lado popular por debajo de lo que paga el mercado,
// ese es el resultado que le conviene a la casa; la ventaja (edge) aparece en el lado contrario.
async function bookie(mid: number, c: any, books: number) {
  const inv = [c.home, c.draw, c.away].map((x) => x ? 1 / x : 0), s = inv.reduce((a, b) => a + b, 0);
  if (!s) return;
  const fair = { home: inv[0] / s, draw: inv[1] / s, away: inv[2] / s };
  const ou = c.over25 && c.under25 ? { over: (1 / c.over25) / (1 / c.over25 + 1 / c.under25), margin: 1 / c.over25 + 1 / c.under25 - 1 } : null;
  const move = { home: c.open_home ? +(c.home / c.open_home - 1).toFixed(3) : 0, draw: c.open_draw ? +(c.draw / c.open_draw - 1).toFixed(3) : 0, away: c.open_away ? +(c.away / c.open_away - 1).toFixed(3) : 0 };
  const { data: pr } = await sb.from("predictions").select("model,p_home,p_draw,p_away").eq("match_id", mid).in("model", ["poisson", "gemini"]);
  const { data: mk } = await sb.from("market_preds").select("market,line,prob").eq("match_id", mid).eq("phase", "pre").eq("market", "goals").eq("line", 2.5);
  const mods = (pr || []).map((p: any) => [+p.p_home, +p.p_draw, +p.p_away]);
  const model = mods.length ? [0, 1, 2].map((i) => mods.reduce((a, m) => a + m[i], 0) / mods.length) : null;
  const fav = (["home", "draw", "away"] as const).reduce((a, k) => fair[k] > fair[a] ? k : a, "home" as "home" | "draw" | "away");
  const value: any[] = [];
  if (model) (["home", "draw", "away"] as const).forEach((k, i) => { const edge = model[i] * c[k] - 1; if (edge > 0.03) value.push({ market: "1X2", pick: k, odds: c[k], model_p: +model[i].toFixed(3), fair_p: +fair[k].toFixed(3), edge: +edge.toFixed(3) }); });
  const pOver = mk?.[0]?.prob != null ? +mk[0].prob : null;
  if (pOver != null && c.over25) { const e1 = pOver * c.over25 - 1, e2 = (1 - pOver) * c.under25 - 1;
    if (e1 > 0.03) value.push({ market: "Goles", pick: "over 2.5", odds: c.over25, model_p: +pOver.toFixed(3), fair_p: ou ? +ou.over.toFixed(3) : null, edge: +e1.toFixed(3) });
    if (e2 > 0.03) value.push({ market: "Goles", pick: "under 2.5", odds: c.under25, model_p: +(1 - pOver).toFixed(3), fair_p: ou ? +(1 - ou.over).toFixed(3) : null, edge: +e2.toFixed(3) }); }
  const favIdx = ["home", "draw", "away"].indexOf(fav);
  const favOverpriced = model ? model[favIdx] < fair[fav] - 0.03 : false; // el mercado paga al favorito menos de lo que vale
  const house = favOverpriced ? `no_${fav}` : (pOver != null && ou && pOver < ou.over - 0.04 ? "under" : null);
  await sb.from("match_context").upsert({ match_id: mid, bookie: { at: new Date().toISOString(), books, odds: { home: c.home, draw: c.draw, away: c.away, over25: c.over25, under25: c.under25 },
    open: { home: c.open_home, draw: c.open_draw, away: c.open_away, over25: c.open_over25 }, fair, ou_fair_over: ou ? +ou.over.toFixed(3) : null,
    margin: +(s - 1).toFixed(3), ou_margin: ou ? +ou.margin.toFixed(3) : null, move, fav, model: model ? { home: model[0], draw: model[1], away: model[2] } : null,
    model_over25: pOver, fav_overpriced: favOverpriced, house_side: house, value: value.sort((a, b) => b.edge - a.edge) } }, { onConflict: "match_id" });
}

Deno.serve(async () => {
  if (!KEY) return Response.json({ skip: "falta el secreto ODDS_API_KEY" });
  // ahorro de créditos (plan gratuito 500/mes): cada liga solo si tiene partidos en las próximas 36 h y no se pidió en las últimas 11 h
  const { data: ms } = await sb.from("matches").select("id,league_id,utc_time,home:teams!matches_home_id_fkey(name),away:teams!matches_away_id_fkey(name)")
    .eq("status", "scheduled").gte("utc_time", new Date().toISOString()).lte("utc_time", new Date(Date.now() + 36 * 3600e3).toISOString());
  const { data: runs } = await sb.from("runs").select("detail,started_at").eq("job", "odds").gte("started_at", new Date(Date.now() - 11 * 3600e3).toISOString());
  const recent = new Set((runs || []).flatMap((r: any) => Object.keys(r.detail || {}).map(Number)));
  const out: Record<string, unknown> = {};
  for (const lid of Object.keys(SPORT).map(Number)) {
    const lm = (ms || []).filter((m: any) => m.league_id === lid).map((m: any) => ({ ...m, home: m.home?.name, away: m.away?.name }));
    if (!lm.length || recent.has(lid)) continue;
    try { out[lid] = await fetchLeague(lid, lm); if ((out[lid] as any).left < 15) break; } catch (e) { out[lid] = String(e).slice(0, 120); }
  }
  if (Object.keys(out).length) await sb.from("runs").insert({ job: "odds", ok: true, detail: out });
  return Response.json(out);
});
