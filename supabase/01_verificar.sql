-- =============================================================================
-- 01 · Verificación (solo lectura; no cambia nada)
-- Córrelo DESPUÉS de 01_historial_de_versiones.sql y pega el resultado.
-- No muestra el contenido de tu portafolio, solo tamaños y fechas.
-- =============================================================================

select 'triggers en portfolios' as que,
       string_agg(tgname, ', ' order by tgname) as valor
  from pg_trigger
 where tgrelid = 'public.portfolios'::regclass and not tgisinternal
union all
select 'filas en portfolios', count(*)::text from public.portfolios
union all
select 'ultimo updated_at', max(updated_at)::text from public.portfolios
union all
select 'copias en historial', count(*)::text from public.portfolios_history
union all
select 'copias por motivo',
       coalesce(string_agg(reason || '=' || n, ', '), '(ninguna)')
  from (select reason, count(*)::text as n from public.portfolios_history group by reason) s
union all
select 'tamano portafolio (KB)', round(max(length(state::text)) / 1024.0, 1)::text from public.portfolios
union all
select 'tamano historial (KB)', round(pg_total_relation_size('public.portfolios_history') / 1024.0, 1)::text
union all
select 'RLS historial activo', relrowsecurity::text from pg_class where oid = 'public.portfolios_history'::regclass;
