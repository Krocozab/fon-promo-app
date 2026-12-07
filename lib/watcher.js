const { spawn } = require('child_process');
const path = require('path');

function startClipboardWatcher(onText) {
  const script = path.join(__dirname, 'clipboard-watch.ps1');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  // В отдельном приложении нет консоли, которая закрыла бы PowerShell вместе с ней.
  process.on('exit', () => {
    try { child.kill(); } catch {}
  });

  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.startsWith('CLIP:')) {
        try {
          onText(Buffer.from(line.slice(5), 'base64').toString('utf8'));
        } catch {}
      }
    }
  });
  child.stderr.on('data', () => {});
  child.on('exit', () => {});
  return child;
}

module.exports = { startClipboardWatcher };
