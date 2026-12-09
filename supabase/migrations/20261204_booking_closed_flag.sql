-- Ручное закрытие записи: на сайте дата показывается как «мест нет», оплатить нельзя
alter table public.events add column if not exists booking_closed boolean not null default false;
