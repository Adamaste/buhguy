-- Generate named runtime grants only, never role passwords or grants to unrelated roles.
SELECT format('GRANT %s ON %s public.%I TO receipt_collector;', a.privilege_type,
  CASE WHEN c.relkind='S' THEN 'SEQUENCE' ELSE 'TABLE' END,c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
CROSS JOIN LATERAL aclexplode(c.relacl) a
WHERE n.nspname='public' AND a.grantee='receipt_collector'::regrole AND c.relkind IN ('r','v','S')
AND a.privilege_type IN ('SELECT','INSERT','UPDATE','USAGE')
UNION ALL
SELECT format('GRANT %s (%I) ON public.%I TO receipt_collector;',a.privilege_type,col.attname,c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
JOIN pg_attribute col ON col.attrelid=c.oid
CROSS JOIN LATERAL aclexplode(col.attacl) a
WHERE n.nspname='public' AND a.grantee='receipt_collector'::regrole AND c.relkind='r'
AND a.privilege_type IN ('SELECT','INSERT','UPDATE')
ORDER BY 1;
