-- =============================================================================
-- 01 · Historial de versiones del portafolio + updated_at automático
-- =============================================================================
-- Qué hace (NO modifica ni borra tu portafolio actual):
--   1. `updated_at` de public.portfolios se actualiza solo en cada escritura
--      (la sincronización en vivo entre dispositivos depende de esto).
--   2. Crea public.portfolios_history: copias de versiones anteriores.
--        - Automática: máximo 1 copia por hora, al primer cambio de esa hora.
--        - Automática SIEMPRE si un guardado "encoge" mucho el portafolio
--          (p. ej. un dispositivo con datos vacíos/viejos pisando la nube).
--        - Manual: función snapshot_portfolio() que la app llamará antes de
--          "Limpiar todo", "Cargar ejemplo", "Importar" o "Restaurar".
--        - Se conservan 30 días (y siempre las 10 copias más recientes).
--   3. Guarda YA una copia inicial de tu portafolio tal como está hoy.
--
-- Seguridad: cada usuario solo puede LEER sus propias copias. Nadie puede
-- editarlas ni borrarlas desde la app; solo los triggers/funciones de abajo
-- escriben en la tabla.
--
-- Se puede correr más de una vez sin error. Para deshacerlo, ver el final.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. updated_at automático en cada INSERT/UPDATE
-- -----------------------------------------------------------------------------
create or replace function public.portfolios_touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- clock_timestamp() (no now()) para que dos escrituras seguidas nunca
  -- compartan el mismo valor.
  new.updated_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists portfolios_touch_updated_at on public.portfolios;
create trigger portfolios_touch_updated_at
  before insert or update on public.portfolios
  for each row execute function public.portfolios_touch_updated_at();

-- -----------------------------------------------------------------------------
-- 2. Tabla de historial
-- -----------------------------------------------------------------------------
create table if not exists public.portfolios_history (
  id               bigint generated always as identity primary key,
  user_id          uuid not null references auth.users(id) on delete cascade,
  state            jsonb not null,
  state_updated_at timestamptz,                         -- updated_at de la versión copiada
  saved_at         timestamptz not null default clock_timestamp(),
  reason           text not null default 'auto'         -- auto | encogio | inicial | manual | limpiar | importar | restaurar ...
);

create index if not exists portfolios_history_user_saved_idx
  on public.portfolios_history (user_id, saved_at desc);

alter table public.portfolios_history enable row level security;

drop policy if exists "Users read own history" on public.portfolios_history;
create policy "Users read own history"
  on public.portfolios_history for select
  using (auth.uid() = user_id);

-- Solo lectura para la app; sin insert/update/delete desde el cliente.
revoke all on table public.portfolios_history from anon, authenticated;
grant select on table public.portfolios_history to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Trigger: guardar la versión ANTERIOR antes de cada cambio
-- -----------------------------------------------------------------------------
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
  -- Nada que guardar si el contenido no cambió o la versión anterior estaba vacía.
  if old.state is not distinct from new.state then
    return new;
  end if;
  if old.state is null or old.state = '{}'::jsonb then
    return new;
  end if;

  old_len := length(old.state::text);
  new_len := length(coalesce(new.state, '{}'::jsonb)::text);

  if new_len < old_len * 0.7 then
    -- El portafolio se "encogió" más de 30% de golpe: copia SIEMPRE.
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

  -- Limpieza: borrar copias de más de 30 días, conservando siempre las 10 más recientes.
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

drop trigger if exists portfolios_save_history on public.portfolios;
create trigger portfolios_save_history
  before update on public.portfolios
  for each row execute function public.portfolios_save_history();

-- -----------------------------------------------------------------------------
-- 4. Copia manual (la app la llamará antes de acciones peligrosas)
--    Devuelve el id de la copia, o null si se pidió otra igual hace < 1 minuto.
-- -----------------------------------------------------------------------------
create or replace function public.snapshot_portfolio(p_reason text default 'manual')
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  uid    uuid := auth.uid();
  r      text := left(coalesce(nullif(trim(p_reason), ''), 'manual'), 40);
  new_id bigint;
begin
  if uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  -- Freno anti-abuso: una copia por motivo por minuto.
  if exists (
    select 1 from public.portfolios_history
     where user_id = uid and reason = r
       and saved_at > clock_timestamp() - interval '1 minute'
  ) then
    return null;
  end if;

  insert into public.portfolios_history (user_id, state, state_updated_at, reason)
  select p.user_id, p.state, p.updated_at, r
    from public.portfolios p
   where p.user_id = uid
     and p.state <> '{}'::jsonb
  returning id into new_id;

  return new_id;
end;
$$;

revoke all on function public.snapshot_portfolio(text) from public, anon;
grant execute on function public.snapshot_portfolio(text) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. Copia inicial de cómo está todo HOY (una sola vez)
-- -----------------------------------------------------------------------------
insert into public.portfolios_history (user_id, state, state_updated_at, reason)
select p.user_id, p.state, p.updated_at, 'inicial'
  from public.portfolios p
 where p.state <> '{}'::jsonb
   and not exists (
     select 1 from public.portfolios_history h
      where h.user_id = p.user_id and h.reason = 'inicial'
   );

commit;

-- =============================================================================
-- DESHACER (solo si hiciera falta; borra el historial):
--
--   drop trigger if exists portfolios_save_history on public.portfolios;
--   drop trigger if exists portfolios_touch_updated_at on public.portfolios;
--   drop function if exists public.portfolios_save_history();
--   drop function if exists public.portfolios_touch_updated_at();
--   drop function if exists public.snapshot_portfolio(text);
--   drop table if exists public.portfolios_history;
-- =============================================================================
