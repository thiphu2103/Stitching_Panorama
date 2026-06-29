#!/usr/bin/env node
/**
 * scripts/setup.js
 * Tự động:
 *   1. Phát hiện IP LAN của máy
 *   2. Patch SERVER_URL trong mobile/app/(tabs)/index.tsx
 *   3. Hướng dẫn bước tiếp theo
 */

const { execSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '192.168.1.100';
}

const ip   = getLocalIP();
const port = 8000;
const url  = `http://${ip}:${port}`;

console.log('\n╔══════════════════════════════════════════════╗');
console.log('║        PANORAMA UNIFIED — Setup              ║');
console.log('╚══════════════════════════════════════════════╝\n');
console.log(`  IP LAN phát hiện được: ${ip}`);
console.log(`  SERVER_URL sẽ được set: ${url}\n`);

const indexPath = path.join(__dirname, '../mobile/app/(tabs)/index.tsx');
if (fs.existsSync(indexPath)) {
  let content = fs.readFileSync(indexPath, 'utf8');
  const oldPattern = /const SERVER_URL\s*=\s*['"`][^'"`]+['"`]/;
  const newLine    = `const SERVER_URL = '${url}'`;
  if (oldPattern.test(content)) {
    content = content.replace(oldPattern, newLine);
    fs.writeFileSync(indexPath, content, 'utf8');
    console.log(`  Đã cập nhật SERVER_URL → ${url}`);
    console.log(`    File: mobile/app/(tabs)/index.tsx\n`);
  } else {
    console.log(`  Không tìm thấy SERVER_URL trong index.tsx — hãy tự sửa thủ công.\n`);
  }
} else {
  console.log(`  Không tìm thấy file: ${indexPath}\n`);
}

console.log('══════════════════════════════════════════════════');
console.log('  Bước tiếp theo:\n');
console.log('  [Lần đầu] Cài dependencies:');
console.log('    npm run setup:server   # Tạo venv + cài Python packages');
console.log('    npm run setup:mobile   # Cài Node/Expo packages\n');
console.log('  [Chạy project]:');
console.log('    npm start              # Chạy CẢ server + mobile cùng lúc\n');
console.log('  [Chạy riêng nếu cần]:');
console.log('    npm run server         # Chỉ Python server (port 8000)');
console.log('    npm run mobile         # Chỉ Expo mobile');
console.log('══════════════════════════════════════════════════\n');
console.log(`  Lưu ý: Điện thoại và máy tính phải cùng WiFi!`);
console.log(`    Server sẽ chạy tại: ${url}\n`);
