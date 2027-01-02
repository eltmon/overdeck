// Temporary (PAN-8319): which command opens a page of this computer in the browser of Windows?
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ps = (c) => spawnSync('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); ${c}`], { encoding: 'utf8' }).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync('shots', { recursive: true });
console.log(ps("cmd /c assoc .html; cmd /c ftype htmlfile; reg query 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.html' /s; (Get-CimInstance Win32_OperatingSystem).Caption; quser"));
let n = 0;
async function attempt(label, command, argsOf, { keep = false } = {}) {
  n += 1;
  const folder = join(homedir(), 'Overdeck', `A small game ${n}`);
  mkdirSync(folder, { recursive: true });
  const page = join(folder, 'index.html');
  writeFileSync(page, `<!doctype html><title>Probe ${n}</title><h1>Probe ${n}</h1>`);
  const args = argsOf(page, pathToFileURL(page).href);
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('exit', (code) => console.log(`   exit ${code}`));
  child.on('error', (e) => console.log(`   error ${e.message}`));
  child.unref();
  for (const wait of [5, 10, 15]) {
    await sleep(wait * 1000);
    const titles = ps("Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { \"$($_.Name)='$($_.MainWindowTitle)'\" }").split(/\r?\n/).join(' | ');
    const lines = ps("Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'index.html|OpenWith' -and $_.Name -ne 'powershell.exe' } | ForEach-Object { \"$($_.Name) $($_.CommandLine)\" }");
    console.log(`#${n} ${label} +${wait}s\n   windows: ${titles}\n   processes: ${lines}`);
    if (titles.includes(`Probe ${n}`)) { console.log(`#${n} OPENED`); break; }
  }
  ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$b.Size); $i.Save('${join(process.cwd(), 'shots', `${n}.png`)}')`);
  if (!keep) { ps("Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force"); await sleep(1500); }
}
await attempt('explorer <file url>', 'explorer', (_, url) => [url]);
await attempt('explorer <path>', 'explorer', (path) => [path]);
await attempt('rundll32 FileProtocolHandler <file url>', 'rundll32', (_, url) => ['url.dll,FileProtocolHandler', url]);
await attempt('start <file url>, Edge stays', 'cmd', (_, url) => ['/c', 'start', '', url], { keep: true });
await attempt('explorer <file url> beside a running Edge', 'explorer', (_, url) => [url], { keep: true });
process.exit(0);
