-- Этап 1: расписание сессий, черновики оплат, генератор суббот.
-- Сессию 4 декабря и её участников не меняет (только дописывает новые поля).

-- 1.1. Новые поля сессий
alter table public.events
  add column if not exists capacity int not null default 20 check (capacity > 0),
  add column if not exists booking_opens_at timestamptz,
  add column if not exists sales_close_at timestamptz,
  add column if not exists slot_date date;  -- суббота, ради которой сессию создал генератор

update public.events
   set booking_opens_at = coalesce(booking_opens_at, created_at),
       sales_close_at   = coalesce(sales_close_at, start_at - interval '60 minutes');

alter table public.events
  alter column booking_opens_at set not null,
  alter column sales_close_at set not null;

create unique index if not exists events_start_at_key on public.events (start_at);
create unique index if not exists events_slot_date_key on public.events (slot_date);

-- 1.2. Черновики оплат: запись создаётся до перехода в LavaTop
create table if not exists public.checkouts (
  id               uuid primary key default gen_random_uuid(),
  event_id         uuid not null references public.events (id),
  email            text not null,
  lang             text not null default 'ru' check (lang in ('ru', 'en')),
  lava_contract_id text unique,
  payment_url      text,
  status           text not null default 'pending'
                   check (status in ('pending', 'paid', 'expired', 'failed')),
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null default now() + interval '30 minutes'
);
create index if not exists checkouts_event_status_idx on public.checkouts (event_id, status);
alter table public.checkouts enable row level security;  -- без политик: доступ только у сервисного ключа

-- 1.3. Настройки расписания (одна строка)
create table if not exists public.schedule_settings (
  id                  int primary key default 1 check (id = 1),
  weekday             int  not null default 6 check (weekday between 0 and 6),  -- 0 = вс, 6 = сб
  local_time          time not null default '19:00',
  utc_offset_minutes  int  not null default 120,
  duration_minutes    int  not null default 120,
  door_minutes        int  not null default 15,
  capacity            int  not null default 20,
  sales_close_minutes int  not null default 60,
  booking_open_day    int  not null default 25 check (booking_open_day between 1 and 28),
  first_date          date not null default '2026-12-12',
  title               text not null default 'Black Bar',
  description         text not null default '',
  description_en      text not null default '',
  meeting_url         text not null default '',
  lava_product        text not null default '',
  updated_at          timestamptz not null default now()
);
alter table public.schedule_settings enable row level security;

insert into public.schedule_settings (id, title, description, description_en, meeting_url, lava_product)
select 1, title, description, description_en, meeting_url, ''
  from public.events order by start_at limit 1
on conflict (id) do nothing;

-- 1.4. Генератор: недостающие субботы до конца месяца, идущего за следующим
create or replace function public.ensure_weekly_events()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  s         public.schedule_settings;
  off       interval;
  local_now timestamp;
  horizon   date;
  d         date;
  st        timestamptz;
  opens     timestamptz;
  added     int := 0;
  rc        int;
begin
  select * into s from public.schedule_settings where id = 1;
  if not found then return 0; end if;

  off       := make_interval(mins => s.utc_offset_minutes);
  local_now := (now() at time zone 'UTC') + off;
  horizon   := (date_trunc('month', local_now) + interval '3 months')::date - 1;

  d := greatest(s.first_date, local_now::date);
  d := d + ((s.weekday - extract(dow from d)::int + 7) % 7);

  while d <= horizon loop
    st    := ((d + s.local_time) at time zone 'UTC') - off;
    opens := (((date_trunc('month', d) - interval '1 month')::date + (s.booking_open_day - 1))::timestamp
              at time zone 'UTC') - off;

    if st > now() then
      insert into public.events
        (title, description, description_en, start_at, end_at, access_opens_at,
         utc_offset_minutes, meeting_url, gumroad_product, status,
         capacity, booking_opens_at, sales_close_at, slot_date)
      values
        (s.title, s.description, s.description_en, st,
         st + make_interval(mins => s.duration_minutes),
         st - make_interval(mins => s.door_minutes),
         s.utc_offset_minutes, s.meeting_url, s.lava_product, 'scheduled',
         s.capacity, opens, st - make_interval(mins => s.sales_close_minutes), d)
      on conflict do nothing;
      get diagnostics rc = row_count;
      added := added + rc;
    end if;

    d := d + 7;
  end loop;

  return added;
end;
$$;

revoke all on function public.ensure_weekly_events() from public, anon, authenticated;

-- Ежедневный запуск в 00:05 UTC
create extension if not exists pg_cron;
select cron.schedule('ensure-weekly-events', '5 0 * * *', 'select public.ensure_weekly_events()');

-- Первый запуск сразу
select public.ensure_weekly_events();
