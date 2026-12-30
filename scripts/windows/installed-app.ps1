# PAN-8131: what one Windows user does: install Overdeck without administrator rights, then use it.
#
# $Subject holds the installer, the stand-in for Claude Code, a node.exe that is not on PATH, and
# first-conversation.mjs as one bundled file. The workflow runs this as the user in question. It starts
# from the environment of a new sign-in, not from that of the CI job.
param([Parameter(Mandatory)] [string] $Subject, [Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'

$windows = 'ALLUSERSPROFILE|CommonProgram.*|COMPUTERNAME|ComSpec|DriverData|NUMBER_OF_PROCESSORS|OS|PATHEXT|PROCESSOR_.*|Program(Data|Files.*|W6432)|PUBLIC|SystemDrive|SystemRoot|windir'
Get-ChildItem env: | Where-Object Name -notmatch "^($windows)$" | ForEach-Object { Remove-Item -LiteralPath "env:$($_.Name)" }
# From the user's own token: a process that another user started may have got that user's variables.
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
$env:USERNAME = [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1]
$env:HOMEDRIVE = $env:USERPROFILE.Substring(0, 2)
$env:HOMEPATH = $env:USERPROFILE.Substring(2)
$env:TEMP = $env:TMP = "$env:LOCALAPPDATA\Temp"
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
$env:OVERDECK_TELEMETRY = '0'
New-Item -ItemType Directory -Force $env:TEMP | Out-Null

$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
"user '$env:USERNAME', folder $env:USERPROFILE, administrator rights: $admin"

$setup = @(Get-ChildItem "$Subject\Overdeck*Setup*.exe")
if ($setup.Count -ne 1) { throw "expected one installer, found $($setup.Count)" }
$install = Start-Process -FilePath $setup[0].FullName -ArgumentList '/S', '/currentuser' -PassThru
$null = $install.Handle
if (-not $install.WaitForExit(300000)) { throw 'the installer did not end within 5 minutes' }
if ($install.ExitCode -ne 0) { throw "the installer ended with $($install.ExitCode)" }
$app = @(Get-ChildItem "$env:LOCALAPPDATA\Programs" -Recurse -Depth 2 -Filter Overdeck.exe)
if ($app.Count -ne 1) { throw "expected one Overdeck.exe below $env:LOCALAPPDATA\Programs, found $($app.Count)" }
"installed: $($app[0].FullName)"

# The folder where Claude Code's own installer puts it. It is not on PATH.
New-Item -ItemType Directory -Force "$env:USERPROFILE\.local\bin" | Out-Null
Copy-Item "$Subject\claude.exe" "$env:USERPROFILE\.local\bin\claude.exe"

& "$Subject\node.exe" "$Subject\first-conversation.mjs" $app[0].FullName $Out
exit $LASTEXITCODE
