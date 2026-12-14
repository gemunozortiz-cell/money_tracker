-- Verificación del archivo 03 (solo lee, no cambia nada).
select
  (select count(*) from pg_proc where proname in ('list_portfolio_versions','replace_portfolio','restore_portfolio_version')
     and pronamespace = 'public'::regnamespace)                                          as "funciones instaladas (deben ser 3)",
  has_function_privilege('authenticated', 'public.restore_portfolio_version(bigint)', 'execute') as "la app puede restaurar (true)",
  has_function_privilege('anon', 'public.replace_portfolio(jsonb, text)', 'execute')             as "anónimos pueden reemplazar (debe ser false)",
  (select count(*) from public.portfolios_history)                                       as "copias en el historial";
