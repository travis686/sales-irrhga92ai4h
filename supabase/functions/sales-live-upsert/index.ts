// MV Dashboard live sales writer. Tills (MV, Ban) and the box (FCG Square) POST
// today's aggregates here with x-sales-live-token. Token is checked by hash; writes use service role.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SITES = new Set(["MV", "Ban", "FCG"]);
const FUEL = new Set(["regular gas","mid-grade gas","premium gas","diesel","dyed diesel","regular","mid","prem","premium","fuel"]);
const LOTTO = new Set(["online lottery","instant","lotto","scratch tickets","lottery"]);
const TOBACCO = new Set(["gre","gre packs","native smokes","vapes","zyns","nicotine pouches","chewing tobacco","cigars","smokeless/vape","local brands","tobacco"]);

function category(d: string): string {
  const l = d.toLowerCase();
  if (FUEL.has(l)) return "fuel";
  if (LOTTO.has(l) || l.includes("lotter")) return "lottery";
  if (l.includes("cannabis")) return "cannabis";
  if (TOBACCO.has(l) || l.startsWith("tobacco") || l.includes("cigar") || l.includes("vape")) return "tobacco";
  return "other";
}
async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
};
const str = (v: unknown, max = 80): string => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "method" });
  const token = (req.headers.get("x-sales-live-token") || "").trim();
  if (token.length < 24) return json(401, { ok: false, error: "unauthorized" });
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) return json(500, { ok: false, error: "server_misconfigured" });
  const sb = createClient(url, key);
  const { data: ok, error: tErr } = await sb.rpc("sales_live_token_ok", { p_sha256: await sha256hex(token) });
  if (tErr || ok !== true) return json(401, { ok: false, error: "unauthorized" });

  let b: any;
  try { b = await req.json(); } catch { return json(400, { ok: false, error: "invalid_json" }); }
  const site = b?.site;
  if (!SITES.has(site)) return json(400, { ok: false, error: "bad_site" });
  const bd = str(b?.business_date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bd)) return json(400, { ok: false, error: "bad_business_date" });
  const asOf = str(b?.as_of, 40);
  if (!asOf || isNaN(Date.parse(asOf))) return json(400, { ok: false, error: "bad_as_of" });
  const t = b?.totals || {};
  const depts = Array.isArray(b?.depts) ? b.depts.slice(0, 200) : [];
  const grades = Array.isArray(b?.grades) ? b.grades.slice(0, 12) : [];
  const hours = Array.isArray(b?.hours) ? b.hours.slice(0, 24) : [];
  const top = Array.isArray(b?.top) ? b.top.slice(0, 20) : [];
  const now = new Date().toISOString();

  const deptRows = new Map<string, any>();
  for (const d of depts) {
    const name = str(d?.dept) || "(none)";
    const prev = deptRows.get(name);
    const isFuel = d?.is_fuel === true || category(name) === "fuel";
    const row = prev || { site, dept: name, business_date: bd, amount: 0, qty: 0, cost: 0, gp: 0, zero_cost_sales: 0,
      is_fuel: isFuel, category: isFuel ? "fuel" : category(name), updated_at: now };
    row.amount += num(d?.amount) ?? 0; row.qty += num(d?.qty) ?? 0; row.cost += num(d?.cost) ?? 0;
    row.gp += num(d?.gp) ?? 0; row.zero_cost_sales += num(d?.zero_cost_sales) ?? 0;
    deptRows.set(name, row);
  }
  const lottery = [...deptRows.values()].filter((r) => r.category === "lottery").reduce((a, r) => a + r.amount, 0);

  const siteRow = {
    site, business_date: bd, as_of: asOf,
    net_sales: num(t.net_sales), transactions: num(t.transactions), instore_transactions: num(t.instore_transactions),
    units: num(t.units), fuel_sales: num(t.fuel_sales), fuel_litres: num(t.fuel_litres), fuel_cost: num(t.fuel_cost),
    fuel_zero_cost_sales: num(t.fuel_zero_cost_sales), instore_sales: num(t.instore_sales), instore_cost: num(t.instore_cost),
    instore_gp: num(t.instore_gp), instore_zero_cost_sales: num(t.instore_zero_cost_sales),
    lottery_sales: Math.round(lottery * 100) / 100, last_txn_at: str(b?.last_txn_at, 40) || null,
    source: str(b?.source, 60) || null, duration_ms: num(b?.duration_ms), cpu_ms: num(b?.cpu_ms), updated_at: now,
  };
  const gradeRows = grades.map((g: any) => ({ site, grade: str(g?.grade, 30) || "?", business_date: bd,
    litres: num(g?.litres), amount: num(g?.amount), cost: num(g?.cost), zero_cost_sales: num(g?.zero_cost_sales), updated_at: now }));
  const hourRows = hours.filter((h: any) => Number.isInteger(Number(h?.hour)) && Number(h.hour) >= 0 && Number(h.hour) <= 23)
    .map((h: any) => ({ site, hour: Number(h.hour), business_date: bd, amount: num(h?.amount), txns: num(h?.txns), updated_at: now }));
  const topRows = top.map((x: any, i: number) => ({ site, rank: i + 1, business_date: bd, name: str(x?.name, 60),
    qty: num(x?.qty), amount: num(x?.amount), gp: num(x?.gp), updated_at: now }));

  const { error: e1 } = await sb.from("sales_live_site").upsert(siteRow, { onConflict: "site" });
  if (e1) return json(500, { ok: false, error: "site_upsert_failed" });
  for (const [tbl, rows] of [["sales_live_dept", [...deptRows.values()]], ["sales_live_fuel_grade", gradeRows],
    ["sales_live_hour", hourRows], ["sales_live_top_item", topRows]] as [string, any[]][]) {
    const { error: de } = await sb.from(tbl).delete().eq("site", site);
    if (de) return json(500, { ok: false, error: tbl + "_clear_failed" });
    if (rows.length) {
      const { error: ie } = await sb.from(tbl).insert(rows);
      if (ie) return json(500, { ok: false, error: tbl + "_insert_failed" });
    }
  }
  await sb.from("sales_live_run_log").insert({ site, business_date: bd, duration_ms: siteRow.duration_ms,
    cpu_ms: siteRow.cpu_ms, net_sales: siteRow.net_sales, source: siteRow.source });
  if (Math.random() < 0.02) {
    await sb.from("sales_live_run_log").delete().lt("at", new Date(Date.now() - 14 * 864e5).toISOString());
  }
  return json(200, { ok: true, site, depts: deptRows.size, grades: gradeRows.length, hours: hourRows.length, top: topRows.length });
});
