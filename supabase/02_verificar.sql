-- Verificación del SQL 02 (solo lectura). Debe dar: 1 / true / false.
select 'save_portfolio existe' as que,
       count(*)::text as valor
  from pg_proc
 where proname = 'save_portfolio' and pronamespace = 'public'::regnamespace
union all
select 'la app (authenticated) puede usarla',
       has_function_privilege('authenticated', 'public.save_portfolio(jsonb, timestamptz)', 'execute')::text
union all
select 'anónimos pueden usarla (debe ser false)',
       has_function_privilege('anon', 'public.save_portfolio(jsonb, timestamptz)', 'execute')::text;
