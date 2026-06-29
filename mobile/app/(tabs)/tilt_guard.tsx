/**
 * PATCH cho App.tsx — Thêm 2 lớp phát hiện nghiêng:
 *
 * LỚP 1 (real-time, trước khi chụp):
 *   Dùng expo-sensors Accelerometer để đo góc pitch/roll hiện tại.
 *   Nếu điện thoại nghiêng > ngưỡng → hiển thị cảnh báo ngay trên viewfinder.
 *
 * LỚP 2 (sau khi server phân tích):
 *   Xử lý HTTP 422 từ server, hiển thị ảnh nào cần chụp lại.
 *
 * Cài đặt thêm:
 *   npx expo install expo-sensors
 */
import React from 'react';
import { Accelerometer } from 'expo-sensors';
import type { Subscription } from 'expo-sensors/build/Subscription';
import {
  View,
  Text,
  StyleSheet,
  Alert,
} from 'react-native';
// ── Ngưỡng cảnh báo nghiêng (độ) ─────────────────────────────────────────────
const TILT_WARN_DEG  = 10;   // cảnh báo nhẹ (màu vàng) — cầm thoải mái vẫn ổn
const TILT_BLOCK_DEG = 18;   // cảnh báo mạnh (màu đỏ)  — KHÓA nút chụp
const SMOOTH_SAMPLES = 8;    // trung bình N mẫu để tránh nhiễu tay run

// ─────────────────────────────────────────────────────────────────────────────
// 1. HOOK: useTiltGuard — đo góc nghiêng liên tục
// ─────────────────────────────────────────────────────────────────────────────
import { useEffect, useRef, useState as useStateHook } from 'react';

type TiltState = 'Acceptable' | 'Warning' | 'Unacceptable';

export interface TiltInfo {
  state: TiltState;
  pitch: number;        // độ (+ = ngẩng lên, - = cúi xuống)
  roll:  number;        // độ (+ = nghiêng phải, - = nghiêng trái)
  orientation: 'portrait' | 'landscape';  // hướng cầm máy hiện tại
  landscapeSign: 1 | -1;  // khi landscape: 1 = nghiêng 1 chiều, -1 = nghiêng chiều ngược lại
                          // → dùng để xoay overlay (ghost, guide bar...) đúng hướng 90°/-90°
  label: string;        // thông báo tiếng Việt
}

