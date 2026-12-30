// Ensure dependencies exist before `npm start` boots the server.
// Makes the app deployable even on hosts that skip the build/install step
// or where the build command was accidentally set to `npm start`.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const marker = 'node_modules/express/package.json';
if (!fs.existsSync(marker)) {
  console.log('[start] node_modules missing — running npm ci --omit=dev ...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit' });
}
