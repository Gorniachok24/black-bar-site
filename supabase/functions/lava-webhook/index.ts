// Edge Function: lava-webhook  (уведомления LavaTop: оплата, возврат, чарджбэк)
// Оплата привязывается к дате через черновик в checkouts (по contractId счёта).
// Без черновика (покупка по прямой ссылке на товар) — запись на ближайшую открытую сессию + пометка в логе.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const newToken = () => { const b = crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const same = (a: string, b: string) => { if (!a || !b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const log = (id: string, result: string) => sb.from("gumroad_log").insert({ sale_id: id, result: result.slice(0, 300) });
const ok = (t = "ok") => new Response(t, { status: 200 });
const DEFAULT_PRODUCT = "0a896d32-4ac5-4143-8b34-0baaf413378a";

// Письмо организатору о спорных ситуациях (если задан секрет ADMIN_EMAIL)
async function alertAdmin(subject: string, body: string) {
  const to = env("ADMIN_EMAIL");
  if (!to || !env("MAIL_WEBHOOK_URL")) return;
  try {
    await fetch(env("MAIL_WEBHOOK_URL"), { method: "POST", body: new URLSearchParams({ action: "send_access", secret: env("MAIL_SECRET"), to, subject: "Black Bar: " + subject,
      body: body + "\n\nПодробности — в админке, раздел «Требует внимания»: " + env("SITE_URL") + "/admin/" }) });
  } catch { /* письмо организатору не критично */ }
}

function label(min: number) { const s = min < 0 ? "-" : "+", a = Math.abs(min), h = Math.floor(a / 60), m = a % 60; return "GMT" + s + h + (m ? ":" + String(m).padStart(2, "0") : ""); }
function fmt(ev: any, lang: string) {
  const d = new Date(new Date(ev.start_at).getTime() + ev.utc_offset_minutes * 60000);
  return new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d) + ` (${label(ev.utc_offset_minutes)})`;
}
async function sendMail(to: string, link: string, ev: any) {
  const mins = Math.round((new Date(ev.start_at).getTime() - new Date(ev.access_opens_at).getTime()) / 60000);
  const body =
`Вы в игре!
Ваше место на ${ev.title} забронировано.

Когда: ${fmt(ev, "ru")}
Ваша личная ссылка: ${link}

На странице будут дата, обратный отсчёт и кнопка «Подключиться». Она станет активной за ${mins} минут до начала.
Ссылка личная, пожалуйста, не пересылайте её.

— — —

You're in!
Your seat at ${ev.title} is booked.

When: ${fmt(ev, "en")}
Your personal link: ${link}

The page shows the date, a countdown and a "Join" button. It becomes active ${mins} minutes before the start.
The link is personal, please don't share it.`;
  const r = await fetch(env("MAIL_WEBHOOK_URL"), { method: "POST", body: new URLSearchParams({ action: "send_access", secret: env("MAIL_SECRET"), to, subject: `${ev.title}: ваша ссылка на игру / your game link`, body }) });
  const txt = (await r.text()).trim();
  if (txt !== "sent") throw new Error("mail failed: " + txt.slice(0, 100));
}
async function deliver(p: any, ev: any) {
  const token = newToken();
  const { error } = await sb.from("participants").update({ access_token_hash: await sha256(token) }).eq("id", p.id);
  if (error) throw error;
  await sendMail(p.email, `${env("SITE_URL")}/game/?token=${token}`, ev);
  await sb.from("participants").update({ emailed_at: new Date().toISOString() }).eq("id", p.id);
}

