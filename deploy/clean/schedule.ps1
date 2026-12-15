# Run once as the Windows user who owns the DPAPI key after remote acceptance.
[CmdletBinding(SupportsShouldProcess)]
param()
$ErrorActionPreference='Stop'
$python=(Get-Command python.exe).Source
$controller=Join-Path $PSScriptRoot 'ops.py'
& $python -B $controller BACKUP --dry-run
if ($LASTEXITCODE -ne 0) { throw 'Preflight failed' }
$name='Buhguy offsite backup'
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'Existing task retained' }
if ($PSCmdlet.ShouldProcess($name,'Register daily offsite backup')) {
  $action=New-ScheduledTaskAction -Execute $python -Argument ('-B "' + $controller + '" BACKUP')
  $trigger=New-ScheduledTaskTrigger -Daily -At '07:00'
  $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal
}
