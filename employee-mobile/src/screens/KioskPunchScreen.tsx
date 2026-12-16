import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useCameraPermissions } from 'expo-camera';
import * as FileSystem from 'expo-file-system/legacy';
import { FaceCameraView, setFaceGallery, speakAttendance, type FaceRecognitionEvent } from 'punchpay-face';
import { fetchMobileFaceProfiles } from '../api/kiosk';
import KioskUpdateNotice from '../components/KioskUpdateNotice';
import { FACE_ENGINE } from '../face/engine';
import { flushPunchQueue, markKioskPunchOrQueue } from '../face/punchQueue';
import type { PunchEvidence } from '../api/kiosk';
import type { KioskAppUpdate } from '../updates/useKioskAppUpdate';
import { colors } from '../theme';
import KioskPunchLegacyScreen from './KioskPunchLegacyScreen';

const GALLERY_FILE = `${FileSystem.documentDirectory || ''}punchpay-face-profiles.json`;

function formatPunchWhen(value: string) {
  return new Date(value).toLocaleString('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function spokenRejection(message: string): string | null {
  const text = message.toLowerCase();
  if (text.includes('not recognized') || text.includes('not recognised')) return 'Face not recognised';
  if (text.includes('too similar')) return 'Face not recognised';
  if (text.includes('only one face')) return 'Only one face should be visible';
  if (text.includes('could not read') || text.includes('could not mark')) return 'Could not mark attendance';
  return null;
}

type Props = {
  active: boolean;
  companyName?: string;
  branchName?: string;
  enrolledCount?: number;
  duplicatePunchSeconds?: number;
  minRecognizeSeconds?: number;
  onPunchRecorded?: () => void;
  appUpdate?: KioskAppUpdate;
};

export default function KioskPunchScreen(props: Props) {
  if (FACE_ENGINE === 'legacy_face_api') {
    return <KioskPunchLegacyScreen {...props} />;
  }
  return <MobileFacePunchScreen {...props} />;
}

function MobileFacePunchScreen({
  active,
  companyName,
  branchName,
  duplicatePunchSeconds = 90,
  minRecognizeSeconds = 0,
  onPunchRecorded,
  appUpdate,
}: Props) {
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [message, setMessage] = useState('Preparing face recognition…');
  const [success, setSuccess] = useState<string | null>(null);
  const [tone, setTone] = useState<'ok' | 'bad' | null>(null);
  const [profileCount, setProfileCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [timings, setTimings] = useState('');
  const [holdProgress, setHoldProgress] = useState(0);
  const [pipeline, setPipeline] = useState<'mlkit_sface_v1' | 'yunet_sface_v2'>('mlkit_sface_v1');
  const holdRef = useRef<{ employeeId: number; name: string; startedAt: number; evidence?: PunchEvidence } | null>(null);
  const punchingRef = useRef(false);
  const cooldownUntilRef = useRef(new Map<number, number>());
  const resultUntilRef = useRef(0);
  const resultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSpokenRef = useRef('');
  const requiredHoldMs = Math.max(0, Number(minRecognizeSeconds || 0) * 1000);
  const duplicateWindowMs = Math.max(1, Number(duplicatePunchSeconds || 90)) * 1000;

  const loadProfiles = useCallback(async () => {
    let json = '';
    try {
      const remote = await fetchMobileFaceProfiles();
      json = JSON.stringify(remote);
      if (GALLERY_FILE) {
        await FileSystem.writeAsStringAsync(GALLERY_FILE, json);
      }
    } catch {
      if (GALLERY_FILE) {
        const info = await FileSystem.getInfoAsync(GALLERY_FILE);
        if (info.exists) json = await FileSystem.readAsStringAsync(GALLERY_FILE);
      }
    }
    if (!json) {
      setProfileCount(0);
      setMessage('Face registration required. Open Settings and register employees.');
      return;
    }
    let parsed: { employees?: unknown[]; face_pipeline?: string };
    try {
      parsed = JSON.parse(json) as { employees?: unknown[]; face_pipeline?: string };
      setPipeline(parsed.face_pipeline === 'yunet_sface_v2' ? 'yunet_sface_v2' : 'mlkit_sface_v1');
      const count = parsed.employees?.length || 0;
      setProfileCount(count);
      await setFaceGallery(json);
      if (count === 0) {
        setMessage('Face registration required. Open Settings and register employees.');
      }
      return;
    } catch {
      setProfileCount(0);
      setMessage('Face registration required. Open Settings and register employees.');
      return;
    }
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    loadProfiles();
    const timer = setInterval(loadProfiles, 60000);
    return () => clearInterval(timer);
  }, [active, loadProfiles]);

  useEffect(() => () => {
    if (resultTimerRef.current) clearTimeout(resultTimerRef.current);
  }, []);

  const say = useCallback((phrase: string) => {
    if (!phrase || lastSpokenRef.current === phrase) return;
    lastSpokenRef.current = phrase;
    speakAttendance(phrase).catch(() => undefined);
  }, []);

  const showResult = useCallback((status: string, detail: string | null, nextTone: 'ok' | 'bad', phrase: string) => {
    setMessage(status);
    setSuccess(detail);
    setTone(nextTone);
    say(phrase);
    resultUntilRef.current = Date.now() + 3500;
    if (resultTimerRef.current) clearTimeout(resultTimerRef.current);
    resultTimerRef.current = setTimeout(() => {
      resultUntilRef.current = 0;
      lastSpokenRef.current = '';
      setSuccess(null);
      setTone(null);
      setMessage((current) => (current === status ? 'Ready — look at the camera' : current));
    }, 3500);
  }, [say]);

  useEffect(() => {
    if (!active) return undefined;
    flushPunchQueue().catch(() => undefined);
    const timer = setInterval(() => {
      flushPunchQueue().catch(() => undefined);
    }, 15000);
    return () => clearInterval(timer);
  }, [active]);

  const finishPunch = useCallback(async (employeeId: number, name: string, evidence?: PunchEvidence) => {
    if (punchingRef.current) return;
    const cooldownUntil = cooldownUntilRef.current.get(employeeId) || 0;
    if (Date.now() < cooldownUntil) {
      if (Date.now() >= resultUntilRef.current) {
        showResult('Already marked', 'Next employee, please', 'bad', 'Already marked');
      }
      return;
    }
    punchingRef.current = true;
    setBusy(true);
    try {
      const outcome = await markKioskPunchOrQueue(employeeId, evidence);
      holdRef.current = null;
      setHoldProgress(0);
      cooldownUntilRef.current.set(employeeId, Date.now() + duplicateWindowMs);
      if (outcome.queued) {
        showResult(
          'Attendance saved',
          `${name} — saved on this tablet. It will sync when the network is back.`,
          'ok',
          'Attendance saved on this tablet'
        );
      } else if (outcome.data) {
        const punch = outcome.data.punch;
        const markedOut = String(punch.punch_type).toLowerCase() === 'out';
        const direction = markedOut ? 'OUT' : 'IN';
        showResult(
          `Attendance marked ${direction}`,
          `${outcome.data.employee.name} — ${formatPunchWhen(punch.punch_time)}`,
          'ok',
          markedOut ? 'Attendance marked out' : 'Attendance marked in'
        );
        onPunchRecorded?.();
      }
    } catch (err) {
      const error = err as Error & { code?: string };
      holdRef.current = null;
      setHoldProgress(0);
      if (error.code === 'DUPLICATE_PUNCH') {
        cooldownUntilRef.current.set(employeeId, Date.now() + duplicateWindowMs);
        showResult('Already marked', 'Next employee, please', 'bad', 'Already marked');
      } else {
        showResult(error.message || 'Could not mark attendance', null, 'bad', 'Could not mark attendance');
      }
    } finally {
      setBusy(false);
      punchingRef.current = false;
    }
  }, [duplicateWindowMs, onPunchRecorded, showResult]);

  const onRecognition = useCallback((event: { nativeEvent: FaceRecognitionEvent }) => {
    const payload = event.nativeEvent;
    if (payload.type === 'status' && payload.message && !punchingRef.current) {
      if (Date.now() < resultUntilRef.current) return;
      if (!holdRef.current) setMessage(payload.message);
      const spoken = spokenRejection(payload.message);
      if (spoken) {
        setMessage(spoken);
        setSuccess(null);
        setTone('bad');
        say(spoken);
      } else if (payload.message.startsWith('Ready') || payload.message.startsWith('Recognizing') || payload.message.startsWith('Look')) {
        setTone(null);
        lastSpokenRef.current = '';
      }
      if (payload.message.startsWith('Ready') || payload.message.startsWith('Only one')) {
        holdRef.current = null;
        setHoldProgress(0);
      }
      return;
    }
    if (payload.type !== 'match' || !payload.employeeId || punchingRef.current) return;
    if (payload.recognitionModel === 'yunet_sface_v2' && payload.outcome !== 'MATCH') return;
    const second = Number(payload.secondSimilarity);
    const margin = Number(payload.margin);
    const evidence: PunchEvidence | undefined = payload.recognitionModel === 'yunet_sface_v2'
      ? {
        recognitionModel: 'yunet_sface_v2',
        outcome: 'MATCH',
        bestScore: Number(payload.similarity),
        secondScore: Number.isFinite(second) ? second : null,
        margin: Number.isFinite(margin) ? margin : null,
        clientEventId: `yunet-${Date.now()}-${payload.employeeId}`,
      }
      : undefined;
    if (__DEV__) {
      setTimings(
        `detect ${payload.detectionMs ?? 0}ms · crop ${payload.cropMs ?? 0}ms · model ${payload.inferenceMs ?? 0}ms · match ${payload.matchingMs ?? 0}ms · total ${payload.totalMs ?? 0}ms`
      );
    }
    const startedAt = Date.now();
    if (requiredHoldMs <= 0) {
      finishPunch(payload.employeeId, payload.name || 'Employee', evidence);
      return;
    }
    holdRef.current = {
      employeeId: payload.employeeId,
      name: payload.name || 'Employee',
      startedAt,
      evidence,
    };
    setMessage(`Hi ${payload.name || 'there'} — hold still…`);
  }, [finishPunch, requiredHoldMs, say]);

  useEffect(() => {
    if (!active || requiredHoldMs <= 0) return undefined;
    const timer = setInterval(() => {
      const hold = holdRef.current;
      if (!hold || punchingRef.current) return;
      const elapsed = Date.now() - hold.startedAt;
      setHoldProgress(Math.min(1, elapsed / requiredHoldMs));
      if (elapsed >= requiredHoldMs) {
        finishPunch(hold.employeeId, hold.name, hold.evidence);
      } else {
        const remaining = Math.ceil((requiredHoldMs - elapsed) / 1000);
        setMessage(`Hi ${hold.name} — hold still ${remaining}s`);
      }
    }, 200);
    return () => clearInterval(timer);
  }, [active, finishPunch, requiredHoldMs]);

  if (!permission) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#2563eb" />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <Text style={styles.info}>Camera access is required for face attendance.</Text>
        <Pressable style={styles.btn} onPress={requestPermission}>
          <Text style={styles.btnText}>Allow camera</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <FaceCameraView
        style={StyleSheet.absoluteFill}
        active={active && profileCount > 0}
        mode="recognize"
        facePipeline={pipeline}
        paused={profileCount === 0}
        onRecognition={onRecognition}
      />
      {tone ? (
        <View pointerEvents="none" style={[styles.shade, tone === 'ok' ? styles.okShade : styles.badShade]}>
          <Text style={styles.shadeTitle}>{message}</Text>
          {success ? <Text style={styles.shadeDetail}>{success}</Text> : null}
        </View>
      ) : null}
      <View style={[styles.header, { top: Math.max(insets.top, 16) + 8 }]}>
        <Text style={styles.company}>{companyName}</Text>
        <Text style={styles.branch}>{branchName}</Text>
        <Text style={styles.hint}>
          {profileCount} faces registered
          {minRecognizeSeconds > 0 ? ` · hold ${minRecognizeSeconds}s to punch` : ''}
        </Text>
      </View>
      <View style={styles.footer}>
        {busy ? <ActivityIndicator color="#fff" size="large" /> : null}
        {!success && holdProgress > 0 && requiredHoldMs > 0 ? (
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${Math.round(holdProgress * 100)}%` }]} />
          </View>
        ) : null}
        {appUpdate ? <KioskUpdateNotice update={appUpdate} variant="banner" /> : null}
        {tone ? null : <Text style={styles.status}>{message}</Text>}
        {__DEV__ && timings ? <Text style={styles.hint}>{timings}</Text> : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  center: {
    flex: 1,
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#f8fafc',
  },
  header: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  company: { color: '#fff', fontSize: 22, fontWeight: '700' },
  branch: { color: '#cbd5e1', fontSize: 14, marginTop: 4 },
  hint: { color: '#94a3b8', fontSize: 12, marginTop: 8, textAlign: 'center' },
  footer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 20,
    backgroundColor: 'rgba(15,23,42,0.92)',
    alignItems: 'center',
    gap: 10,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  progressTrack: {
    width: '100%',
    height: 6,
    borderRadius: 999,
    backgroundColor: 'rgba(148,163,184,0.35)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
    backgroundColor: colors.brand,
  },
  status: { color: '#e2e8f0', textAlign: 'center', fontSize: 15 },
  shade: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  okShade: { backgroundColor: 'rgba(21, 128, 61, 0.82)' },
  badShade: { backgroundColor: 'rgba(153, 27, 27, 0.82)' },
  shadeTitle: {
    color: '#fff',
    fontSize: 40,
    fontWeight: '800',
    textAlign: 'center',
    letterSpacing: 0.3,
  },
  shadeDetail: {
    color: '#fff',
    fontSize: 22,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 16,
  },
  success: { color: '#86efac', textAlign: 'center', fontWeight: '600', fontSize: 15 },
  info: { textAlign: 'center', color: '#64748b', marginBottom: 12 },
  btn: {
    backgroundColor: '#2563eb',
    padding: 14,
    borderRadius: 10,
    alignItems: 'center',
  },
  btnText: { color: '#fff', fontWeight: '600' },
});
