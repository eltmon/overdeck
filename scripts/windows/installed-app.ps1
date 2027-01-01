# PAN-8131: what one Windows user does: install Overdeck without administrator rights, update it, then use it.
#
# $Subject holds the installer, a node.exe that is not on PATH, and each trial as one bundled file; $Trial is
# the name of the one to run. The workflow runs this as the user in question. It starts
# from the environment of a new sign-in, not from that of the CI job.
param([Parameter(Mandatory)] [string] $Subject, [Parameter(Mandatory)] [string] $Out, [Parameter(Mandatory)] [string] $Trial)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()

$windows = 'ALLUSERSPROFILE|CommonProgram.*|COMPUTERNAME|ComSpec|DriverData|NUMBER_OF_PROCESSORS|OS|PATHEXT|PROCESSOR_.*|Program(Data|Files.*|W6432)|PUBLIC|SystemDrive|SystemRoot|windir'
Get-ChildItem env: | Where-Object Name -notmatch "^($windows)$" | ForEach-Object { Remove-Item -LiteralPath "env:$($_.Name)" }
# From the user's own token: a process that another user started may have got that user's variables.
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:APPDATA = "$env:USERPROFILE\AppData\Roaming"
$env:LOCALAPPDATA = "$env:USERPROFILE\AppData\Local"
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
$programs = "$env:LOCALAPPDATA\Programs"

function Measure-Folder([string] $Dir) {
  Get-ChildItem -LiteralPath $Dir -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum
}

# Runs the installer, silent and for this user. Sets $app to its Overdeck.exe and $count to the files of its folder.
function Install-App([string] $Done, [string[]] $More) {
  $install = Start-Process -FilePath $setup[0].FullName -ArgumentList (@('/S', '/currentuser') + $More) -PassThru
  $null = $install.Handle
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $unpacking = $false
  $children = ''
  $counted = 0
  # Look often until the package lies in Temp, to see what the installer waits for.
  while (-not $install.WaitForExit($(if ($unpacking) { 30000 } else { 5000 }))) {
    $seconds = [int]$clock.Elapsed.TotalSeconds
    if (-not $unpacking) {
      $unpacking = Test-Path "$env:TEMP\ns*.tmp\app-64.7z"
      if ($unpacking) {
        "app-64.7z is in Temp after $seconds s"
      } else {
        try { $now = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($install.Id)").Name -join ', ' } catch { $now = "not read: $_" }
        if ($now -ne $children) { $children = $now; "waiting for $seconds s, child processes: $now" }
      }
    }
    # Counting reads the disk itself, so a shorter interval slows the install.
    if ($seconds - $counted -ge 30) {
      $counted = $seconds
      $size = foreach ($dir in $env:TEMP, $programs) {
        # The installer deletes files meanwhile, and that can end Get-ChildItem in spite of SilentlyContinue.
        try {
          $files = if (Test-Path $dir) { Measure-Folder $dir }
          "$dir $($files.Count) files, $([int]($files.Sum / 1MB)) MB"
        } catch {
          "$dir not counted: $_"
        }
      }
      "installing for $seconds s: $($size -join '; ')"
    }
    if ($clock.Elapsed.TotalMinutes -gt 15) { throw 'the installer did not end within 15 minutes' }
  }
  $seconds = [int]$clock.Elapsed.TotalSeconds
  if ($install.ExitCode -ne 0) { throw "the installer ended with $($install.ExitCode)" }
  $found = @(if (Test-Path $programs) { Get-ChildItem $programs -Recurse -Depth 2 -Filter Overdeck.exe })
  if ($found.Count -ne 1) {
    Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\* -ErrorAction SilentlyContinue | Format-List DisplayName, InstallLocation, UninstallString
    throw "expected one Overdeck.exe below $programs, found $($found.Count)"
  }
  $files = Measure-Folder $found[0].DirectoryName
  $script:app = $found[0].FullName
  $script:count = $files.Count
  "$Done in $seconds s: $($files.Count) files, $([int]($files.Sum / 1MB)) MB"
}

Install-App 'installed'
$app
$installed = $count

# PAN-8227: the same setup again is an update. The old files go, and the conversation runs in the updated app.
$oldOnly = Join-Path (Split-Path $app) 'resources\old-only.txt'
Set-Content -LiteralPath $oldOnly -Value 'a file that only the old install has'
Install-App 'updated' '--updated'
if (Test-Path -LiteralPath $oldOnly) { throw "the update left $oldOnly" }
if ($count -lt $installed) { throw "the update has $count files, the install had $installed" }

& "$Subject\node.exe" "$Subject\$Trial" $app $Out
exit $LASTEXITCODE
