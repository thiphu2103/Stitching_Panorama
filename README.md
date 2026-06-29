# Panorama Unified

Một project gom **Python server** (FastAPI + YOLO + stitching) và **React Native app** (Expo) vào cùng 1 repo, chạy song song bằng 1 lệnh.

```
panorama-unified/
├── server/                  ← Python FastAPI server
│   ├── server.py            ← API endpoints (FastAPI + YOLO)
│   ├── stitch_panorama.py   ← Thuật toán ghép ảnh panorama (v4 multiprocess)
│   ├── plane_check.py       ← Kiểm tra ảnh nghiêng trước khi stitch
│   ├── best.pt              ← YOLO model weights
│   ├── requirements.txt     ← Python dependencies
│   └── venv/                ← Tự tạo sau khi chạy setup:server (gitignored)
│
├── mobile/                  ← React Native / Expo app
│   ├── app/
│   │   ├── (tabs)/
│   │   │   ├── index.tsx    ← Màn hình chính: camera + stitch + kết quả
│   │   │   ├── tilt_guard.tsx
│   │   │   └── _layout.tsx
│   │   └── _layout.tsx
│   ├── components/
│   ├── hooks/
│   ├── constants/
│   ├── assets/
│   ├── package.json
│   └── app.json
│
├── scripts/
│   ├── setup.js             ← Detect IP + patch SERVER_URL tự động
│   └── setup-server.js      ← Tạo venv + cài Python packages
│
├── package.json             ← Root: chạy cả 2 cùng lúc
└── README.md
```

---

## Cài đặt lần đầu

```bash
# 1. Vào thư mục project
cd panorama-unified

# 2. Cài concurrently (tool chạy 2 process song song)
npm install

# 3. Tự động detect IP và cập nhật SERVER_URL trong app
node scripts/setup.js

# 4. Tạo Python venv + cài packages (tương thích Ubuntu/Debian mới)
npm run setup:server

# 5. Cài Node/Expo dependencies
npm run setup:mobile
```

> Nếu IP máy tính thay đổi (đổi WiFi), chạy lại `node scripts/setup.js`.

---

## Chạy project

```bash
npm start
```

Terminal hiển thị 2 luồng song song:
- `[SERVER]` màu cyan → Python FastAPI tại `http://0.0.0.0:8000`
- `[MOBILE]` màu magenta → Expo, quét QR bằng Expo Go trên điện thoại

**Chạy riêng từng phần:**
```bash
npm run server          # Chỉ Python server
npm run mobile          # Chỉ Expo
npm run mobile:android  # Expo + Android emulator
npm run mobile:ios      # Expo + iOS simulator
```

---

## Yêu cầu hệ thống

| Thành phần     | Phiên bản        | Cài                              |
|----------------|------------------|----------------------------------|
| Python         | 3.10+            | `sudo apt install python3-full python3-venv` |
| Node.js        | 18+              | https://nodejs.org               |
| Expo Go        | App mới nhất     | App Store / Google Play          |
| GPU (tùy chọn) | CUDA             | Tăng tốc YOLO inference          |

**Điện thoại và máy tính phải cùng WiFi.**

---

## API Endpoints

| Method | Endpoint              | Mô tả                          |
|--------|-----------------------|--------------------------------|
| GET    | `/health`             | Kiểm tra server + YOLO device  |
| POST   | `/stitch`             | Gửi 2–20 ảnh, nhận panorama   |
| GET    | `/result/{job_id}`    | Tải panorama gốc               |
| GET    | `/annotated/{job_id}` | Tải panorama có YOLO bbox      |

---

## Xử lý lỗi thường gặp

**`externally-managed-environment`** — Đã fix: `npm run setup:server` tự tạo venv.

**`ENOENT concurrently`** — Chạy `npm install` ở thư mục gốc trước.

**App không kết nối được server** — Chạy lại `node scripts/setup.js` để cập nhật IP.

**Server lỗi import** — Đảm bảo đã chạy `npm run setup:server` và venv tồn tại tại `server/venv/`.
