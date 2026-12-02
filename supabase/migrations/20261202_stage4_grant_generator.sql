-- Админка вызывает генератор после сохранения настроек (через сервисный ключ)
grant execute on function public.ensure_weekly_events() to service_role;
