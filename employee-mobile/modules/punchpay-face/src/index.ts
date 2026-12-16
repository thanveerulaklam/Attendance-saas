import { requireNativeModule, requireNativeView } from 'expo';
import { createElement, type ComponentType } from 'react';
import type { ViewProps } from 'react-native';

export type FaceRecognitionEvent = {
  type?: 'status' | 'match' | 'sample' | 'calibration' | 'diagnostic';
  message?: string;
  employeeId?: number;
  name?: string;
  similarity?: number;
  secondSimilarity?: number;
  margin?: number;
  outcome?: string;
  recognitionModel?: string;
  threshold?: number;
  matched?: boolean;
  step?: string;
  embedding?: number[];
  dimension?: number;
  detectionMs?: number;
  cropMs?: number;
  inferenceMs?: number;
  matchingMs?: number;
  totalMs?: number;
  faceCount?: number;
  landmarks?: string;
  cropName?: string;
  cropCount?: number;
  detector?: string;
  frameId?: number;
  score?: number;
  boxWidth?: number;
  boxHeight?: number;
  boxRatio?: number;
  fps?: number;
  rssMb?: number;
  nativeHeapMb?: number;
  cpuPercent?: number;
  thermalC?: number;
  residualPx?: number;
  noseFraction?: number;
  templateNoseFraction?: number;
  noseKind?: string;
  mouthEstimated?: boolean;
  quality?: string;
  cropJpeg?: string;
  frameWidth?: number;
  frameHeight?: number;
  brightness?: number;
  blur?: number;
  angleDeg?: number;
  centerOffsetX?: number;
  centerOffsetY?: number;
  overlayReady?: boolean;
  detectionAvgMs?: number;
  detectionP50Ms?: number;
  detectionP95Ms?: number;
  detectionP99Ms?: number;
  alignAvgMs?: number;
  alignP50Ms?: number;
  alignP95Ms?: number;
  alignP99Ms?: number;
  embedAvgMs?: number;
  embedP50Ms?: number;
  embedP95Ms?: number;
  embedP99Ms?: number;
  totalAvgMs?: number;
  totalP50Ms?: number;
  totalP95Ms?: number;
  totalP99Ms?: number;
  timingCount?: number;
  allFrames?: number;
  allFramesDetectionAvgMs?: number;
  allFramesTotalAvgMs?: number;
  completedFps?: number;
  rejectBreakdown?: string;
  yawProxy?: number;
  sfaceBench?: string;
  successCount?: number;
  rejectedCount?: number;
  transformReason?: string;
  rotationDegrees?: number;
  bufferWidth?: number;
  bufferHeight?: number;
  cropLeft?: number;
  cropTop?: number;
  cropWidth?: number;
  cropHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  detectorInput?: string;
  alignmentNote?: string;
  alignedProduced?: boolean;
  eyeDistancePx?: number;
  landmarkShiftPx?: number;
  coordinates?: string;
};

type NativeProps = ViewProps & {
  active?: boolean;
  mode?: 'recognize' | 'enroll' | 'calibrate' | 'diagnose';
  facePipeline?: 'mlkit_sface_v1' | 'yunet_sface_v2';
  paused?: boolean;
  enrollStep?: string;
  saveCrops?: boolean;
  benchmarkDetector?: 'mlkit' | 'yunet' | 'blazeface';
  benchmarkFlipOverlay?: boolean;
  onRecognition?: (event: { nativeEvent: FaceRecognitionEvent }) => void;
};

type FaceNativeModule = {
  setGallery(json: string): Promise<void>;
  speak(text: string): Promise<void>;
  getPerformanceStats(): Promise<Record<string, unknown>>;
  getDiagnosticDeviceInfo(): Promise<{
    manufacturer: string;
    model: string;
    androidVersion: string;
    sdkInt: number;
    supportedAbis: string;
    supported64BitAbis: string;
    cacheDir: string;
    cropDir: string;
    models: { name: string; bytes: number; runtime: string }[];
    mlKit: string;
    recognitionRuntime: string;
  }>;
  clearDiagnosticCrops(): Promise<boolean>;
};

let NativeView: ComponentType<NativeProps> | null = null;
let nativeModule: FaceNativeModule | null = null;

function getNativeView() {
  if (!NativeView) {
    NativeView = requireNativeView<NativeProps>('PunchPayFace');
  }
  return NativeView;
}

function getNativeModule() {
  if (!nativeModule) {
    nativeModule = requireNativeModule<FaceNativeModule>('PunchPayFace');
  }
  return nativeModule;
}

export function FaceCameraView(props: NativeProps) {
  return createElement(getNativeView(), props);
}

export function setFaceGallery(json: string) {
  return getNativeModule().setGallery(json);
}

export function speakAttendance(text: string) {
  return getNativeModule().speak(text);
}

export function getFacePerformanceStats() {
  return getNativeModule().getPerformanceStats();
}

export function getDiagnosticDeviceInfo() {
  return getNativeModule().getDiagnosticDeviceInfo();
}

export function clearDiagnosticCrops() {
  return getNativeModule().clearDiagnosticCrops();
}

export type FaceCameraComponent = ComponentType<NativeProps>;
