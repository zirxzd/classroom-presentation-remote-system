// Presses keys on the classroom PC (Right / Left / B) so the slideshow changes slide.
//
// How: we start ONE hidden PowerShell process when the app opens and keep it running. It loads a
// few Windows functions (user32.dll) once, then waits for lines like "next" on its input.
// Each key press then takes only a few milliseconds, and nothing extra needs to be installed.
//
// It also remembers the last window that is NOT ours (normally the slideshow). If our own control
// window has focus when a student presses Next, it switches back to the slideshow first, so the key
// doesn't land in our window.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const PS_SCRIPT = String.raw`
param([int]$OwnPid)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CRKeys {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  public static void Key(byte vk, bool extended) {
    byte scan = (byte)MapVirtualKey(vk, 0);
    uint f = extended ? 1u : 0u;              // KEYEVENTF_EXTENDEDKEY: needed for arrow keys
    keybd_event(vk, scan, f, UIntPtr.Zero);       // key down
    keybd_event(vk, scan, f | 2u, UIntPtr.Zero);  // key up
  }
  public static string Title(IntPtr h) { var sb = new StringBuilder(300); GetWindowText(h, sb, 300); return sb.ToString(); }
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
}
"@

$target = [IntPtr]::Zero
$targetTitle = ''
function Say($msg) { [Console]::Out.WriteLine($msg); [Console]::Out.Flush() }

function Watch-Foreground {
  $fg = [CRKeys]::GetForegroundWindow()
  if ($fg -eq [IntPtr]::Zero -or $fg -eq $script:target) { return }
  if ([CRKeys]::Pid($fg) -eq $OwnPid) { return }
  $title = [CRKeys]::Title($fg)
  if ([string]::IsNullOrWhiteSpace($title) -or $title -eq 'Program Manager') { return }
  $script:target = $fg
  $script:targetTitle = $title
  Say ("target" + [char]9 + $title)
}

function Send-SlideKey($name) {
  $fg = [CRKeys]::GetForegroundWindow()
  if ([CRKeys]::Pid($fg) -eq $OwnPid) {
    if ($script:target -ne [IntPtr]::Zero -and [CRKeys]::IsWindow($script:target)) {
      # Windows only lets a background process switch windows right after a key event, so tap Alt first.
      [CRKeys]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
      [CRKeys]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
      if ([CRKeys]::IsIconic($script:target)) { [CRKeys]::ShowWindow($script:target, 9) | Out-Null }
      [CRKeys]::SetForegroundWindow($script:target) | Out-Null
      Start-Sleep -Milliseconds 40
    } else {
      Say ("warn" + [char]9 + "Click on the slideshow once so the app knows where to send keys.")
      return
    }
  }
  switch ($name) {
    'next'  { [CRKeys]::Key(0x27, $true) }   # Right arrow
    'prev'  { [CRKeys]::Key(0x25, $true) }   # Left arrow
    'black' { [CRKeys]::Key(0x42, $false) }  # B
  }
  Say ("sent" + [char]9 + $name)
}

Say 'ready'
$reader = [Console]::In
$pending = $reader.ReadLineAsync()
while ($true) {
  if ($pending.Wait(200)) {
    $line = $pending.Result
    if ($null -eq $line) { break }          # the app closed our input: exit
    $line = $line.Trim()
    if ($line -eq 'quit') { break }
    if ($line -in @('next', 'prev', 'black')) { Send-SlideKey $line }
    $pending = $reader.ReadLineAsync()
  }
  Watch-Foreground
}
`;

const ALLOWED = new Set(['next', 'prev', 'black']);

class KeySender extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.stopping = false;
    this.supported = process.platform === 'win32';
  }

  start(ownPid = process.pid) {
    if (!this.supported) {
      this.emit('status', { ok: false, message: 'Not on Windows: key presses are only logged (test mode).' });
      return;
    }
    const file = path.join(os.tmpdir(), 'classroom-remote-keys.ps1');
    fs.writeFileSync(file, PS_SCRIPT, 'utf8');
    this.proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-OwnPid', String(ownPid)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      const [kind, rest = ''] = line.split('\t');
      if (kind === 'ready') this.emit('status', { ok: true, message: 'Ready' });
      else if (kind === 'target') this.emit('target', rest);
      else if (kind === 'sent') this.emit('sent', rest);
      else if (kind === 'warn') this.emit('warn', rest);
    });
    this.proc.stderr.on('data', (d) => console.error('[keys]', d.toString()));
    this.proc.on('exit', (codeNum) => {
      this.proc = null;
      if (this.stopping) return;
      this.emit('status', { ok: false, message: `Key helper stopped (code ${codeNum}). Restarting…` });
      setTimeout(() => this.start(ownPid), 1000); // restart if it crashed
    });
  }

  send(name) {
    if (!ALLOWED.has(name)) return;
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(name + '\n');
    else {
      console.log('[keys] (test mode) would press:', name);
      this.emit('sent', name);
    }
  }

  stop() {
    this.stopping = true;
    if (this.proc) {
      try { this.proc.stdin.write('quit\n'); } catch (_) { /* already gone */ }
      this.proc.kill();
    }
  }
}

module.exports = { KeySender, PS_SCRIPT };
