# Only an already verified local VM backup. No remote action or production config.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$trial = Join-Path (Split-Path $root -Parent) 'buhguy-vm-test-dd14c58da38d4c4c80d034fbe1e309fb'
$config = Get-Content -Raw (Join-Path $root 'deploy/clean/config.json') | ConvertFrom-Json
$config.host = 'localhost'
$config.domain = 'localhost'
$config.vault = Join-Path $trial 'offsite'
$archive = (Get-ChildItem -LiteralPath $config.vault -Filter 'clean-*.bg' -File | Sort-Object Name -Descending | Select-Object -First 1).Name
if (!$archive) { throw 'Run the synthetic SSH test first' }
$settings = Join-Path $trial ('windows-test-' + [guid]::NewGuid().ToString('N') + '.json')
[IO.File]::WriteAllText($settings, ($config | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
$old = $env:BUHGUY_CONFIG
$key = $env:BUHGUY_KEY_FILE
try {
    $env:BUHGUY_CONFIG = $settings
    $env:BUHGUY_KEY_FILE = $null
    $sha = git -C $root rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Missing checkout' }
    $cli = Join-Path $root 'buhguy.ps1'
    foreach ($action in 'backup','deploy','rebuild','verify') {
        & $cli $action -DryRun -Archive $archive -Sha $sha
        if ($LASTEXITCODE -ne 0) { throw "Dry-run failed for $action" }
    }
    $failure = & $cli verify -DryRun -Archive '../invalid.bg'
    if ($LASTEXITCODE -eq 0 -or $failure -notcontains 'FAIL specify verified --archive basename') {
        throw 'Invalid archive path was not rejected by the expected guard'
    }
    & $cli verify -Sandbox -Archive $archive -Sha $sha
    if ($LASTEXITCODE -ne 0) { throw 'Sandbox verification failed' }
    Write-Output 'WINDOWS_PASS dry runs, invalid path rejection and offline verification'
} finally {
    $env:BUHGUY_CONFIG = $old
    $env:BUHGUY_KEY_FILE = $key
}
