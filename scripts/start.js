#!/usr/bin/env node
/**
 * scripts/start.js
 *
 * Vấn đề: concurrently pipe stdout → Expo mất TTY → không hiện QR code.
 * Giải pháp:
 *   - Python server chạy background (spawn, output stream ra terminal)
 *   - Expo start chạy foreground với stdio: 'inherit' → TTY đầy đủ → QR hiện bình thường
 */

const { spawn } = require('child_process');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

const root      = path.join(__dirname, '..');
const serverDir = path.join(root, 'server');
const mobileDir = path.join(root, 'mobile');
const isWin     = process.platform === 'win32';
const pythonBin = isWin
  ? path.join(serverDir, 'venv', 'Scripts', 'python.exe')
  : path.join(serverDir, 'venv', 'bin', 'python');

// ── Kiểm tra venv tồn tại ────────────────────────────────────────────────────
if (!fs.existsSync(pythonBin)) {
  console.error('\n  Chưa tạo venv. Chạy trước:\n    npm run setup:server\n');
  process.exit(1);
}

// ── Kiểm tra node_modules mobile ─────────────────────────────────────────────
if (!fs.existsSync(path.join(mobileDir, 'node_modules'))) {
  console.error('\n  Chưa cài mobile packages. Chạy trước:\n    npm run setup:mobile\n');
  process.exit(1);
}

console.log('\n╔══════════════════════════════════════════════╗');
console.log('║         PANORAMA UNIFIED — Starting          ║');
console.log('╚══════════════════════════════════════════════╝');
console.log('\n   === [SERVER] Khởi động Python FastAPI... ===');
console.log('  === [MOBILE] Khởi động Expo (QR sẽ hiện bên dưới)... ===\n');

// ── 1. Chạy Python server ở background ───────────────────────────────────────
const server = spawn(pythonBin, ['server.py'], {
  cwd:   serverDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Prefix mỗi dòng log server bằng [SERVER]
const prefixStream = (stream, label) => {
  let buf = '';
  stream.on('data', chunk => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop(); // giữ dòng chưa có '\n'
    lines.forEach(line => {
      if (line.trim()) process.stdout.write(`\x1b[36m[SERVER]\x1b[0m ${line}\n`);
    });
  });
};
prefixStream(server.stdout, 'SERVER');
prefixStream(server.stderr, 'SERVER');

server.on('error', err => {
  console.error(`\x1b[36m[SERVER]\x1b[0m - Không khởi động được: ${err.message}`);
});

// ── 2. Đợi server sẵn sàng rồi mở Expo ──────────────────────────────────────
// Đợi 2 giây để server in banner xong, sau đó Expo chiếm TTY
setTimeout(() => {
  console.log('\n' + '─'.repeat(50));
  console.log('\x1b[35m[MOBILE]\x1b[0m Expo đang khởi động...\n');

  // Expo chạy foreground với stdio: 'inherit' → QR hiện đầy đủ
  const expo = spawn('npx', ['expo', 'start'], {
    cwd:   mobileDir,
    stdio: 'inherit',   // ← quan trọng: TTY đầy đủ, QR hiện bình thường
    shell: true,
  });

  expo.on('exit', code => {
    console.log(`\n\x1b[35m[MOBILE]\x1b[0m Expo dừng (code ${code})`);
    server.kill();
    process.exit(code ?? 0);
  });

  // Ctrl+C → tắt cả 2
  process.on('SIGINT', () => {
    console.log('\n\n  Đang dừng server + mobile...');
    expo.kill('SIGINT');
    server.kill('SIGINT');
    setTimeout(() => process.exit(0), 1000);
  });

  process.on('SIGTERM', () => {
    expo.kill();
    server.kill();
    process.exit(0);
  });

}, 2000);

// Nếu server crash trước khi Expo khởi động
server.on('exit', (code, signal) => {
  if (code !== null && code !== 0) {
    console.error(`\n\x1b[36m[SERVER]\x1b[0m  Server thoát với code ${code}`);
    console.error('\x1b[36m[SERVER]\x1b[0m Kiểm tra lỗi bên trên. Thử: npm run server\n');
  }
});
