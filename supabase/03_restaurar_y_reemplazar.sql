-- =============================================================================
-- 03 · Restaurar versión, importar, limpiar y cargar ejemplo (ticket 08)
--
-- Qué hace (no modifica ni borra tu portafolio ni tu historial):
--   1. list_portfolio_versions(): la lista de tus copias del historial con un
--      resumen (cuentas, tarjetas, gastos…) para elegir cuál restaurar.
--   2. replace_portfolio(estado, motivo): reemplaza TODO el portafolio, pero
--      ANTES guarda una copia del actual en el historial. La usan "Importar
--      JSON", "Limpiar todo" y "Cargar ejemplo". Todo en un solo paso: o se
--      hacen las dos cosas o ninguna.
--   3. restore_portfolio_version(id): vuelve a una copia del historial
--      (también guardando antes una copia del actual).
--   4. Ajusta el trigger del historial (01) para no duplicar la copia cuando
--      el reemplazo ya la guardó.
--
-- Cada usuario solo puede ver y restaurar SUS copias. Se puede correr más de una vez.
-- =============================================================================
begin;

-- 1. Lista de versiones (solo las propias: corre con los permisos del usuario + RLS)
create or replace function public.list_portfolio_versions()
returns table (
  id bigint,
  saved_at timestamptz,
  reason text,
  cuentas int,
  tarjetas int,
  gastos int,
  movimientos int,
  inversiones int
)
language sql
stable
security invoker
set search_path = public
as $$
  select h.id,
         h.saved_at,
         h.reason,
         case when jsonb_typeof(h.state->'instruments') = 'array' then jsonb_array_length(h.state->'instruments') else 0 end,
         case when jsonb_typeof(h.state->'creditCards') = 'array' then jsonb_array_length(h.state->'creditCards') else 0 end,
         case when jsonb_typeof(h.state->'cardExpenses') = 'array' then jsonb_array_length(h.state->'cardExpenses') else 0 end,
         case when jsonb_typeof(h.state->'transactions') = 'array' then jsonb_array_length(h.state->'transactions') else 0 end,
         (case when jsonb_typeof(h.state->'btcPurchases') = 'array' then jsonb_array_length(h.state->'btcPurchases') else 0 end)
           + (case when jsonb_typeof(h.state->'customAssetPurchases') = 'array' then jsonb_array_length(h.state->'customAssetPurchases') else 0 end)
    from public.portfolios_history h
   where h.user_id = auth.uid()
   order by h.saved_at desc
   limit 300;
$$;

-- 2. Reemplazar todo, guardando antes una copia
create or replace function public.replace_portfolio(p_state jsonb, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_reason text := left(coalesce(nullif(trim(p_reason), ''), 'reemplazar'), 40);
  v_row public.portfolios%rowtype;
  v_new timestamptz;
begin
  if v_uid is null then
    raise exception 'replace_portfolio: no autenticado' using errcode = '28000';
  end if;
  if p_state is null or jsonb_typeof(p_state) <> 'object'
     or jsonb_typeof(p_state->'instruments') is distinct from 'array'
     or jsonb_typeof(p_state->'creditCards') is distinct from 'array' then
    raise exception 'replace_portfolio: estado inválido' using errcode = '22023';
  end if;
  -- Freno anti-abuso: hasta 10 reemplazos por minuto.
  if (select count(*) from public.portfolios_history
       where user_id = v_uid and reason = v_reason
         and saved_at > clock_timestamp() - interval '1 minute') >= 10 then
    raise exception 'replace_portfolio: demasiados intentos, espera un minuto' using errcode = '54000';
  end if;

  select * into v_row from public.portfolios p where p.user_id = v_uid for update;

  -- The history trigger (01) must not add a second copy of the same version.
  perform set_config('app.history_saved', 'on', true);

  if found then
    if v_row.state is not null and v_row.state <> '{}'::jsonb then
      insert into public.portfolios_history (user_id, state, state_updated_at, reason)
      values (v_uid, v_row.state, v_row.updated_at, v_reason);
    end if;
    update public.portfolios p set state = p_state where p.user_id = v_uid
      returning p.updated_at into v_new;
  else
    insert into public.portfolios as p (user_id, state) values (v_uid, p_state)
      returning p.updated_at into v_new;
  end if;

  perform set_config('app.history_saved', 'off', true);
  return jsonb_build_object('updated_at', v_new);
end;
$$;

-- 3. Restaurar una copia del historial (solo las propias)
create or replace function public.restore_portfolio_version(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_state jsonb;
begin
  if v_uid is null then
    raise exception 'restore_portfolio_version: no autenticado' using errcode = '28000';
  end if;
  select h.state into v_state from public.portfolios_history h where h.id = p_id and h.user_id = v_uid;
  if v_state is null then
    raise exception 'restore_portfolio_version: versión no encontrada' using errcode = 'P0002';
  end if;
  return public.replace_portfolio(v_state, 'restaurar') || jsonb_build_object('state', v_state);
end;
$$;

-- 4. Trigger del historial (01), igual que antes salvo: si el reemplazo ya
--    guardó la copia en esta misma operación, no guarda otra.
create or replace function public.portfolios_save_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  old_len   int;
  new_len   int;
  last_auto timestamptz;
  why       text := null;
begin
  if old.state is not distinct from new.state then
    return new;
  end if;
  if old.state is null or old.state = '{}'::jsonb then
    return new;
  end if;
  if coalesce(current_setting('app.history_saved', true), 'off') = 'on' then
    return new;
  end if;

  old_len := length(old.state::text);
  new_len := length(coalesce(new.state, '{}'::jsonb)::text);

  if new_len < old_len * 0.7 then
    why := 'encogio';
  else
    select max(saved_at) into last_auto
      from public.portfolios_history
     where user_id = old.user_id and reason = 'auto';
    if last_auto is null or last_auto < clock_timestamp() - interval '1 hour' then
      why := 'auto';
    end if;
  end if;

  if why is not null then
    insert into public.portfolios_history (user_id, state, state_updated_at, reason)
    values (old.user_id, old.state, old.updated_at, why);
  end if;

  delete from public.portfolios_history h
   where h.user_id = old.user_id
     and h.saved_at < clock_timestamp() - interval '30 days'
     and h.id not in (
       select id from public.portfolios_history
        where user_id = old.user_id
        order by saved_at desc
        limit 10
     );

  return new;
end;
$$;

revoke all on function public.list_portfolio_versions() from public, anon;
revoke all on function public.replace_portfolio(jsonb, text) from public, anon;
revoke all on function public.restore_portfolio_version(bigint) from public, anon;
grant execute on function public.list_portfolio_versions() to authenticated;
grant execute on function public.replace_portfolio(jsonb, text) to authenticated;
grant execute on function public.restore_portfolio_version(bigint) to authenticated;

notify pgrst, 'reload schema';

commit;

-- -----------------------------------------------------------------------------
-- DESHACER (solo si hiciera falta; no toca datos):
--   drop function if exists public.restore_portfolio_version(bigint);
--   drop function if exists public.replace_portfolio(jsonb, text);
--   drop function if exists public.list_portfolio_versions();
--   (y volver a correr la sección 3 del archivo 01 para el trigger original)
-- -----------------------------------------------------------------------------
