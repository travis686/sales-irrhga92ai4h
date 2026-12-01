// MV Dashboard: server-side FCG Square pull, triggered every minute by pg_cron (pg_net).
// Same logic as fcg_square_live.py. Square token: Edge Function secret SQUARE_ACCESS_TOKEN,
// else Vault secret 'mv_dash_square_token' (read via service-role-only RPC). Never logged.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const LOC = "LXZVKY64HR4Z2";
const TZ = "America/Toronto";
const NEEDLES: [string, string][] = [["dyed","Dyed Diesel"],["premium","Prem"],["prem","Prem"],["mid","Mid"],["regular","Regular"],["reg","Regular"],["diesel","Diesel"],["dsl","Diesel"]];
function gradeFromText(t: string): string | null {
  const l = (t || "").toLowerCase();
  if (!l) return null;
  if (l.includes("diesel exhaust") || /(^|[^a-z])def([^a-z]|$)/.test(l)) return null;
  for (const [n, c] of NEEDLES) if (l.includes(n)) return c;
  return null;
}
const pumpNo = (n: string) => { const m = /pump\s*#\s*(\d+)/i.exec(n || ""); return m ? Number(m[1]) : null; };
const cents = (m: any) => ((m?.amount) || 0) / 100;
const r2 = (x: number) => Math.round(x * 100) / 100, r3 = (x: number) => Math.round(x * 1000) / 1000;
async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
function torParts(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return p as Record<string, string>;
}
function torOffset(d: Date): string { // e.g. -05:00
  const p = torParts(d);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const mins = Math.round((asUtc - d.getTime()) / 60000);
  const s = mins < 0 ? "-" : "+", a = Math.abs(mins);
  return `${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}
const torIso = (d: Date) => { const p = torParts(d); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${torOffset(d)}`; };

Deno.serve(async (req) => {
  const t0 = Date.now();
  if (req.method !== "POST") return json(405, { ok: false, error: "method" });
  const trig = (req.headers.get("x-fcg-trigger") || "").trim();
  if (trig.length < 24) return json(401, { ok: false, error: "unauthorized" });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: tok, error: te } = await sb.rpc("sales_fcg_trigger_ok", { p_sha256: await sha256hex(trig) });
  if (te || tok !== true) return json(401, { ok: false, error: "unauthorized" });

  let sq = (Deno.env.get("SQUARE_ACCESS_TOKEN") || "").trim();
  if (!sq) { const { data } = await sb.rpc("sales_fcg_square_token"); sq = (typeof data === "string" ? data : "").trim(); }
  if (!sq) return json(503, { ok: false, error: "square_token_not_configured" });

  const now = new Date();
  const p = torParts(now);
  const bd = `${p.year}-${p.month}-${p.day}`;
  const off = torOffset(now);
  const start = new Date(`${bd}T00:00:00${off}`);
  const end = new Date(start.getTime() + 24 * 3600e3);
  const orders: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body: any = { location_ids: [LOC], limit: 500, return_entries: false,
      query: { filter: { state_filter: { states: ["COMPLETED"] }, date_time_filter: { closed_at: { start_at: start.toISOString(), end_at: end.toISOString() } } },
        sort: { sort_field: "CLOSED_AT" } } };
    if (cursor) body.cursor = cursor;
    const r = await fetch("https://connect.squareup.com/v2/orders/search", { method: "POST",
      headers: { Authorization: `Bearer ${sq}`, "Content-Type": "application/json", "Square-Version": "2025-01-23" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
    if (!r.ok) return json(502, { ok: false, error: `square_http_${r.status}` });
    const j = await r.json();
    orders.push(...(j.orders || []));
    cursor = j.cursor;
    if (!cursor) break;
  }

  let net = 0, txns = 0, itx = 0, units = 0, merch = 0;
  const fA: Record<string, number> = {}, fL: Record<string, number> = {};
  const hours: Record<number, [number, number]> = {};
  const items: Record<string, [number, number]> = {};
  let last: Date | null = null;
  for (const o of orders) {
    if ((o.location_id || LOC) !== LOC) continue;
    txns++; const tot = cents(o.total_money); net += tot;
    const closed = o.closed_at || o.created_at;
    if (closed) { const d = new Date(closed); const h = +torParts(d).hour; hours[h] = hours[h] || [0, 0]; hours[h][0] += tot; hours[h][1]++; if (!last || d > last) last = d; }
    let hasMerch = false;
    for (const li of o.line_items || []) {
      const name = (li.name || "").trim(), v = (li.variation_name || "").trim(), amt = cents(li.total_money);
      const q = Number(li.quantity || 0) || 0;
      const g = pumpNo(name) !== null ? (gradeFromText(v) || gradeFromText(name)) : null;
      if (g) { fA[g] = (fA[g] || 0) + amt; fL[g] = (fL[g] || 0) + q; }
      else {
        hasMerch = true; merch += amt; units += q;
        const k = ((v && v.toLowerCase() !== "regular" ? `${name} ${v}` : name).trim() || "(item)").slice(0, 60);
        items[k] = items[k] || [0, 0]; items[k][0] += amt; items[k][1] += q;
      }
    }
    if (hasMerch) itx++;
  }
  const fuelTotal = Object.values(fA).reduce((a, b) => a + b, 0);
  const fuelL = Object.values(fL).reduce((a, b) => a + b, 0);
  const instore = net - fuelTotal;
  const nowIso = now.toISOString();
  const durationMs = Date.now() - t0;
  const siteRow = { site: "FCG", business_date: bd, as_of: torIso(now), net_sales: r2(net), transactions: txns, instore_transactions: itx,
    units: r3(units), fuel_sales: r2(fuelTotal), fuel_litres: r3(fuelL), fuel_cost: null, fuel_zero_cost_sales: r2(fuelTotal),
    instore_sales: r2(instore), instore_cost: null, instore_gp: null, instore_zero_cost_sales: r2(instore), lottery_sales: 0,
    last_txn_at: last ? torIso(last) : null, source: "Square API (Supabase cron, every minute)", duration_ms: durationMs, cpu_ms: null, updated_at: nowIso };
  const depts = Object.keys(fA).map((g) => ({ site: "FCG", dept: g, business_date: bd, amount: r2(fA[g]), qty: r3(fL[g]), cost: 0, gp: 0,
    zero_cost_sales: r2(fA[g]), is_fuel: true, category: "fuel", updated_at: nowIso }));
  depts.push({ site: "FCG", dept: "Merchandise (Square, no cost)", business_date: bd, amount: r2(instore), qty: r3(units), cost: 0, gp: 0,
    zero_cost_sales: r2(instore), is_fuel: false, category: "other", updated_at: nowIso });
  const grades = Object.keys(fA).map((g) => ({ site: "FCG", grade: g, business_date: bd, litres: r3(fL[g]), amount: r2(fA[g]), cost: null, zero_cost_sales: r2(fA[g]), updated_at: nowIso }));
  const hourRows = Object.entries(hours).map(([h, v]) => ({ site: "FCG", hour: +h, business_date: bd, amount: r2(v[0]), txns: v[1], updated_at: nowIso }));
  const top = Object.entries(items).sort((a, b) => b[1][0] - a[1][0]).slice(0, 15)
    .map(([n, v], i) => ({ site: "FCG", rank: i + 1, business_date: bd, name: n, qty: r3(v[1]), amount: r2(v[0]), gp: null, updated_at: nowIso }));

  const { error: e1 } = await sb.from("sales_live_site").upsert(siteRow, { onConflict: "site" });
  if (e1) return json(500, { ok: false, error: "site_upsert_failed" });
  for (const [tbl, rows] of [["sales_live_dept", depts], ["sales_live_fuel_grade", grades], ["sales_live_hour", hourRows], ["sales_live_top_item", top]] as [string, any[]][]) {
    const { error: de } = await sb.from(tbl).delete().eq("site", "FCG");
    if (de) return json(500, { ok: false, error: tbl + "_clear_failed" });
    if (rows.length) { const { error: ie } = await sb.from(tbl).insert(rows); if (ie) return json(500, { ok: false, error: tbl + "_insert_failed" }); }
  }
  await sb.from("sales_live_run_log").insert({ site: "FCG", business_date: bd, duration_ms: durationMs, cpu_ms: null, net_sales: siteRow.net_sales, source: "cron" });
  return json(200, { ok: true, orders: txns, net: siteRow.net_sales, duration_ms: durationMs });
});
