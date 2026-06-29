/**
 * PanoSnap — Panorama Camera App
 * Expo + expo-camera + expo-media-library
 */

import React, { useRef, useState, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Image,
  ScrollView,
  ActivityIndicator,
  Alert,
  Dimensions,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system/legacy';
import {
  useTiltGuard,
  TiltWarningBanner,
  HorizonIndicator,
  handleStitchError,
} from './tilt_guard';

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const SERVER_URL = 'http://192.168.2.146:8000';
const MAX_PHOTOS = 25;
const MIN_PHOTOS = 2;
// ─────────────────────────────────────────────────────────────────────────────

const { width: SW } = Dimensions.get('window');

// ── Design tokens ─────────────────────────────────────────────────────────────
const C = {
  bg:        '#0A0A10',
  surface:   '#13131C',
  border:    '#1E1E2E',
  accent:    '#7C6FFF',
  accentDim: '#2D2A5E',
  green:     '#4ADE80',
  red:       '#F04E4E',
  text:      '#F0EFF8',
  textSub:   '#6B6B8A',
  white:     '#FFFFFF',
  overlay:   'rgba(10,10,16,0.78)',
};

type Phase = 'shoot' | 'result';

interface Photo {
  uri: string;
  width: number;
  height: number;
}

// Detection từ YOLO
interface Detection {
  label:      string;
  confidence: number;
  bbox:       [number, number, number, number];
  color:      [number, number, number];
}

// ── Permission screen ─────────────────────────────────────────────────────────
function PermissionScreen({ onRequest }: { onRequest: () => void }) {
  return (
    <View style={s.permScreen}>
      <View style={s.permIconWrap}>
        <Text style={s.permIconText}>📷</Text>
      </View>
      <Text style={s.permTitle}>Camera access needed</Text>
      <Text style={s.permSub}>
        PanoSnap dùng camera để chụp và ghép ảnh panorama.
      </Text>
      <TouchableOpacity style={s.primaryBtn} onPress={onRequest} activeOpacity={0.8}>
        <Text style={s.primaryBtnText}>Cho phép camera</Text>
      </TouchableOpacity>
    </View>
  );
}

// ── Thumbnail strip ───────────────────────────────────────────────────────────
function ThumbnailStrip({
  photos, onRemove, onRetake, highlightIndices = [], retakeTarget = null, vertical = false,
}: {
  photos: Photo[];
  onRemove: (i: number) => void;
  onRetake: (i: number) => void;
  highlightIndices?: number[];
  retakeTarget?: number | null;
  vertical?: boolean;
}) {
  if (photos.length === 0) return null;
  return (
    <ScrollView
      horizontal={!vertical}
      style={vertical ? s.stripVertical : s.strip}
      contentContainerStyle={vertical ? s.stripContentVertical : s.stripContent}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
    >
      {photos.map((p, i) => {
        const needsRetake = highlightIndices.includes(i);
        const isSelected  = retakeTarget === i;
        return (
          <TouchableOpacity
            key={i}
            style={[s.thumbWrap, needsRetake && s.thumbRetake, isSelected && s.thumbSelected]}
            onPress={() => onRetake(i)}
            activeOpacity={0.75}
          >
            <Image source={{ uri: p.uri }} style={s.thumb} />
            <View style={s.thumbIdxBadge}>
              <Text style={s.thumbIdxText}>{i + 1}</Text>
            </View>
            <TouchableOpacity style={s.thumbRemove} onPress={() => onRemove(i)} hitSlop={6}>
              <Text style={s.thumbRemoveText}>✕</Text>
            </TouchableOpacity>
            {needsRetake && (
              <View style={[s.thumbBadge, { backgroundColor: C.red }]}>
                <Text style={s.thumbBadgeText}>↺</Text>
              </View>
            )}
            {isSelected && (
              <View style={[s.thumbBadge, { backgroundColor: C.accent }]}>
                <Text style={s.thumbBadgeText}>📷</Text>
              </View>
            )}
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

// ── Ghost overlay ─────────────────────────────────────────────────────────────
function GhostOverlay({ uri, landscape }: { uri: string; landscape: boolean }) {
  return (
    <View style={[s.ghostWrap, landscape && s.ghostWrapLandscape]} pointerEvents="none">
      <Image source={{ uri }} style={s.ghostImg} resizeMode="cover" />
      <View style={[s.overlapStrip, landscape && s.overlapStripLandscape]} />
    </View>
  );
}

// ── Arrow hint — Unicode symbol ───────────────────────────────────────────────
// Portrait: ❯ ở cạnh phải giữa viewfinder
// Landscape: ❯ xoay 90° (thành mũi tên xuống) ở giữa màn hình phía dưới ghost
function ArrowHint({ landscape }: { landscape: boolean }) {
  return (
    <View
      style={landscape ? s.arrowContainerLandscape : s.arrowContainerPortrait}
      pointerEvents="none"
    >
      <Text style={[s.arrowSymbol, landscape && s.arrowSymbolLandscape]}>❯</Text>
    </View>
  );
}

// ── Guide bar — xoay 90° khi landscape, bám cạnh TRÁI ───────────────────────
function GuideBar({ count, landscape }: { count: number; landscape: boolean }) {
  const content = count === 0 ? (
    <Text style={s.guideText}>Chụp ảnh đầu tiên bất kỳ đâu</Text>
  ) : (
    <Text style={s.guideText}>
      Chồng ảnh vào vùng <Text style={{ color: C.green }}>xanh</Text> rồi chụp →
    </Text>
  );

  if (landscape) {
    return (
      <View style={s.guideBarLandscapeOuter} pointerEvents="none">
        <View style={s.guideBarLandscapeInner}>{content}</View>
      </View>
    );
  }
  return <View style={s.guideBar}>{content}</View>;
}

// ── Progress dots ─────────────────────────────────────────────────────────────
function ProgressDots({ count, max }: { count: number; max: number }) {
  return (
    <View style={s.dots}>
      {Array.from({ length: max }).map((_, i) => (
        <View key={i} style={[s.dot, i < count && s.dotFilled]} />
      ))}
    </View>
  );
}

// ── Main App ──────────────────────────────────────────────────────────────────
export default function App() {
  const cameraRef = useRef<any>(null);
  const [permission, requestPermission]           = useCameraPermissions();
  const [mediaPermission, requestMediaPermission] = MediaLibrary.usePermissions();
  const tilt = useTiltGuard();

  // ── Latency refs ──────────────────────────────────────────────────────────
  const lastShotAt = useRef<number | null>(null);
  const shotCount  = useRef<number>(0);
  const latencies  = useRef<number[]>([]);

  const [retakeIndices, setRetakeIndices]   = useState<number[]>([]);
  const [retakeTarget, setRetakeTarget]     = useState<number | null>(null);
  const [phase, setPhase]                   = useState<Phase>('shoot');
  const [photos, setPhotos]                 = useState<Photo[]>([]);
  const [processing, setProcessing]         = useState(false);
  const [panoramaUri, setPanoramaUri]       = useState<string | null>(null);
  const [panoramaSize, setPanoramaSize]     = useState<{ width: number; height: number } | null>(null);
  const [saved, setSaved]                   = useState(false);
  const [detections, setDetections]         = useState<Detection[]>([]);
  const [detSummary, setDetSummary]         = useState<Record<string,number>>({});
  const [lockedOrientation, setLockedOrientation] = useState<'portrait' | 'landscape' | null>(null);

  // ── Chụp ảnh ─────────────────────────────────────────────────────────────
  const takePicture = useCallback(async () => {
    if (!cameraRef.current) return;
    if (retakeTarget === null && photos.length >= MAX_PHOTOS) return;
    if (lockedOrientation !== null && tilt.orientation !== lockedOrientation) return;
    try {
      const t0 = Date.now();
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.85 });
      const t1 = Date.now();

      if (retakeTarget !== null) {
        setPhotos(prev => prev.map((p, i) => (i === retakeTarget ? photo : p)));
        setRetakeIndices(prev => prev.filter(i => i !== retakeTarget));
        setRetakeTarget(null);
      } else {
        setPhotos(prev => [...prev, photo]);
        if (photos.length === 0) setLockedOrientation(tilt.orientation);
      }
      const t2 = Date.now();

      // ── Log latency ───────────────────────────────────────────────────────
      shotCount.current += 1;
      const captureMs = t1 - t0;
      const stateMs   = t2 - t1;
      const totalMs   = t2 - t0;

      if (lastShotAt.current !== null) {
        const betweenMs = t0 - lastShotAt.current;
        latencies.current.push(betweenMs);
        const avg = Math.round(latencies.current.reduce((a, b) => a + b, 0) / latencies.current.length);
        const min = Math.min(...latencies.current);
        const max = Math.max(...latencies.current);
        console.log(
          `[SHOT #${shotCount.current}] ` +
          `capture: ${captureMs}ms | state: ${stateMs}ms | total: ${totalMs}ms` +
          ` || between: ${betweenMs}ms (avg: ${avg}ms, min: ${min}ms, max: ${max}ms)`
        );
      } else {
        console.log(
          `[SHOT #${shotCount.current}] ` +
          `capture: ${captureMs}ms | state: ${stateMs}ms | total: ${totalMs}ms` +
          ` || (lần chụp đầu tiên)`
        );
      }
      lastShotAt.current = t0;

    } catch {
      Alert.alert('Lỗi', 'Không thể chụp ảnh, thử lại.');
    }
  }, [photos.length, retakeTarget, lockedOrientation, tilt.orientation]);

  const selectRetake = useCallback((idx: number) => {
    setRetakeTarget(prev => (prev === idx ? null : idx));
  }, []);

  const removePhoto = useCallback((idx: number) => {
    setPhotos(prev => {
      const next = prev.filter((_, i) => i !== idx);
      if (next.length === 0) setLockedOrientation(null);
      return next;
    });
    setRetakeIndices(prev => prev.filter(i => i !== idx).map(i => (i > idx ? i - 1 : i)));
    setRetakeTarget(prev => {
      if (prev === null || prev === idx) return null;
      return prev > idx ? prev - 1 : prev;
    });
  }, []);

  // ── Stitch ───────────────────────────────────────────────────────────────
  const stitchPanorama = useCallback(async () => {
    if (photos.length < MIN_PHOTOS) {
      Alert.alert('Cần thêm ảnh', `Chụp ít nhất ${MIN_PHOTOS} ảnh để tạo panorama.`);
      return;
    }
    setProcessing(true);
    try {
      const form = new FormData();
      photos.forEach((p, i) => {
        form.append('files', {
          uri: p.uri,
          name: `img_${String(i + 1).padStart(2, '0')}.jpg`,
          type: 'image/jpeg',
        } as any);
      });
      const res = await fetch(`${SERVER_URL}/stitch`, { method: 'POST', body: form });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setProcessing(false);
        handleStitchError(res.status, err, setRetakeIndices);
        return;
      }
      const data = await res.json() as {
        job_id: string; url: string;
        annotated_url: string | null;
        detections: Detection[];
        summary: Record<string, number>;
      };
      if (!data.url) throw new Error('Server không trả về URL ảnh');

      const imageUrl = data.annotated_url ?? data.url;
      const tempPath = FileSystem.cacheDirectory + 'panorama_temp.jpg';
      await FileSystem.deleteAsync(tempPath, { idempotent: true });
      const downloaded = await FileSystem.downloadAsync(`${SERVER_URL}${imageUrl}`, tempPath);
      if (downloaded.status !== 200) throw new Error(`Download thất bại (${downloaded.status})`);

      Image.getSize(tempPath, (w, h) => setPanoramaSize({ width: w, height: h }), () => setPanoramaSize(null));
      setPanoramaUri(tempPath);
      setDetections(data.detections ?? []);
      setDetSummary(data.summary ?? {});
      setPhase('result');
      setProcessing(false);
    } catch (e: any) {
      setProcessing(false);
      Alert.alert('Lỗi', `${e.message}\n\nKiểm tra:\n• Cùng WiFi\n• Server đang chạy\n• IP đúng chưa`);
    }
  }, [photos]);

  // ── Lưu ─────────────────────────────────────────────────────────────────
  const saveToGallery = useCallback(async () => {
    if (!panoramaUri) return;
    if (!mediaPermission?.granted) {
      const { granted } = await requestMediaPermission();
      if (!granted) { Alert.alert('Cần quyền', 'Cho phép truy cập thư viện ảnh để lưu.'); return; }
    }
    try {
      await MediaLibrary.saveToLibraryAsync(panoramaUri);
      setSaved(true);
    } catch (e: any) {
      Alert.alert('Lỗi', 'Không thể lưu ảnh: ' + e.message);
    }
  }, [panoramaUri, mediaPermission]);

  const reset = useCallback(() => {
    setPhotos([]); setRetakeIndices([]); setRetakeTarget(null);
    setLockedOrientation(null); setPanoramaUri(null);
    setPanoramaSize(null); setSaved(false); setDetections([]); setDetSummary({}); setPhase('shoot');
    lastShotAt.current = null; shotCount.current = 0; latencies.current = [];
  }, []);

  // ── Permission gate ───────────────────────────────────────────────────────
  if (!permission) return <View style={s.fill} />;
  if (!permission.granted) return <PermissionScreen onRequest={requestPermission} />;

  // ── RESULT screen ─────────────────────────────────────────────────────────
  if (phase === 'result' && panoramaUri) {
    const totalItems = Object.values(detSummary).reduce((a, b) => a + b, 0);
    const detEntries = Object.entries(detSummary).sort((a, b) => b[1] - a[1]);

    return (
      <View style={s.fill}>
        {/* ── Header ── */}
        <View style={s.resultHeader}>
          <Text style={s.resultTitle}>Panorama</Text>
          {totalItems > 0 && (
            <View style={s.detBadge}>
              <Text style={s.detBadgeText}>🔍 {totalItems} vật thể</Text>
            </View>
          )}
        </View>

        <ScrollView style={s.fill} contentContainerStyle={s.resultContent} showsVerticalScrollIndicator={false}>

          {/* ── Ảnh panorama (có bbox) ── */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={true}
            style={s.panoramaScroll}
            contentContainerStyle={{ flexGrow: 1 }}
          >
            {panoramaSize ? (
              <Image
                source={{ uri: panoramaUri }}
                style={{
                  width: panoramaSize.width,
                  height: panoramaSize.height,
                  maxHeight: 300,
                  ...(panoramaSize.height > 300 && {
                    width: (panoramaSize.width / panoramaSize.height) * 300,
                    height: 300,
                  }),
                  borderRadius: 12,
                }}
                resizeMode="contain"
              />
            ) : (
              <View style={s.panoramaPlaceholder}>
                <ActivityIndicator color={C.accent} />
              </View>
            )}
          </ScrollView>

          {/* ── Meta info ── */}
          <Text style={s.resultMeta}>
            {panoramaSize
              ? `${panoramaSize.width} × ${panoramaSize.height} px • ${photos.length} ảnh`
              : `Ghép từ ${photos.length} ảnh`}
          </Text>

          {/* ── Detection panel ── */}
          {detEntries.length > 0 ? (
            <View style={s.detPanel}>
              <Text style={s.detPanelTitle}>Vật thể nhận diện được</Text>
              <View style={s.detGrid}>
                {detEntries.map(([label, count], i) => {
                  // Lấy màu từ detection đầu tiên của label này
                  const det = detections.find(d => d.label === label);
                  const rgb = det?.color ?? [124, 111, 255];
                  const pill = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.15)`;
                  const border = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.5)`;
                  const text   = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
                  return (
                    <View key={i} style={[s.detChip, { backgroundColor: pill, borderColor: border }]}>
                      <View style={[s.detDot, { backgroundColor: text }]} />
                      <Text style={[s.detChipLabel, { color: text }]} numberOfLines={1}>{label}</Text>
                      <View style={[s.detCountBadge, { backgroundColor: border }]}>
                        <Text style={s.detCountText}>×{count}</Text>
                      </View>
                    </View>
                  );
                })}
              </View>

              {/* Confidence list cho từng detection */}
              <View style={s.detList}>
                {detections.map((d, i) => {
                  const rgb  = d.color;
                  const bar  = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.25)`;
                  const fill = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
                  return (
                    <View key={i} style={s.detRow}>
                      <Text style={s.detRowLabel} numberOfLines={1}>{d.label}</Text>
                      <View style={s.detBarTrack}>
                        <View style={[s.detBarFill, { width: `${d.confidence * 100}%` as any, backgroundColor: fill }]} />
                      </View>
                      <Text style={[s.detRowConf, { color: fill }]}>{(d.confidence * 100).toFixed(0)}%</Text>
                    </View>
                  );
                })}
              </View>
            </View>
          ) : (
            <View style={s.detEmpty}>
              <Text style={s.detEmptyIcon}>🔍</Text>
              <Text style={s.detEmptyText}>Không nhận diện được vật thể nào</Text>
            </View>
          )}
        </ScrollView>

        {/* ── Actions ── */}
        <View style={s.resultActions}>
          <TouchableOpacity
            style={[s.primaryBtn, saved && s.savedBtn]}
            onPress={saveToGallery}
            disabled={saved}
            activeOpacity={0.8}
          >
            <Text style={s.primaryBtnText}>
              {saved ? '✓  Đã lưu vào thư viện' : 'Lưu vào thư viện'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity style={s.ghostBtn} onPress={reset} activeOpacity={0.7}>
            <Text style={s.ghostBtnText}>Chụp panorama mới</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ── SHOOT screen ──────────────────────────────────────────────────────────
  const ghostUri = retakeTarget !== null
    ? (photos[retakeTarget - 1]?.uri ?? photos[retakeTarget + 1]?.uri ?? null)
    : (photos.length > 0 ? photos[photos.length - 1].uri : null);

  // Dùng lockedOrientation (chiều của ảnh đã chụp) để layout ghost,
  // không phải tilt.orientation hiện tại — tránh ghost bị sai khi user xoay máy.
  const ghostIsLandscape = (lockedOrientation ?? tilt.orientation) === 'landscape';

  const canStitch           = photos.length >= MIN_PHOTOS;
  const isFull              = retakeTarget === null && photos.length >= MAX_PHOTOS;
  const isLandscape         = tilt.orientation === 'landscape';
  const orientationMismatch = lockedOrientation !== null && tilt.orientation !== lockedOrientation;
  const shutterBlocked      = isFull || processing || tilt.state === 'Unacceptable' || orientationMismatch;

  // Stitch button label
  const stitchLabel = retakeTarget !== null
    ? 'Đang chụp lại…'
    : canStitch
      ? `Tạo Panorama · ${photos.length} ảnh`
      : `Cần thêm ${MIN_PHOTOS - photos.length} ảnh nữa`;

  // Shared shutter button
  const shutterBtn = (
    <TouchableOpacity
      style={[s.shutter, shutterBlocked && s.shutterDisabled, retakeTarget !== null && s.shutterRetake]}
      onPress={takePicture}
      disabled={shutterBlocked}
      activeOpacity={0.7}
    >
      <View style={[
        s.shutterInner,
        shutterBlocked && s.shutterInnerDisabled,
        retakeTarget !== null && s.shutterInnerRetake,
      ]} />
    </TouchableOpacity>
  );

  // ── LANDSCAPE layout ───────────────────────────────────────────────────────
  if (isLandscape) {
    return (
      <View style={s.fill}>
        <CameraView ref={cameraRef} style={s.camera}>
          {ghostUri && <GhostOverlay uri={ghostUri} landscape={ghostIsLandscape} />}
          <HorizonIndicator tilt={tilt} landscape={true} />

          {/* Top bar — giữ nguyên */}
          <View style={s.topBar}>
            <ProgressDots count={photos.length} max={MAX_PHOTOS} />
            <View style={s.countChip}>
              <Text style={s.countChipText}>{photos.length}/{MAX_PHOTOS}</Text>
            </View>
          </View>

          {ghostUri && !isFull && <ArrowHint landscape={ghostIsLandscape} />}

          {/* CẠNH TRÁI: GuideBar hoặc retake/orientation banner — xoay 90° */}
          {orientationMismatch ? (
            <View style={s.sideLeft}>
              <View style={[s.sidePill, { backgroundColor: 'rgba(240,78,78,0.95)' }]}>
                <Text style={s.sidePillText} numberOfLines={1}>
                  🔒 Đang chụp {lockedOrientation === 'portrait' ? 'DỌC' : 'NGANG'} — xoay lại để tiếp tục.
                </Text>
              </View>
            </View>
          ) : retakeTarget !== null ? (
            <View style={s.sideLeft}>
              <View style={[s.sidePill, { backgroundColor: 'rgba(124,111,255,0.95)' }]}>
                <Text style={s.sidePillText} numberOfLines={1}>Chụp lại ảnh {retakeTarget + 1}{'  '}</Text>
                <TouchableOpacity onPress={() => setRetakeTarget(null)}>
                  <Text style={[s.sidePillText, { fontWeight: '800', textDecorationLine: 'underline' }]} numberOfLines={1}>Hủy</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <View style={s.sideLeft}>
              <View style={s.sidePill}>
                <Text style={s.sidePillText} numberOfLines={1}>
                  {photos.length === 0
                    ? 'Chụp ảnh đầu tiên bất kỳ đâu'
                    : 'Chồng ảnh vào vùng xanh rồi chụp →'}
                </Text>
              </View>
            </View>
          )}

          {/* CẠNH PHẢI: Tilt warning banner — xoay 90° */}
          <TiltWarningBanner tilt={tilt} landscape={true} />
        </CameraView>

        {/* Controls dưới — Y HỆT portrait */}
        <ThumbnailStrip
          photos={photos}
          onRemove={removePhoto}
          onRetake={selectRetake}
          highlightIndices={retakeIndices}
          retakeTarget={retakeTarget}
        />
        <View style={s.controls}>
          <TouchableOpacity
            style={[s.stitchBtn, (!canStitch || retakeTarget !== null) && s.stitchBtnOff]}
            onPress={stitchPanorama}
            disabled={!canStitch || processing || retakeTarget !== null}
            activeOpacity={0.8}
          >
            {processing ? (
              <ActivityIndicator color={C.white} />
            ) : (
              <Text style={[s.stitchBtnText, (!canStitch || retakeTarget !== null) && s.stitchBtnTextOff]}>
                {stitchLabel}
              </Text>
            )}
          </TouchableOpacity>
          <View style={s.shutterRow}>
            <Text style={s.shutterHint}>
              {retakeTarget !== null ? `Thay thế\nảnh ${retakeTarget + 1}` : isFull ? 'Đã đủ ảnh' : ''}
            </Text>
            {shutterBtn}
            <TouchableOpacity style={s.resetBtn} onPress={reset} disabled={photos.length === 0} activeOpacity={0.7}>
              <Text style={[s.resetText, photos.length === 0 && { opacity: 0.25 }]}>Xóa tất cả</Text>
            </TouchableOpacity>
          </View>
        </View>

        {processing && (
          <View style={s.processingOverlay}>
            <View style={s.processingCard}>
              <ActivityIndicator size="large" color={C.accent} />
              <Text style={s.processingTitle}>Đang ghép ảnh…</Text>
              <Text style={s.processingSubtitle}>Gửi {photos.length} ảnh lên server và xử lý</Text>
            </View>
          </View>
        )}
      </View>
    );
  }

  // ── PORTRAIT layout (original) ─────────────────────────────────────────────
  return (
    <View style={s.fill}>
      <CameraView ref={cameraRef} style={s.camera}>
        {ghostUri && <GhostOverlay uri={ghostUri} landscape={ghostIsLandscape} />}
        <HorizonIndicator tilt={tilt} landscape={false} />
        <TiltWarningBanner tilt={tilt} landscape={false} />

        {/* Top bar */}
        <View style={s.topBar}>
          <ProgressDots count={photos.length} max={MAX_PHOTOS} />
          <View style={s.countChip}>
            <Text style={s.countChipText}>{photos.length}/{MAX_PHOTOS}</Text>
          </View>
        </View>

        {ghostUri && !isFull && <ArrowHint landscape={ghostIsLandscape} />}

        {orientationMismatch ? (
          <View style={s.bannerWrap}>
            <View style={[s.banner, { backgroundColor: 'rgba(240,78,78,0.95)' }]}>
              <Text style={s.bannerText}>
                🔒 Bộ ảnh này đang chụp{' '}
                <Text style={{ fontWeight: '800' }}>
                  {lockedOrientation === 'portrait' ? 'DỌC' : 'NGANG'}
                </Text>
                {' '}— xoay lại điện thoại để tiếp tục.
              </Text>
            </View>
          </View>
        ) : retakeTarget !== null ? (
          <View style={s.bannerWrap}>
            <View style={[s.banner, { backgroundColor: 'rgba(124,111,255,0.95)' }]}>
              <Text style={[s.bannerText, { flex: 1 }]}>Chụp lại ảnh {retakeTarget + 1}</Text>
              <TouchableOpacity onPress={() => setRetakeTarget(null)}>
                <Text style={s.bannerCancel}>Hủy</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <GuideBar count={photos.length} landscape={false} />
        )}
      </CameraView>

      <ThumbnailStrip
        photos={photos}
        onRemove={removePhoto}
        onRetake={selectRetake}
        highlightIndices={retakeIndices}
        retakeTarget={retakeTarget}
      />

      <View style={s.controls}>
        <TouchableOpacity
          style={[s.stitchBtn, (!canStitch || retakeTarget !== null) && s.stitchBtnOff]}
          onPress={stitchPanorama}
          disabled={!canStitch || processing || retakeTarget !== null}
          activeOpacity={0.8}
        >
          {processing ? (
            <ActivityIndicator color={C.white} />
          ) : (
            <Text style={[s.stitchBtnText, (!canStitch || retakeTarget !== null) && s.stitchBtnTextOff]}>
              {stitchLabel}
            </Text>
          )}
        </TouchableOpacity>

        <View style={s.shutterRow}>
          <Text style={s.shutterHint}>
            {retakeTarget !== null ? `Thay thế\nảnh ${retakeTarget + 1}` : isFull ? 'Đã đủ ảnh' : ''}
          </Text>
          {shutterBtn}
          <TouchableOpacity style={s.resetBtn} onPress={reset} disabled={photos.length === 0} activeOpacity={0.7}>
            <Text style={[s.resetText, photos.length === 0 && { opacity: 0.25 }]}>Xóa tất cả</Text>
          </TouchableOpacity>
        </View>
      </View>

      {processing && (
        <View style={s.processingOverlay}>
          <View style={s.processingCard}>
            <ActivityIndicator size="large" color={C.accent} />
            <Text style={s.processingTitle}>Đang ghép ảnh…</Text>
            <Text style={s.processingSubtitle}>Gửi {photos.length} ảnh lên server và xử lý</Text>
          </View>
        </View>
      )}
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: C.bg },

  // ── Permission ─────────────────────────────────────────────────────────────
  permScreen: {
    flex: 1, backgroundColor: C.bg,
    justifyContent: 'center', alignItems: 'center', padding: 40,
  },
  permIconWrap: {
    width: 80, height: 80, borderRadius: 24,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.border,
    justifyContent: 'center', alignItems: 'center', marginBottom: 24,
  },
  permIconText: { fontSize: 36 },
  permTitle: {
    fontSize: 22, fontWeight: '700', color: C.text,
    textAlign: 'center', letterSpacing: -0.3, marginBottom: 10,
  },
  permSub: {
    fontSize: 15, color: C.textSub,
    textAlign: 'center', lineHeight: 22, marginBottom: 36,
  },

  // ── Camera ─────────────────────────────────────────────────────────────────
  camera: { flex: 1 },

  // ── Top bar ────────────────────────────────────────────────────────────────
  topBar: {
    position: 'absolute', top: 52, left: 16, right: 16,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  dots: { flexDirection: 'row', gap: 5, alignItems: 'center' },
  dot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: 'rgba(255,255,255,0.2)' },
  dotFilled: { backgroundColor: C.accent, width: 14, borderRadius: 3.5 },
  countChip: {
    backgroundColor: C.overlay,
    paddingHorizontal: 11, paddingVertical: 4, borderRadius: 20,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.08)',
  },
  countChipText: { color: C.text, fontSize: 12, fontWeight: '600' },

  // ── Ghost overlay ──────────────────────────────────────────────────────────
  ghostWrap: {
    position: 'absolute', left: 0, top: 0,
    width: '55%', height: '100%',
  },
  ghostWrapLandscape: { width: '100%', height: '55%' },
  ghostImg: { width: '100%', height: '100%', opacity: 0.5 },
  overlapStrip: {
    position: 'absolute', right: 0, top: 0,
    width: '20%', height: '100%',
    backgroundColor: 'rgba(74,222,128,0.18)',
    borderRightWidth: 2, borderColor: C.green, borderStyle: 'dashed',
  },
  overlapStripLandscape: {
    width: '100%', height: '20%',
    top: undefined, right: undefined, bottom: 0, left: 0,
    borderRightWidth: 0, borderBottomWidth: 2,
  },

  // ── Arrow hint ─────────────────────────────────────────────────────────────
  // Portrait: ❯ canh giữa cạnh phải viewfinder
  arrowContainerPortrait: {
    position: 'absolute',
    right: 14, top: 0, bottom: 0,
    justifyContent: 'center', alignItems: 'center',
  },
  // Landscape: ❯ xoay 90° → thành mũi tên xuống, canh giữa phía dưới ghost
  arrowContainerLandscape: {
    position: 'absolute',
    bottom: '14%', left: 0, right: 0,
    justifyContent: 'center', alignItems: 'center',
  },
  arrowSymbol: {
    color: C.green,
    fontSize: 52,
    fontWeight: '300',
    opacity: 0.9,
    // portrait: hướng phải (❯ mặc định)
  },
  arrowSymbolLandscape: {
    // xoay 90° để ❯ thành mũi tên xuống
    transform: [{ rotate: '90deg' }],
  },

  // ── Guide bar ──────────────────────────────────────────────────────────────
  guideBar: {
    position: 'absolute', bottom: 14, alignSelf: 'center',
    backgroundColor: C.overlay,
    paddingHorizontal: 16, paddingVertical: 8, borderRadius: 50,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)',
  },
  guideText: { color: C.text, fontSize: 13, fontWeight: '500' },

  // Landscape: container bám cạnh TRÁI, pill xoay 90° để đọc khi cầm ngang
  guideBarLandscapeOuter: {
    position: 'absolute',
    left: 0, top: 0, bottom: 0,
    width: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  guideBarLandscapeInner: {
    backgroundColor: C.overlay,
    paddingHorizontal: 16, paddingVertical: 8, borderRadius: 50,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)',
    transform: [{ rotate: '90deg' }],
  },

  // ── Banners ────────────────────────────────────────────────────────────────
  bannerWrap: { position: 'absolute', bottom: 14, left: 14, right: 14 },
  banner: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingVertical: 11, borderRadius: 16, gap: 10,
  },
  bannerText: { color: C.white, fontSize: 13, fontWeight: '600', flex: 1, lineHeight: 18 },
  bannerCancel: { color: C.white, fontSize: 13, fontWeight: '800', textDecorationLine: 'underline' },

  // ── Thumbnail strip ────────────────────────────────────────────────────────
  strip: { backgroundColor: C.surface, maxHeight: 88 },
  stripContent: { paddingHorizontal: 14, paddingVertical: 11, gap: 9 },
  thumbWrap: { width: 64, height: 64, borderRadius: 10, overflow: 'visible' },
  thumb: { width: 64, height: 64, borderRadius: 10 },
  thumbIdxBadge: {
    position: 'absolute', bottom: 3, left: 5,
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 5, paddingVertical: 1, borderRadius: 6,
  },
  thumbIdxText: { color: C.white, fontSize: 10, fontWeight: '700' },
  thumbRemove: {
    position: 'absolute', top: -5, right: -5,
    width: 19, height: 19, borderRadius: 9.5,
    backgroundColor: C.red, justifyContent: 'center', alignItems: 'center',
    zIndex: 10,
  },
  thumbRemoveText: { color: C.white, fontSize: 10, fontWeight: '800' },
  thumbBadge: {
    position: 'absolute', bottom: 3, right: 3,
    width: 18, height: 18, borderRadius: 9,
    justifyContent: 'center', alignItems: 'center',
  },
  thumbBadgeText: { color: C.white, fontSize: 11, fontWeight: '700' },
  thumbRetake:  { borderWidth: 2, borderColor: C.red,    borderRadius: 10 },
  thumbSelected: { borderWidth: 2, borderColor: C.accent, borderRadius: 10 },

  // ── Landscape side overlays ────────────────────────────────────────────────
  // CẠNH TRÁI: dịch vào trong 16px, pill xoay 90° để đọc khi cầm ngang
  sideLeft: {
    position: 'absolute',
    left: 16, top: 0, bottom: 0,
    width: 44,
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'visible',
  },
  sidePill: {
    backgroundColor: C.overlay,
    paddingHorizontal: 16, paddingVertical: 9,
    borderRadius: 50,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)',
    width: 320,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'nowrap',
    transform: [{ rotate: '90deg' }],
  },
  sidePillText: {
    color: C.text, fontSize: 13, fontWeight: '500',
    flexShrink: 0,
    flexWrap: 'nowrap',
  },

  controls: {
    backgroundColor: C.surface,
    paddingTop: 14, paddingBottom: 32, paddingHorizontal: 20,
    gap: 14, borderTopWidth: 1, borderColor: C.border,
  },
  stitchBtn: {
    backgroundColor: C.accent,
    paddingVertical: 15, borderRadius: 50, alignItems: 'center',
  },
  stitchBtnOff: { backgroundColor: C.accentDim },
  stitchBtnText: { color: C.white, fontSize: 15, fontWeight: '700', letterSpacing: -0.2 },
  stitchBtnTextOff: { color: C.textSub },

  shutterRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 4,
  },
  shutterHint: { flex: 1, color: C.textSub, fontSize: 12, textAlign: 'left', lineHeight: 17 },

  // Classic shutter — white outer ring, inner disc
  shutter: {
    width: 80, height: 80, borderRadius: 40,
    backgroundColor: C.white,
    justifyContent: 'center', alignItems: 'center',
    shadowColor: C.accent, shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.5, shadowRadius: 12,
  },
  shutterDisabled: { opacity: 0.35 },
  shutterRetake: {
    shadowColor: C.accent, shadowOpacity: 0.9,
  },
  shutterInner: {
    width: 64, height: 64, borderRadius: 32,
    backgroundColor: '#E2E8F0',
  },
  shutterInnerDisabled: { backgroundColor: '#64748B' },
  shutterInnerRetake:   { backgroundColor: C.accent },

  resetBtn: { flex: 1, alignItems: 'center', paddingVertical: 6 },
  resetText: { color: C.textSub, fontSize: 14 },

  // ── Processing overlay ─────────────────────────────────────────────────────
  processingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(10,10,16,0.85)',
    justifyContent: 'center', alignItems: 'center',
  },
  processingCard: {
    backgroundColor: C.surface, borderRadius: 24,
    paddingVertical: 36, paddingHorizontal: 32,
    alignItems: 'center', gap: 12, width: 280,
    borderWidth: 1, borderColor: C.border,
  },
  processingTitle:    { color: C.text,    fontSize: 18, fontWeight: '700' },
  processingSubtitle: { color: C.textSub, fontSize: 13, textAlign: 'center', lineHeight: 19 },

  // ── Result screen ──────────────────────────────────────────────────────────
  resultHeader: {
    paddingTop: 60, paddingBottom: 16, paddingHorizontal: 24,
    backgroundColor: '#0F0F14',
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  resultTitle: { color: '#F1F5F9', fontSize: 26, fontWeight: '800' },
  detBadge: {
    backgroundColor: 'rgba(124,111,255,0.18)',
    borderWidth: 1, borderColor: 'rgba(124,111,255,0.4)',
    paddingHorizontal: 12, paddingVertical: 5, borderRadius: 20,
  },
  detBadgeText: { color: C.accent, fontSize: 13, fontWeight: '600' },

  resultContent: { padding: 20, alignItems: 'center', paddingBottom: 8 },
  panoramaScroll: {
    width: '100%',
    backgroundColor: '#1E1E2A',
    borderRadius: 12,
    marginBottom: 4,
  },
  panoramaPlaceholder: {
    width: SW - 40, height: 220,
    justifyContent: 'center', alignItems: 'center',
  },
  resultMeta: { color: '#64748B', fontSize: 12, marginTop: 8, marginBottom: 20, alignSelf: 'flex-start' },
  resultActions: { padding: 24, gap: 12, backgroundColor: '#0F0F14', borderTopWidth: 1, borderColor: C.border },

  // ── Detection panel ────────────────────────────────────────────────────────
  detPanel: {
    width: '100%',
    backgroundColor: C.surface,
    borderRadius: 20, borderWidth: 1, borderColor: C.border,
    padding: 18, gap: 16,
  },
  detPanelTitle: { color: C.text, fontSize: 15, fontWeight: '700', marginBottom: 2 },

  // Grid chips — tên class + số lượng
  detGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  detChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 7,
    borderRadius: 50, borderWidth: 1,
    maxWidth: 200,
  },
  detDot: { width: 7, height: 7, borderRadius: 4 },
  detChipLabel: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  detCountBadge: {
    paddingHorizontal: 7, paddingVertical: 2, borderRadius: 10,
    justifyContent: 'center', alignItems: 'center',
  },
  detCountText: { color: C.white, fontSize: 11, fontWeight: '700' },

  // Danh sách từng detection + confidence bar
  detList: {
    gap: 10,
    borderTopWidth: 1, borderColor: C.border,
    paddingTop: 14,
  },
  detRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  detRowLabel: { color: C.textSub, fontSize: 12, width: 120, flexShrink: 0 },
  detBarTrack: {
    flex: 1, height: 6, borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.06)',
    overflow: 'hidden',
  },
  detBarFill: { height: '100%', borderRadius: 3 },
  detRowConf: { fontSize: 12, fontWeight: '700', width: 34, textAlign: 'right' },

  // Empty state
  detEmpty: {
    width: '100%', alignItems: 'center', paddingVertical: 28,
    backgroundColor: C.surface, borderRadius: 20,
    borderWidth: 1, borderColor: C.border, gap: 8,
  },
  detEmptyIcon: { fontSize: 32 },
  detEmptyText: { color: C.textSub, fontSize: 14 },

  // Shared buttons (result screen)
  primaryBtn: {
    backgroundColor: C.accent,
    paddingVertical: 16, borderRadius: 16, alignItems: 'center',
  },
  savedBtn: { backgroundColor: '#16A34A' },
  primaryBtnText: { color: C.white, fontSize: 16, fontWeight: '700' },
  ghostBtn: {
    borderWidth: 1.5, borderColor: '#334155',
    paddingVertical: 15, borderRadius: 16, alignItems: 'center',
  },
  ghostBtnText: { color: '#94A3B8', fontSize: 15, fontWeight: '600' },
});