export function useTiltGuard(): TiltInfo {
  const [info, setInfo] = useStateHook<TiltInfo>({
    state: 'Acceptable', pitch: 0, roll: 0, orientation: 'portrait', landscapeSign: 1, label: '',
  });
  const sub   = useRef<Subscription | null>(null);
  // Circular buffer để smooth tín hiệu accelerometer
  const buf   = useRef<Array<{ pitch: number; roll: number; orientation: 'portrait' | 'landscape'; axisSign: 1 | -1 }>>([]);

  useEffect(() => {
    Accelerometer.setUpdateInterval(100);
    sub.current = Accelerometer.addListener(({ x, y, z }) => {
      /*
       * Quy ước trục Expo Accelerometer (lúc đứng yên, vector trọng lực ≈ 1g):
       *   - Cầm DỌC (portrait):  trục "lên/xuống" của máy là y (|y| > |x|)
       *   - Cầm NGANG (landscape): trục "lên/xuống" của máy là x (|x| > |y|)
       *
       * → Gọi trục có |giá trị| lớn hơn là "r" (trục chính, dọc theo chiều cầm máy),
       *   trục còn lại là "o" (trục phụ, nằm ngang theo chiều cầm máy).
       *   s = dấu của r tại thời điểm đo (để công thức luôn cho ~0° khi cầm đúng,
       *   bất kể máy đang dọc thường, dọc lật, ngang trái hay ngang phải).
       *
       * pitch = atan2(-z, s*r)  → ~ 0 khi không ngẩng/cúi
       * roll  = atan2( o, s*r)  → ~ 0 khi không nghiêng trái/phải
       */
      const absX = Math.abs(x);
      const absY = Math.abs(y);
      const orientation: 'portrait' | 'landscape' = absX > absY ? 'landscape' : 'portrait';

      const r = orientation === 'portrait' ? y : x;
      const o = orientation === 'portrait' ? x : y;
      const s = r >= 0 ? 1 : -1;

      const rawPitch = Math.atan2(-z, s * r) * (180 / Math.PI);
      const rawRoll  = Math.atan2( o, s * r) * (180 / Math.PI);

      // Thêm vào buffer, giữ tối đa SMOOTH_SAMPLES mẫu
      buf.current.push({ pitch: rawPitch, roll: rawRoll, orientation, axisSign: s as 1 | -1 });
      if (buf.current.length > SMOOTH_SAMPLES) buf.current.shift();

      // Trung bình pitch/roll để loại nhiễu tay run
      const n     = buf.current.length;
      const pitch = Math.round(buf.current.reduce((acc, v) => acc + v.pitch, 0) / n);
      const roll  = Math.round(buf.current.reduce((acc, v) => acc + v.roll,  0) / n);

      // Orientation lấy theo số đông trong buffer (tránh nhảy qua lại quanh 45°)
      const landscapeVotes = buf.current.filter(v => v.orientation === 'landscape').length;
      const smoothedOrientation: 'portrait' | 'landscape' =
        landscapeVotes > n / 2 ? 'landscape' : 'portrait';

      // Chiều ngang cụ thể (landscape-left hay landscape-right) — lấy theo số đông axisSign
      const positiveSignVotes = buf.current.filter(v => v.axisSign === 1).length;
      const smoothedLandscapeSign: 1 | -1 = positiveSignVotes >= n / 2 ? 1 : -1;

      const maxAngle = Math.max(Math.abs(pitch), Math.abs(roll));
      let state: TiltState = 'Acceptable';
      let label = '';

      if (maxAngle >= TILT_BLOCK_DEG) {
        // Cảnh báo mạnh — khóa nút chụp
        state = 'Unacceptable';
        if (Math.abs(pitch) >= Math.abs(roll)) {
          label = pitch > 0
            ? `Camera đang cúi — Giữ thẳng để chụp tiếp`
            : `Camera đang ngẩng — Giữ thẳng để chụp tiếp`;
        } else {
          label = `Camera đang nghiêng — Giữ thẳng để chụp tiếp`;
        }
      } else if (maxAngle >= TILT_WARN_DEG) {
        state = 'Unacceptable';
        label = `Camera đang hơi nghiêng — Giữ thẳng để chụp tiếp`;
      }

      setInfo({ state, pitch, roll, orientation: smoothedOrientation, landscapeSign: smoothedLandscapeSign, label });
    });
    return () => { sub.current?.remove(); buf.current = []; };
  }, []);

  return info;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. COMPONENT: TiltWarningBanner — overlay trong CameraView
// ─────────────────────────────────────────────────────────────────────────────
interface TiltBannerProps {
  tilt: TiltInfo;
  landscape?: boolean;
}

export function TiltWarningBanner({ tilt, landscape = false }: TiltBannerProps) {
  if (tilt.state === 'Acceptable') return null;

  const bgColor = tilt.state === 'Unacceptable'
    ? 'rgba(239,68,68,0.92)'    // đỏ
    : 'rgba(234,179,8,0.92)';   // vàng

  if (landscape) {
    // Landscape: bám cạnh PHẢI, pill xoay -90° (đọc từ dưới lên khi cầm ngang)
    return (
      <View style={tiltStyles.bannerLandscapeOuter} pointerEvents="none">
        <View style={[tiltStyles.bannerLandscapeInner, { backgroundColor: bgColor }]}>
          <Text style={tiltStyles.icon}>
            {tilt.state === 'Unacceptable' ? '🚫' : '⚠️'}
          </Text>
          <Text style={tiltStyles.label}>{tilt.label}</Text>
        </View>
      </View>
    );
  }

  // Portrait: nằm ngang, canh giữa phía trên
  return (
    <View style={[tiltStyles.banner, { backgroundColor: bgColor }]} pointerEvents="none">
      <Text style={tiltStyles.icon}>
        {tilt.state === 'Unacceptable' ? '🚫' : '⚠️'}
      </Text>
      <Text style={tiltStyles.label}>{tilt.label}</Text>
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. COMPONENT: HorizonIndicator — đường chân trời trực quan
//    Đặt trong CameraView, xoay theo roll để user thấy độ nghiêng
// ─────────────────────────────────────────────────────────────────────────────
export function HorizonIndicator({ tilt, landscape = false }: { tilt: TiltInfo; landscape?: boolean }) {
  const color = tilt.state === 'Unacceptable'
    ? '#EF4444'
    : tilt.state === 'Warning'
    ? '#EAB308'
    : '#4ADE80';

  // Khi landscape, thanh cân bằng xoay thêm 90° (đứng dọc) rồi mới cộng góc roll
  // → trông như đường chân trời theo chiều cầm ngang
  const baseRotate = landscape ? 90 : 0;

  return (
    <View
      style={[
        tiltStyles.horizonWrap,
        { transform: [{ rotate: `${baseRotate - tilt.roll}deg` }] },
      ]}
      pointerEvents="none"
    >
      <View style={[tiltStyles.horizonLine, { backgroundColor: color }]} />
      <View style={[tiltStyles.centerDot,  { backgroundColor: color }]} />
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Xử lý lỗi 422 từ server trong stitchPanorama()
//    Thay thế đoạn catch trong hàm stitchPanorama của App.tsx
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Gọi hàm này trong stitchPanorama() của App.tsx khi res.ok === false.
 *
 * ⚠️  ĐỪNG dùng err.detail trực tiếp trong Alert —
 *     khi server trả 422 thì detail là object → Alert sẽ hiện "[object Object]".
 *     Luôn dùng handleStitchError() này để xử lý đúng.
 *
 * Ví dụ dùng:
 *
 *   const res = await fetch(`${SERVER_URL}/stitch`, { method: 'POST', body: form });
 *   if (!res.ok) {
 *     const err = await res.json().catch(() => ({}));
 *     handleStitchError(res.status, err, setRetakeIndices);
 *     return;
 *   }
 */
export function handleStitchError(
  status: number,
  errorBody: any,
  setRetakeIndices: (indices: number[]) => void,
) {
  /*
   * FastAPI luôn bọc lỗi trong { "detail": <value> }.
   * Khi server trả về HTTPException(422, detail={...}),
   * errorBody = { "detail": { bad_photo_numbers, errors, summary } }
   *
   * Khi server trả về HTTPException(4xx, detail="string"),
   * errorBody = { "detail": "string" }
   */
  const raw = errorBody?.detail;

  if (status === 422 && raw && typeof raw === 'object') {
    // ── Lỗi ảnh nghiêng / lệch plane từ plane_check ──────────────────────
    const badNums: number[] = raw.bad_photo_numbers ?? [];
    setRetakeIndices(badNums.map((n: number) => n - 1));   // về 0-based

    const errors: string[] = raw.errors ?? [];
    const msg = errors.length > 0
      ? errors.join('\n\n')
      : (raw.summary as string) ?? 'Một số ảnh bị nghiêng, vui lòng chụp lại.';

    const title = badNums.length === 0
      ? 'Ảnh bị nghiêng'
      : `Cần chụp lại ${badNums.length > 1 ? `${badNums.length} ảnh` : `ảnh ${badNums[0]}`}`;

    Alert.alert(
      title,
      msg + '\n\nXóa ảnh lỗi trong dải thumbnail rồi chụp lại.',
      [{ text: 'Đã hiểu', style: 'default' }],
    );
  } else {
    // ── Lỗi khác (400, 500, network...) ──────────────────────────────────
    const detailStr = typeof raw === 'string'
      ? raw
      : `Server lỗi ${status}`;

    Alert.alert(
      'Lỗi',
      `${detailStr}\n\nKiểm tra:\n• Điện thoại và máy tính cùng WiFi\n• Server đang chạy\n• IP trong app đúng chưa`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Tích hợp vào App component — hướng dẫn từng bước
// ─────────────────────────────────────────────────────────────────────────────
/*
BƯỚC 1 — Thêm state và hook trong App():

  const tilt = useTiltGuard();
  const [retakeIndices, setRetakeIndices] = useState<number[]>([]);

BƯỚC 2 — Chặn nút chụp khi block:

  // Thay điều kiện disabled của shutter button:
  disabled={isFull || processing || tilt.state === 'Unacceptable'}
  // (đã áp dụng sẵn trong index.tsx)

BƯỚC 3 — Thêm overlay vào CameraView:

  <CameraView ref={cameraRef} style={styles.camera}>
    {ghostUri && <GhostOverlay uri={ghostUri} />}
    <HorizonIndicator tilt={tilt} />      // ← thêm dòng này
    <TiltWarningBanner tilt={tilt} />     // ← thêm dòng này
    ...
  </CameraView>

BƯỚC 4 — Đánh dấu ảnh lỗi trong ThumbnailStrip:
  Sửa ThumbnailStrip để nhận thêm prop highlightIndices={retakeIndices}
  và thêm border đỏ cho thumb bị đánh dấu:

    const needsRetake = highlightIndices.includes(i);
    <View style={[styles.thumbWrap, needsRetake && styles.thumbRetake]}>

  Thêm style:
    thumbRetake: { borderWidth: 2.5, borderColor: '#EF4444', borderRadius: 8 }

BƯỚC 5 — Sửa hàm stitchPanorama để dùng handleStitchError:

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    setProcessing(false);
    handleStitchError(res.status, err, setRetakeIndices);
    return;
  }

BƯỚC 6 — Reset retakeIndices khi xóa ảnh:

  const removePhoto = useCallback((idx: number) => {
    setPhotos(prev => prev.filter((_, i) => i !== idx));
    setRetakeIndices(prev => prev.filter(i => i !== idx).map(i => i > idx ? i - 1 : i));
  }, []);
*/

// ── Styles bổ sung ────────────────────────────────────────────────────────────
const tiltStyles = StyleSheet.create({
  // Portrait: pill nằm ngang, canh giữa, cách top 110
  banner: {
    position: 'absolute',
    top: 110,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 14,
    maxWidth: '85%',
  },

  // Landscape: bám cạnh PHẢI, pill xoay -90° để đọc từ dưới lên
  bannerLandscapeOuter: {
    position: 'absolute',
    right: 16, top: 0, bottom: 0,
    width: 44,
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'visible',
  },
  bannerLandscapeInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 14,
    width: 420,
    justifyContent: 'center',
    transform: [{ rotate: '90deg' }],
  },

  icon:  { fontSize: 18 },
  label: { color: '#fff', fontSize: 14, fontWeight: '600', flexShrink: 1 },

  horizonWrap: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  horizonLine: {
    width: '60%',
    height: 2,
    borderRadius: 1,
    opacity: 0.85,
  },
  centerDot: {
    position: 'absolute',
    width: 10,
    height: 10,
    borderRadius: 5,
    opacity: 0.9,
  },
});

// Thêm vào StyleSheet chính trong App.tsx:
// thumbRetake: { borderWidth: 2.5, borderColor: '#EF4444', borderRadius: 8 },
