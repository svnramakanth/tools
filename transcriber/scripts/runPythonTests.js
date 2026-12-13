const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const toolDir = path.resolve(__dirname, '..');
const python = String(process.env.TRANSCRIBER_PYTHON || (process.platform === 'win32'
  ? path.join(toolDir, '.venv', 'Scripts', 'python.exe')
  : path.join(toolDir, '.venv', 'bin', 'python'))).trim();

const runner = fs.existsSync(python) ? python : (process.platform === 'win32' ? 'python' : 'python3');
const result = spawnSync(runner, ['-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'], {
  cwd: toolDir,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
