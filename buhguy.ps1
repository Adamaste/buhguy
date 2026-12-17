[CmdletBinding()]
param(
  [Parameter(Mandatory=$true, Position=0)]
  [ValidateSet('backup','deploy','rebuild','verify')]
  [string]$Action,
  [switch]$DryRun,
  [switch]$Sandbox,
  [string]$Archive,
  [string]$Sha,
  [string]$FreshMachineId,
  [switch]$Portable
)
$ErrorActionPreference = 'Stop'
$arguments = @('-B', (Join-Path $PSScriptRoot 'deploy/clean/ops.py'), $Action.ToUpperInvariant())
if ($DryRun) { $arguments += '--dry-run' }
if ($Sandbox) { $arguments += '--sandbox' }
if ($Archive) { $arguments += @('--archive', $Archive) }
if ($Sha) { $arguments += @('--sha', $Sha) }
if ($FreshMachineId) { $arguments += @('--fresh-machine-id', $FreshMachineId) }
if ($Portable) { $arguments += '--portable' }
& python @arguments
exit $LASTEXITCODE
