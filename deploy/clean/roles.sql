-- Never direct stdout to a terminal. Only two application login verifiers.
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L;',rolname,rolpassword)
FROM pg_authid WHERE rolname IN ('chatgpt_reader','receipt_collector')
AND rolcanlogin AND NOT rolsuper AND rolvaliduntil IS NULL AND rolpassword LIKE 'SCRAM-SHA-256$%'
ORDER BY rolname;
