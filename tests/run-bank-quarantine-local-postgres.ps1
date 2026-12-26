$ErrorActionPreference = 'Stop'
# This runner creates a new synthetic cluster on C: and never contacts the VPS
# or an existing PostgreSQL service. It leaves the stopped fixture for inspection.
$bin = 'C:\Program Files\PostgreSQL\18\bin'
$base = Join-Path $env:USERPROFILE 'Documents\Codex\buhguy-inplace-tools'
$nonce = [guid]::NewGuid().ToString('N')
$cluster = Join-Path $base ("quarantine-synthetic-pg-" + $nonce)
if (-not (Test-Path -LiteralPath $base -PathType Container) -or (Test-Path -LiteralPath $cluster)) { throw 'Synthetic fixture directory is not available' }
New-Item -ItemType Directory -Path $cluster | Out-Null
$short = python -c "import ctypes,sys; b=ctypes.create_unicode_buffer(4096); n=ctypes.windll.kernel32.GetShortPathNameW(sys.argv[1],b,4096); print(b.value if n else '')" $cluster
if (-not $short) { throw 'Cannot resolve synthetic fixture directory' }
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
$started = $false
try {
  & "$bin\initdb.exe" -D $short -U postgres --auth=trust --encoding=UTF8 --locale=C --no-instructions
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic initdb failed' }
  & "$bin\pg_ctl.exe" -D $short -l "$short\server.log" -o "-h 127.0.0.1 -p $port -c shared_buffers=32MB -c max_connections=12 -c min_wal_size=32MB -c max_wal_size=128MB -c cluster_name=synthetic_$nonce" -w start
  if ($LASTEXITCODE -ne 0) {
    & "$bin\pg_ctl.exe" -D $short status *> $null
    if ($LASTEXITCODE -eq 0) { $started = $true }
    throw 'Synthetic PostgreSQL did not start'
  }
  $started = $true
  $identity = & "$bin\psql.exe" -XAtqw -h 127.0.0.1 -p $port -U postgres -d postgres -c 'SHOW cluster_name'
  if ($LASTEXITCODE -ne 0 -or $identity -ne "synthetic_$nonce") { throw 'Unexpected cluster identity' }
  $actual = & "$bin\psql.exe" -XAtqw -h 127.0.0.1 -p $port -U postgres -d postgres -c 'SHOW data_directory'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot verify cluster directory' }
  $same = python -c "import os,sys; print('YES' if os.path.samefile(sys.argv[1],sys.argv[2]) else 'NO')" $actual $short
  if ($same -ne 'YES') { throw 'Unexpected PostgreSQL data directory' }
  $testDb = "finance_receipt_collector_test_quarantine_$($nonce.Substring(0,16))"
  & "$bin\createdb.exe" -h 127.0.0.1 -p $port -U postgres $testDb
  if ($LASTEXITCODE -ne 0) { throw 'Cannot create synthetic test database' }
  $env:TEST_DATABASE_URL = "postgresql://postgres@127.0.0.1:$port/$testDb"
  node --test --test-concurrency=1 tests/bank-quarantine-postgres.integration.test.js
  if ($LASTEXITCODE -ne 0) { throw 'Synthetic integration test failed' }
  Write-Output 'SYNTHETIC_LOCAL_POSTGRES_INTEGRATION_PASS'
} finally {
  if ($started) {
    & "$bin\pg_ctl.exe" -D $short -m fast -w stop
    if ($LASTEXITCODE -ne 0) { Write-Error 'Could not stop the synthetic test cluster' }
  }
}
