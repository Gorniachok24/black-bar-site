// Edge Function: sessions  (публичное расписание для лендинга, без персональных данных)
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const json = (o: unknown, status = 200, cache = "public, max-age=60") =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": cache } });

// Тестовое «сейчас» работает только с секретом SESSIONS_TEST_KEY (если он не задан, параметр игнорируется)
function pickNow(url: URL): { now: number; testing: boolean } {
  const key = env("SESSIONS_TEST_KEY"), at = url.searchParams.get("now");
  if (key && at && url.searchParams.get("key") === key) { const t = Date.parse(at); if (!isNaN(t)) return { now: t, testing: true }; }
  return { now: Date.now(), testing: false };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "GET") return json({ ok: false, error: "method" }, 405, "no-store");
  const url = new URL(req.url);
  const { now, testing } = pickNow(url);

  const { data: events, error } = await sb.from("events")
    .select("id,start_at,end_at,utc_offset_minutes,status,capacity,booking_opens_at,sales_close_at,booking_closed")
    .neq("status", "cancelled").gt("sales_close_at", new Date(now).toISOString())
    .order("start_at", { ascending: true });
  if (error) return json({ ok: false, error: "db" }, 500, "no-store");
  const ids = (events ?? []).map((e) => e.id);
  if (!ids.length) return json({ ok: true, now: new Date(now).toISOString(), sessions: [] });

  // Занятые места: оплаченные и ручные участники + неистёкшие черновики оплат
  const [{ data: parts }, { data: holds }] = await Promise.all([
    sb.from("participants").select("event_id").in("event_id", ids).in("payment_status", ["paid", "manual"]).is("access_revoked_at", null),
    sb.from("checkouts").select("event_id").in("event_id", ids).eq("status", "pending").gt("expires_at", new Date(now).toISOString()),
  ]);
  const taken = new Map<string, number>();
  for (const r of [...(parts ?? []), ...(holds ?? [])]) taken.set(r.event_id, (taken.get(r.event_id) ?? 0) + 1);

  // Показываем все открытые даты и один ближайший закрытый «месяц» (одно и то же время открытия записи)
  const lockedOpens = (events ?? []).map((e) => Date.parse(e.booking_opens_at)).filter((t) => t > now);
  const nextLock = lockedOpens.length ? Math.min(...lockedOpens) : null;

  const sessions = (events ?? []).flatMap((e) => {
    const opens = Date.parse(e.booking_opens_at);
    if (opens > now && opens !== nextLock) return [];
    // booking_closed — организатор вручную закрыл запись: показываем как «мест нет»
    const seats = e.booking_closed ? 0 : Math.max(0, e.capacity - (taken.get(e.id) ?? 0));
    const state = opens > now ? "locked" : seats <= 0 ? "soldout" : "open";
    return [{ id: e.id, start_at: e.start_at, end_at: e.end_at, utc_offset_minutes: e.utc_offset_minutes, state, seats_left: seats, booking_opens_at: e.booking_opens_at }];
  });

  return json({ ok: true, now: new Date(now).toISOString(), sessions }, 200, testing ? "no-store" : "public, max-age=60");
});
