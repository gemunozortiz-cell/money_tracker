-- =============================================================================
-- 04 · Límite diario del asesor (Gemini) por cuenta (ticket 09)
--
-- Qué hace (no toca tu portafolio ni tu historial):
--   - Tabla public.ai_usage: cuántas llamadas a Gemini hizo cada cuenta cada día
--     (día de la Ciudad de México). Nadie la puede leer ni escribir desde la app.
--   - consume_ai_quota(usuario, límite): la usa SOLO el servidor (service role)
--     para contar una llamada; si ya se llegó al límite, no cuenta y dice que no.
--   - Se borran solos los conteos de más de 7 días.
--
-- Sin este archivo la app funciona igual, pero el conteo vive en la memoria del
-- servidor y se reinicia cuando Render lo duerme o lo despliega.
-- Se puede correr más de una vez.
-- =============================================================================
begin;

create table if not exists public.ai_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day     date not null,
  count   int  not null default 0,
  primary key (user_id, day)
);

alter table public.ai_usage enable row level security;
-- Sin políticas: ni anon ni authenticated pueden verla. Solo el servidor.
revoke all on table public.ai_usage from anon, authenticated;

create or replace function public.consume_ai_quota(p_user uuid, p_limit int)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day   date := (now() at time zone 'America/Mexico_City')::date;
  v_count int;
begin
  if p_user is null or p_limit is null or p_limit < 1 then
    raise exception 'consume_ai_quota: parámetros inválidos' using errcode = '22023';
  end if;

  insert into public.ai_usage as u (user_id, day, count)
  values (p_user, v_day, 1)
  on conflict (user_id, day) do update
     set count = u.count + 1
   where u.count < p_limit
  returning u.count into v_count;

  -- Limpieza ocasional (≈1 de cada 50 llamadas).
  if random() < 0.02 then
    delete from public.ai_usage where day < v_day - 7;
  end if;

  if v_count is null then
    return jsonb_build_object('allowed', false, 'used', p_limit, 'limit', p_limit);
  end if;
  return jsonb_build_object('allowed', true, 'used', v_count, 'limit', p_limit);
end;
$$;

revoke all on function public.consume_ai_quota(uuid, int) from public, anon, authenticated;
grant execute on function public.consume_ai_quota(uuid, int) to service_role;

notify pgrst, 'reload schema';

commit;

-- Verificación (solo lee):
--   select
--     has_function_privilege('service_role', 'public.consume_ai_quota(uuid, int)', 'execute') as "el servidor puede contar (true)",
--     has_function_privilege('authenticated', 'public.consume_ai_quota(uuid, int)', 'execute') as "la app puede contar (debe ser false)",
--     has_table_privilege('authenticated', 'public.ai_usage', 'select') as "la app puede ver los conteos (debe ser false)";
--
-- DESHACER:
--   drop function if exists public.consume_ai_quota(uuid, int);
--   drop table if exists public.ai_usage;
-- =============================================================================