// Наш ли это товар: ID/название из настроек расписания, из сессий или товар по умолчанию
const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
async function isOurProduct(id?: string, title?: string) {
  const { data: s } = await sb.from("schedule_settings").select("lava_product").eq("id", 1).maybeSingle();
  const { data: evs } = await sb.from("events").select("gumroad_product").neq("gumroad_product", "");
  const opts = [env("LAVA_PRODUCT_ID") || DEFAULT_PRODUCT, s?.lava_product ?? "", ...(evs ?? []).map((e: any) => e.gumroad_product)]
    .flatMap((x) => String(x).split(";")).map(norm).filter(Boolean);
  const vals = [id, title].map(norm).filter(Boolean);
  return opts.some((o) => vals.includes(o));
}
// Ближайшая сессия, на которую ещё идут продажи (для покупок без черновика)
async function nearestOpenEvent() {
  const nowIso = new Date().toISOString();
  const { data } = await sb.from("events").select("*").neq("status", "cancelled")
    .lte("booking_opens_at", nowIso).gt("sales_close_at", nowIso).order("start_at", { ascending: true }).limit(1).maybeSingle();
  if (data) return data;
  return (await sb.from("events").select("*").neq("status", "cancelled").gt("start_at", nowIso).order("start_at", { ascending: true }).limit(1).maybeSingle()).data;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return ok();
  // Lava добавляет наш ключ в заголовок X-Api-Key
  if (!same(req.headers.get("x-api-key") ?? "", env("LAVA_WEBHOOK_KEY"))) return new Response("forbidden", { status: 403 });

  let b: any = {};
  try { b = await req.json(); } catch { return ok("bad_json"); }
  const type = String(b.eventType ?? b.event_type ?? "");

  // ---------- Оплата ----------
  if (type === "payment.success") {
    const contractId = String(b.contractId ?? "").trim();
    let email = String(b.buyer?.email ?? "").trim().toLowerCase();
    if (!contractId) { await log("?", "payment_missing_contract"); return ok(); }

    // 1) Черновик из checkout — в нём выбранная дата
    const { data: co } = await sb.from("checkouts").select("*").eq("lava_contract_id", contractId).maybeSingle();
    let ev: any = null, how = "";
    if (co) {
      ev = (await sb.from("events").select("*").eq("id", co.event_id).maybeSingle()).data;
      email = email || co.email;
      how = "checkout";
    } else {
      // 2) Покупка по прямой ссылке на товар
      if (!(await isOurProduct(b.product?.id, b.product?.title))) { await log(contractId, "other_product"); return ok(); }
      ev = await nearestOpenEvent();
      how = "unassigned_fallback";
    }
    if (!ev || !email) { await log(contractId, "payment_no_event_or_email"); return ok(); }

    // Дополнительная проверка в LavaTop (если задан API-ключ). Недоступность API не блокирует выдачу.
    if (env("LAVA_API_KEY")) {
      try {
        const r = await fetch(`https://gate.lava.top/api/v1/invoices/${encodeURIComponent(contractId)}`, { headers: { "X-Api-Key": env("LAVA_API_KEY"), Accept: "application/json" } });
        if (r.ok) {
          const st = String((await r.json())?.status ?? "").toUpperCase();
          if (["FAILED", "CANCELLED", "CANCELED", "PENDING", "EXPIRED", "REFUNDED"].includes(st)) { await log(contractId, "api_not_paid_" + st); return ok(); }
        } else await log(contractId, "api_unconfirmed_" + r.status);
      } catch { await log(contractId, "api_unreachable"); }
    }

    try {
      let { data: p } = await sb.from("participants").select("*").eq("gumroad_sale_id", contractId).maybeSingle();
      if (!p) {
        const ins = await sb.from("participants").insert({ event_id: ev.id, email, gumroad_sale_id: contractId, payment_status: "paid", access_token_hash: await sha256(newToken()) }).select().single();
        p = ins.error ? (await sb.from("participants").select("*").eq("gumroad_sale_id", contractId).maybeSingle()).data : ins.data;
        if (co) await sb.from("checkouts").update({ status: "paid" }).eq("id", co.id);

        const { count } = await sb.from("participants").select("id", { count: "exact", head: true })
          .eq("event_id", ev.id).in("payment_status", ["paid", "manual"]).is("access_revoked_at", null);
        const over = (count ?? 0) > ev.capacity;
        await log(contractId, `created ${how} ${ev.start_at}${over ? " overbooked" : ""}`);
        const when = fmt(ev, "ru");
        if (how === "unassigned_fallback") await alertAdmin("оплата без выбора даты", `${email} оплатил(а) по прямой ссылке на товар, без выбора даты.\nЗаписан(а) на ближайшую сессию: ${when}.\nЕсли человек хотел другую дату — перенесите его в админке.`);
        if (over) await alertAdmin("мест больше, чем лимит", `На сессию ${when} оплачено больше мест, чем лимит (${ev.capacity}). Последний: ${email}.`);
      } else {
        if (p.access_revoked_at && p.payment_status === "refunded") await sb.from("participants").update({ access_revoked_at: null, payment_status: "paid" }).eq("id", p.id);
        await log(contractId, "repeat");
      }
      if (p && !p.emailed_at) await deliver(p, ev);
    } catch (e) {
      await log(contractId, "error: " + String(e).slice(0, 150));
      await alertAdmin("ошибка выдачи доступа", `Оплата ${contractId} (${email}) получена, но выдать доступ не удалось: ${String(e).slice(0, 150)}. LavaTop повторит попытку; если ошибка останется — выдайте место вручную.`);
      return new Response("retry", { status: 500 }); // LavaTop повторит отправку
    }
    return ok();
  }

  // ---------- Возврат и чарджбэк ----------
  // В уведомлении нет номера счёта: отзываем ближайшую будущую оплаченную запись с этим email
  if (type === "refund.success" || type === "chargeback.initiated") {
    const d = b.data ?? {};
    const eid = String(b.event_id ?? "?");
    const email = String(d.customer_email ?? b.buyer?.email ?? "").trim().toLowerCase();
    if (!email || !(await isOurProduct(d.product?.product_id ?? b.product?.id, d.product?.product_name ?? b.product?.title))) { await log(eid, type + "_no_match"); return ok(); }
    if (type === "refund.success" && d.refund_type === "partial") { await log(eid, "partial_refund_ignored"); return ok(); }

    const { data: rows } = await sb.from("participants").select("id,created_at,events!inner(start_at)")
      .eq("email", email).eq("payment_status", "paid").is("access_revoked_at", null);
    const nowMs = Date.now();
    const list = (rows ?? []).map((r: any) => ({ id: r.id, start: Date.parse(r.events.start_at) }));
    const future = list.filter((r) => r.start > nowMs).sort((a, b) => a.start - b.start);
    const target = future[0] ?? list.sort((a, b) => b.start - a.start)[0];
    if (!target) { await log(eid, `${type}_nothing_to_revoke`); return ok(); }
    await sb.from("participants").update({ access_revoked_at: new Date().toISOString(), payment_status: "refunded" }).eq("id", target.id);
    await log(eid, `${type}_revoked ${new Date(target.start).toISOString()}${list.length > 1 ? " check_manually" : ""}`);
    if (list.length > 1) await alertAdmin("проверьте возврат", `Возврат от ${email}: у человека несколько оплаченных дат. Доступ отозван у ближайшей (${new Date(target.start).toISOString().slice(0, 16).replace("T", " ")} UTC). Проверьте, та ли это дата.`);
    return ok();
  }

  await log(String(b.event_id ?? b.contractId ?? "?"), "ignored_" + type.slice(0, 40));
  return ok();
});
