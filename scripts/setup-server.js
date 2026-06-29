#!/usr/bin/env node
/**
 * scripts/setup-server.js
 * Tạo Python venv trong server/venv rồi cài requirements.
 * Tương thích Ubuntu/Debian mới (PEP 668).
 */

const { execSync, spawnSync } = require('child_process');
const fs   = require('fs');
const path = require('path');

const serverDir = path.join(__dirname, '../server');
const venvDir   = path.join(serverDir, 'venv');
const isWin     = process.platform === 'win32';
const pip       = isWin ? path.join(venvDir, 'Scripts', 'pip') : path.join(venvDir, 'bin', 'pip');
const python    = isWin ? path.join(venvDir, 'Scripts', 'python') : path.join(venvDir, 'bin', 'python');

function run(cmd, opts = {}) {
  console.log(`  $ ${cmd}`);
  const result = spawnSync(cmd, { shell: true, stdio: 'inherit', ...opts });
  if (result.status !== 0) {
    console.error(`\n  Lệnh thất bại: ${cmd}`);
    process.exit(1);
  }
}

console.log('\n╔══════════════════════════════════════════════╗');
console.log('║     PANORAMA UNIFIED — Setup Server          ║');
console.log('╚══════════════════════════════════════════════╝\n');

// ── 1. Kiểm tra python3 ───────────────────────────────────────────────────────
console.log('  Kiểm tra Python...');
const pyCheck = spawnSync('python3 --version', { shell: true, encoding: 'utf8' });
if (pyCheck.status !== 0) {
  console.error('  Không tìm thấy python3. Cài bằng: sudo apt install python3 python3-venv python3-full');
  process.exit(1);
}
console.log(`    ${pyCheck.stdout.trim()}\n`);

// ── 2. Tạo venv nếu chưa có ──────────────────────────────────────────────────
if (!fs.existsSync(venvDir)) {
  console.log('  Tạo virtual environment tại server/venv ...');
  run(`python3 -m venv "${venvDir}"`);
  console.log('      venv created\n');
} else {
  console.log('  Virtual environment đã tồn tại, bỏ qua tạo mới.\n');
}

// ── 3. Upgrade pip ────────────────────────────────────────────────────────────
console.log('   Upgrade pip...');
run(`"${pip}" install --upgrade pip -q`);
console.log('');

// ── 4. Cài requirements ───────────────────────────────────────────────────────
const reqFile = path.join(serverDir, 'requirements.txt');
console.log('  Cài Python packages (lần đầu có thể mất vài phút)...');
run(`"${pip}" install -r "${reqFile}"`);

// ── 5. Xong ───────────────────────────────────────────────────────────────────
console.log('\n  Server setup hoàn tất!');
console.log('');
console.log('  Chạy server:   npm run server');
console.log('  Chạy tất cả:  npm start');
console.log('');
console.log(`  Python dùng:   ${python}`);
console.log('');
