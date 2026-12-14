-- =============================================================================
-- 02 · Guardado condicional del portafolio (ticket 05)
--
-- Qué hace: agrega la función save_portfolio(). La app guarda a través de ella
-- diciendo "esto se basa en la versión X" (el updated_at que leyó). Si la fila
-- cambió desde entonces (otro dispositivo guardó), NO se sobrescribe: la función
-- devuelve la versión actual de la nube para que la app fusione y reintente.
--
-- No toca datos. No cambia tablas, columnas ni permisos existentes.
-- Corre con los permisos del usuario (security invoker): las reglas RLS de
-- "portfolios" se siguen aplicando, y el historial (01) sigue funcionando.
-- Se puede correr más de una vez.
-- =============================================================================
begin;

create or replace function public.save_portfolio(p_state jsonb, p_base_updated_at timestamptz)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.portfolios%rowtype;
  v_new_updated_at timestamptz;
begin
  if v_uid is null then
    raise exception 'save_portfolio: no autenticado' using errcode = '28000';
  end if;
  if p_state is null or jsonb_typeof(p_state) <> 'object' then
    raise exception 'save_portfolio: estado inválido' using errcode = '22023';
  end if;

  -- Lock this user's row so two saves can't interleave.
  select * into v_row from public.portfolios p where p.user_id = v_uid for update;

  if not found then
    if p_base_updated_at is not null then
      -- The device thinks a row exists but it doesn't: report it, don't guess.
      return jsonb_build_object('saved', false, 'updated_at', null, 'state', null);
    end if;
    insert into public.portfolios as p (user_id, state) values (v_uid, p_state)
      on conflict (user_id) do nothing
      returning p.updated_at into v_new_updated_at;
    if v_new_updated_at is not null then
      return jsonb_build_object('saved', true, 'updated_at', v_new_updated_at);
    end if;
    -- Lost a race with another device's first save: report what's there now.
    select * into v_row from public.portfolios p where p.user_id = v_uid;
    return jsonb_build_object('saved', false, 'updated_at', v_row.updated_at, 'state', v_row.state);
  end if;

  if p_base_updated_at is null or v_row.updated_at is distinct from p_base_updated_at then
    -- Someone saved since this device last read the cloud: don't overwrite.
    return jsonb_build_object('saved', false, 'updated_at', v_row.updated_at, 'state', v_row.state);
  end if;

  update public.portfolios p set state = p_state
    where p.user_id = v_uid
    returning p.updated_at into v_new_updated_at;
  return jsonb_build_object('saved', true, 'updated_at', v_new_updated_at);
end;
$$;

revoke all on function public.save_portfolio(jsonb, timestamptz) from public, anon;
grant execute on function public.save_portfolio(jsonb, timestamptz) to authenticated;

-- Make the new function visible to the API right away.
notify pgrst, 'reload schema';

commit;

-- -----------------------------------------------------------------------------
-- DESHACER (solo si hiciera falta; la app vuelve al guardado anterior sola):
--   drop function if exists public.save_portfolio(jsonb, timestamptz);
-- -----------------------------------------------------------------------------
