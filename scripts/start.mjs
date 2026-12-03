// Запуск виджета из исходников с любыми ключами, без зависимости от оболочки.
//
//   node scripts/start.mjs --demo
//   node scripts/start.mjs --demo --smoke --smoke-offline
//
// В PowerShell ключи после `npm start -- ...` могут достаться npm.ps1. Прямой запуск через Node передаёт их приложению.
// Ключ --no-build пропускает сборку (если исходники не менялись).
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const forwarded = args.filter((a) => a !== '--no-build');

if (!noBuild) {
  const build = spawnSync(process.execPath, [join(root, 'packages/app/scripts/build.mjs')], { stdio: 'inherit' });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const electronPath = require('electron');
const child = spawn(electronPath, [join(root, 'packages/app/dist/main.js'), ...forwarded], { stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
