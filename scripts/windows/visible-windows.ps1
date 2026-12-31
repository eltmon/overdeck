# PAN-8131: writes every visible window to $File, one JSON line when it is first seen. `before` marks a
# window of the first look. The line {"ready":true} says that the first look is over. Runs until it is killed.
param([Parameter(Mandatory)] [string] $File)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class VisibleWindows {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  public static List<string[]> All() {
    var found = new List<string[]>();
    EnumWindows((window, data) => {
      if (!IsWindowVisible(window)) return true;
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      var name = new StringBuilder(256);
      var title = new StringBuilder(256);
      GetClassName(window, name, 256);
      GetWindowText(window, title, 256);
      found.Add(new[] { window.ToString(), pid.ToString(), name.ToString(), title.ToString() });
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
# Add-Content shares the file with nobody, so it fails while the script reads the file.
$stream = [IO.File]::Open($File, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
$lines = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
$lines.AutoFlush = $true
$seen = @{}
$before = $true
for (;;) {
  foreach ($window in [VisibleWindows]::All()) {
    $key = $window[0] + ' ' + $window[1]
    if ($seen[$key]) { continue }
    $seen[$key] = $true
    $process = Get-Process -Id $window[1] -ErrorAction SilentlyContinue
    $lines.WriteLine(([pscustomobject]@{ before = $before; path = $process.Path; name = $process.ProcessName; kind = $window[2]; title = $window[3] } |
      ConvertTo-Json -Compress))
  }
  if ($before) { $lines.WriteLine('{"ready":true}') }
  $before = $false
  Start-Sleep -Milliseconds 500
}
