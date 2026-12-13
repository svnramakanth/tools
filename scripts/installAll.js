const { spawnSync } = require('node:child_process');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const subtools = [
  'pg-backup',
  'mysql-tool',
  'mysql-pg-migrate',
  'semantic-qa',
  'gpt',
  'transcriber',
  'self-voice-clone',
];

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

console.log('=== Installing Root Dependencies ===');
const rootInstall = spawnSync(npmCmd, ['install'], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (rootInstall.status !== 0) {
  console.error('Failed to install root dependencies');
  process.exit(rootInstall.status || 1);
}

for (const tool of subtools) {
  console.log(`\n=== Installing ${tool} Node Dependencies ===`);
  const toolDir = path.join(rootDir, tool);
  const result = spawnSync(npmCmd, ['install'], {
    cwd: toolDir,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error(`Failed to install ${tool} node dependencies`);
    process.exit(result.status || 1);
  }
}

console.log('\n=== Setting up Transcriber Python Environment ===');
const transcriberSetup = spawnSync(npmCmd, ['run', 'setup:transcriber'], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (transcriberSetup.status !== 0) {
  console.warn('Warning: transcriber python setup exited with a non-zero status.');
}

console.log('\n=== Setting up Self Voice Clone Python Environment ===');
const voiceCloneSetup = spawnSync(npmCmd, ['run', 'setup:self-voice-clone'], {
  cwd: rootDir,
  stdio: 'inherit',
});
if (voiceCloneSetup.status !== 0) {
  console.warn('Warning: self-voice-clone python setup exited with a non-zero status.');
}

console.log('\n=== All tool dependencies installed successfully! ===');
