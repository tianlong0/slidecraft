import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export interface ReconstructedPalette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  accentAlt: string;
  border: string;
  gradientFrom: string;
  gradientTo: string;
}

export interface ReconstructedElementRaw {
  id: string;
  kind: 'image' | 'text';
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  opacity: number;
  src?: string;
  fit?: 'cover' | 'contain';
  radiusPx?: number;
  text?: string;
  fontSizePx?: number;
  bold?: boolean;
  colorHex?: string;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
}

export interface ReconstructedSlideResult {
  backgroundDataUrl: string;
  backgroundColor: string;
  isDark: boolean;
  palette: ReconstructedPalette;
  cleanTextRemovalSource?: 'gemini-i2i' | 'opencv-inpaint';
  elements: ReconstructedElementRaw[];
  stats: {
    rawOcrBoxes: number;
    mergedTextBlocks: number;
    graphicCount: number;
  elapsedMs: number;
    usedCleanBackdrop?: boolean;
    residualInpaintedBoxes?: number;
  };
}

export interface VisualFidelityZoneMetric {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ssim: number;
  deltaE: number;
  refMeanHex: string;
  candMeanHex: string;
}

export interface VisualFidelityResult {
  globalSsim: number;
  structuralSsim?: number;
  nonPhotoSsim?: number;
  photoRegionSsim?: number | null;
  edgeStructureScore?: number;
  paletteHarmonyScore?: number;
  compositeFidelity?: number;
  refBgHex?: string;
  candBgHex?: string;
  refBorderUniform?: boolean;
  globalDeltaE: number;
  headerSsim: number;
  footerSsim: number;
  contentSsim: number;
  partitions: VisualFidelityZoneMetric[];
  roiMetrics: VisualFidelityZoneMetric[];
  worstRegions: VisualFidelityZoneMetric[];
  elapsedMs: number;
}

export interface StoryboardGridCell {
  index: number;
  row: number;
  col: number;
  rawWidth: number;
  rawHeight: number;
  aspectRatio: number;
  aspectOk: boolean;
  isContentCell: boolean;
  isBlankSpacer?: boolean;
  dataUrl: string;
  vlmRefDataUrl?: string;
  chromeCleanedDataUrl?: string;
}

export interface StoryboardGridSliceResult {
  rows: number;
  cols: number;
  sheetWidth: number;
  sheetHeight: number;
  cellWidth: number;
  cellHeight: number;
  highResDirectReady: boolean;
  allAspectsOk: boolean;
  nonBlankCellCount?: number;
  cells: StoryboardGridCell[];
  compressedGridDataUrl?: string | null;
  headerStripDataUrl?: string | null;
  footerStripDataUrl?: string | null;
  chromePalette?: {
    isDark?: boolean;
    headerBgHex?: string;
    footerBgHex?: string;
    accentHex?: string;
    borderHex?: string;
    headerRuleColorHex?: string;
    footerRuleColorHex?: string | null;
    textPrimaryHex?: string;
    textMutedHex?: string;
    headerTextHex?: string;
    footerTextHex?: string;
    headerHeightPx?: number;
    footerHeightPx?: number;
    headerTextCenterY?: number;
    footerTextCenterY?: number;
    hasHeaderRule?: boolean;
    headerRuleY?: number | null;
    hasFooterRule?: boolean;
    footerRuleY?: number | null;
    hasLeftMonogramPipe?: boolean;
    progressBarStyle?: 'wide-inline' | 'center-compact' | 'none';
    progressBarSpan?: { x: number; w: number; h: number } | null;
    progressFillHex?: string | null;
    progressTrackHex?: string | null;
    estimatedHeaderFontPx?: number;
  };
  extractedIsDark?: boolean | null;
  extractedPalette?: ReconstructedPalette | null;
  elapsedMs: number;
}

export interface ParsedPptxSlide {
  index: number;
  title: string;
  bullets: string[];
  tables: Array<{ headers: string[]; rows: string[][] }>;
  charts: Array<{
    type: 'bar' | 'line' | 'area' | 'pie' | 'doughnut';
    title?: string;
    labels: string[];
    series: Array<{ name: string; values: number[] }>;
  }>;
  images: string[];
  notes: string;
}

interface PendingReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface GlobalWorkerState {
  proc: ChildProcessWithoutNullStreams | null;
  mtimeMs: number;
  pending: Map<string, PendingReq>;
  seq: number;
}

const g = globalThis as typeof globalThis & { __slidecraftPyWorker?: GlobalWorkerState };
if (!g.__slidecraftPyWorker) {
  g.__slidecraftPyWorker = {
    proc: null,
    mtimeMs: 0,
    pending: new Map<string, PendingReq>(),
    seq: 0,
  };
}
const workerState = g.__slidecraftPyWorker;

function findExecutableInPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return name;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

export function resolvePythonExecutable(): string {
  const configured = process.env.PYTHON_EXECUTABLE?.trim();
  if (configured) return configured;

  const isWin = process.platform === 'win32';
  const venvCandidates = isWin
    ? [path.join(process.cwd(), '.venv', 'Scripts', 'python.exe')]
    : [
        path.join(process.cwd(), '.venv', 'bin', 'python'),
        path.join(process.cwd(), '.venv', 'bin', 'python3'),
      ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  if (isWin) return 'python';
  return findExecutableInPath(['python3', 'python']) ?? 'python3';
}

function ensureWorker(): ChildProcessWithoutNullStreams {
  const pyDir = path.join(process.cwd(), 'python');
  const workerPath = path.join(pyDir, 'worker.py');
  let curMtime = 0;
  // Track mtimes of worker.py AND imported helper modules so dev-server edits to photo_locate.py / asset_sheet.py
  // automatically recycle the persistent Python worker without requiring a manual server restart!
  for (const modName of ['worker.py', 'raw_perception.py', 'photo_locate.py', 'asset_sheet.py', 'visual_plan_ops.py', 'layout_detector.py']) {
    try {
      const m = fs.statSync(path.join(pyDir, modName)).mtimeMs;
      if (m > curMtime) curMtime = m;
    } catch {
      // ignore missing optional helper
    }
  }

  if (
    workerState.proc &&
    !workerState.proc.killed &&
    workerState.proc.exitCode === null &&
    curMtime === workerState.mtimeMs
  ) {
    return workerState.proc;
  }

  if (workerState.proc && !workerState.proc.killed) {
    workerState.proc.kill();
    workerState.proc = null;
  }

  const pythonCmd = resolvePythonExecutable();

  const proc = spawn(pythonCmd, ['-u', workerPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as {
        id?: string;
        ok?: boolean;
        result?: unknown;
        error?: string;
      };
      if (!msg.id) return;
      const pending = workerState.pending.get(msg.id);
      if (!pending) return;
      workerState.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || 'Python worker error'));
      }
    } catch {
      // ignore non-JSON line
    }
  });

  proc.stderr.on('data', () => {
    // RapidOCR logs to stderr; drain continuously so pipe never stalls
  });

  proc.on('error', (err) => {
    if (workerState.proc === proc) {
      workerState.proc = null;
    }
    for (const [id, pending] of workerState.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Failed to launch Python worker (${pythonCmd}): ${err.message}`));
      workerState.pending.delete(id);
    }
  });

  proc.on('exit', () => {
    // Ignore delayed exit events from a superseded worker killed during hot-reload
    if (workerState.proc !== proc) {
      return;
    }
    workerState.proc = null;
    for (const [id, pending] of workerState.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Python worker exited unexpectedly'));
      workerState.pending.delete(id);
    }
  });

  workerState.proc = proc;
  workerState.mtimeMs = curMtime;
  return proc;
}

async function callPythonWorker<T>(
  cmd: string,
  params: Record<string, unknown>,
  timeoutMs = 90000,
): Promise<T> {
  const proc = ensureWorker();
  const id = `py_${++workerState.seq}_${Date.now()}`;

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      workerState.pending.delete(id);
      reject(new Error(`Python 任务超时 (${cmd})`));
    }, timeoutMs);

    workerState.pending.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
      timer,
    });

    const payload = JSON.stringify({ id, cmd, params }) + '\n';
    proc.stdin.write(payload, 'utf-8');
  });
}

export async function reconstructImageViaPython(
  imageBase64: string,
  options?: {
    extractGraphics?: boolean;
    cleanImageBase64?: string;
    stripMarginChrome?: boolean;
  },
): Promise<ReconstructedSlideResult> {
  return callPythonWorker<ReconstructedSlideResult>(
    'reconstruct_image',
    {
      imageBase64,
      extractGraphics: options?.extractGraphics ?? true,
      ...(options?.cleanImageBase64 ? { cleanImageBase64: options.cleanImageBase64 } : {}),
      stripMarginChrome: options?.stripMarginChrome ?? false,
    },
    90000,
  );
}

export async function renderPdfPagesViaPython(
  pdfBase64: string,
  options?: { maxPages?: number },
): Promise<{
  totalPages: number;
  processedPages: number;
  pages: string[];
}> {
  return callPythonWorker(
    'render_pdf_pages',
    {
      pdfBase64,
      maxPages: options?.maxPages ?? 15,
    },
    90000,
  );
}

export async function reconstructPdfViaPython(
  pdfBase64: string,
  options?: { maxPages?: number; extractGraphics?: boolean; stripMarginChrome?: boolean },
): Promise<{
  totalPages: number;
  processedPages: number;
  slides: ReconstructedSlideResult[];
  originalPreviews?: string[];
}> {
  return callPythonWorker(
    'reconstruct_pdf',
    {
      pdfBase64,
      maxPages: options?.maxPages ?? 15,
      extractGraphics: options?.extractGraphics ?? true,
      stripMarginChrome: options?.stripMarginChrome ?? false,
    },
    180000,
  );
}

export async function parsePptxViaPython(
  pptxBase64: string,
): Promise<{ slideCount: number; slides: ParsedPptxSlide[] }> {
  return callPythonWorker('parse_pptx', { pptxBase64 }, 60000);
}

export async function fillNativeTemplateViaPython(
  templatePptxBase64: string,
  deckSpec: unknown,
): Promise<{ pptxBase64: string; slideCount: number }> {
  return callPythonWorker(
    'fill_native_template',
    { templatePptxBase64, deckSpec },
    90000,
  );
}

export interface AlphaVerificationResult {
  dataUrl: string;
  wasTrueTransparent: boolean;
  fixedViaFallback: boolean;
  detectedCheckerboard: boolean;
  minAlpha: number;
  maxAlpha: number;
  transparentBorderRatio: number;
  newTransparentBorderRatio?: number;
}

export async function verifyAndFixAlphaViaPython(
  imageBase64: string,
): Promise<AlphaVerificationResult> {
  return callPythonWorker<AlphaVerificationResult>(
    'verify_and_fix_alpha',
    { imageBase64 },
    35000,
  );
}

export async function computeVisualFidelityViaPython(params: {
  referenceBase64: string;
  candidateBase64: string;
  rois?: Array<{ id: string; x: number; y: number; w: number; h: number }>;
  photoMasks?: Array<{ x: number; y: number; w: number; h: number }>;
  attachedPhotoMasks?: Array<{ x: number; y: number; w: number; h: number }>;
  photoSwapped?: boolean;
}): Promise<VisualFidelityResult> {
  return callPythonWorker<VisualFidelityResult>(
    'compute_visual_fidelity',
    {
      referenceBase64: params.referenceBase64,
      candidateBase64: params.candidateBase64,
      rois: params.rois || [],
      ...(params.photoMasks ? { photoMasks: params.photoMasks } : {}),
      ...(params.attachedPhotoMasks ? { attachedPhotoMasks: params.attachedPhotoMasks } : {}),
      ...(typeof params.photoSwapped === 'boolean' ? { photoSwapped: params.photoSwapped } : {}),
    },
    45000,
  );
}

export async function sliceStoryboardGridViaPython(params: {
  imageBase64: string;
  rows?: number;
  cols?: number;
  activeCells?: number;
  eraseChromeOnContent?: boolean;
  contentTopPct?: number;
  contentBottomPct?: number;
}): Promise<StoryboardGridSliceResult> {
  return callPythonWorker<StoryboardGridSliceResult>(
    'slice_storyboard_grid',
    {
      imageBase64: params.imageBase64,
      rows: params.rows ?? 3,
      cols: params.cols ?? 3,
      ...(typeof params.activeCells === 'number' ? { activeCells: params.activeCells } : {}),
      eraseChromeOnContent: params.eraseChromeOnContent ?? true,
      contentTopPct: params.contentTopPct ?? 0.075,
      contentBottomPct: params.contentBottomPct ?? 0.068,
    },
    90000,
  );
}

export interface BackdropZoneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BackdropZoneMetric extends BackdropZoneRect {
  row?: number;
  col?: number;
  meanLum: number;
  lumStd: number;
  p10Lum: number;
  p90Lum: number;
  textureVar: number;
  dominantHex: string;
  isCalm: boolean;
  contrastFriendlyFor?: 'light-text' | 'dark-text' | 'mixed';
}

export interface BackdropBoxContrastAnalysis {
  id: string;
  meanLum: number;
  lumStd: number;
  p10Lum: number;
  p90Lum: number;
  textureVar: number;
  dominantHex: string;
  isCalm: boolean;
  contrastRatio: number;
  needsDarkScrim: boolean;
  needsLightScrim: boolean;
  suggestedTextHex: string;
}

export interface BackdropZoneScanResult {
  overallMeanLum: number;
  isDarkBackdrop: boolean;
  bestTypographyZone: 'left' | 'right' | 'top' | 'bottom' | 'center';
  recommendedSafeRect: BackdropZoneRect;
  regions: Record<'left' | 'right' | 'top' | 'bottom' | 'center', BackdropZoneMetric>;
  zones: BackdropZoneMetric[];
  boxAnalyses: BackdropBoxContrastAnalysis[];
  elapsedMs: number;
}

export interface DifferenceMatteResult {
  dataUrl: string;
  method: 'difference-matting' | 'high-contrast-solid-fallback';
  violationRatio: number;
  transparentBorderRatio: number;
  fgCoverageRatio: number;
  elapsedMs: number;
}

export async function analyzeBackdropZonesViaPython(params: {
  imageBase64: string;
  isDarkTheme?: boolean;
  gridCols?: number;
  gridRows?: number;
  boxes?: Array<{
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    textColorHex?: string;
  }>;
}): Promise<BackdropZoneScanResult> {
  return callPythonWorker<BackdropZoneScanResult>(
    'analyze_backdrop_zones',
    {
      imageBase64: params.imageBase64,
      ...(params.isDarkTheme !== undefined ? { isDarkTheme: params.isDarkTheme } : {}),
      ...(params.gridCols !== undefined ? { gridCols: params.gridCols } : {}),
      ...(params.gridRows !== undefined ? { gridRows: params.gridRows } : {}),
      ...(params.boxes ? { boxes: params.boxes } : {}),
    },
    35000,
  );
}

export interface CalibratedBackdropScrimSpec {
  fillType?: 'linear' | 'radial';
  direction: 'left' | 'right' | 'top' | 'bottom' | 'radial';
  x: number;
  y: number;
  w: number;
  h: number;
  angleDeg: number;
  centerX?: number;
  centerY?: number;
  colorHex: string;
  isDarkScrim: boolean;
  stops: Array<{ pos: number; colorHex: string; alpha: number }>;
}

export interface BackdropScrimCalibrationResult {
  mode: 'reference-exact' | 'reference-envelope';
  hasScrim: boolean;
  samePhotoScore: number;
  rmseBefore: number;
  rmseAfter: number;
  bakedInPhotoTextIds: string[];
  scrim?: CalibratedBackdropScrimSpec;
  scrims?: CalibratedBackdropScrimSpec[];
  elapsedMs: number;
}

export async function calibrateBackdropScrimViaPython(params: {
  referenceBase64: string;
  backdropBase64: string;
  textBoxes?: Array<{ id: string; x: number; y: number; w: number; h: number; textColorHex?: string }>;
  isDarkTheme?: boolean;
  fallbackColorHex?: string;
}): Promise<BackdropScrimCalibrationResult> {
  return callPythonWorker<BackdropScrimCalibrationResult>(
    'calibrate_backdrop_scrim',
    {
      referenceBase64: params.referenceBase64,
      backdropBase64: params.backdropBase64,
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
      ...(params.isDarkTheme !== undefined ? { isDarkTheme: params.isDarkTheme } : {}),
      ...(params.fallbackColorHex ? { fallbackColorHex: params.fallbackColorHex } : {}),
    },
    30000,
  );
}

export async function differenceMatteRgbaViaPython(params: {
  whiteBgBase64: string;
  blackBgBase64: string;
}): Promise<DifferenceMatteResult> {
  return callPythonWorker<DifferenceMatteResult>(
    'difference_matte_rgba',
    {
      whiteBgBase64: params.whiteBgBase64,
      blackBgBase64: params.blackBgBase64,
    },
    45000,
  );
}

export interface NormalizedWebImageResult {
  dataUrl: string;
  width: number;
  height: number;
  aspectRatio: number;
  aestheticScore?: number;
  atmosphericDusk?: boolean;
  ocrSnippets?: string[];
  elapsedMs: number;
}

export async function normalizeWebImageViaPython(params: {
  imageBase64: string;
  maxEdge?: number;
  minEdge?: number;
  quality?: number;
  preserveAlpha?: boolean;
  harmonizeTheme?: 'none' | 'dark' | 'light';
  surfaceHex?: string;
  rejectTextBanners?: boolean;
}): Promise<NormalizedWebImageResult> {
  return callPythonWorker<NormalizedWebImageResult>(
    'normalize_web_image',
    {
      imageBase64: params.imageBase64,
      ...(params.maxEdge !== undefined ? { maxEdge: params.maxEdge } : {}),
      ...(params.minEdge !== undefined ? { minEdge: params.minEdge } : {}),
      ...(params.quality !== undefined ? { quality: params.quality } : {}),
      ...(params.preserveAlpha !== undefined ? { preserveAlpha: params.preserveAlpha } : {}),
      ...(params.harmonizeTheme !== undefined ? { harmonizeTheme: params.harmonizeTheme } : {}),
      ...(params.surfaceHex !== undefined ? { surfaceHex: params.surfaceHex } : {}),
      ...(params.rejectTextBanners ? { rejectTextBanners: true } : {}),
    },
    35000,
  );
}

export interface GridLayoutDetectionResult {
  layout: 'single' | '2x1' | '3x1' | '2x2' | '3x2' | '3x3';
  rows: number;
  cols: number;
  scores: { s2H: number; s2V: number; s3H: number; s3V: number };
  elapsedMs: number;
}

export async function detectGridLayoutViaPython(
  imageBase64: string,
): Promise<GridLayoutDetectionResult> {
  return callPythonWorker<GridLayoutDetectionResult>(
    'detect_grid_layout',
    { imageBase64 },
    15000,
  );
}

export interface AlignWebPhotoResult {
  placementMode: 'side-panel' | 'full-bleed' | 'panel';
  box?: { x: number; y: number; w: number; h: number };
  cropRect: { left: number; top: number; right: number; bottom: number } | null;
  ncc: number;
  baseNcc?: number;
  fullBleedNcc?: number;
  matteSideStd?: number;
  visualSideStd?: number;
  elapsedMs: number;
}

export async function alignWebPhotoToReferenceViaPython(params: {
  referenceBase64: string;
  webPhotoBase64: string;
  mode: 'hero' | 'panel';
  panelBox?: { x: number; y: number; w: number; h: number };
  compositionType?: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  bottomBandY?: number;
}): Promise<AlignWebPhotoResult> {
  return callPythonWorker<AlignWebPhotoResult>(
    'align_web_photo_to_reference',
    {
      referenceBase64: params.referenceBase64,
      webPhotoBase64: params.webPhotoBase64,
      mode: params.mode,
      ...(params.panelBox ? { panelBox: params.panelBox } : {}),
      ...(params.compositionType ? { compositionType: params.compositionType } : {}),
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
      ...(typeof params.bottomBandY === 'number' ? { bottomBandY: params.bottomBandY } : {}),
    },
    20000,
  );
}

export interface LocatedPhotoEdge {
  mode: 'canvas' | 'hard' | 'feather';
  widthPx?: number;
  colorHex?: string;
}

export interface LocatePhotoInReferenceResult {
  ok: boolean;
  reason?: string;
  box?: { x: number; y: number; w: number; h: number };
  cropRect?: { left: number; top: number; right: number; bottom: number };
  /** Visible photo box area / canvas area */
  coverage?: number;
  /** Full projected photo extent (clipped to canvas) area / canvas area */
  projectedCoverage?: number;
  outsideContradiction?: number;
  edges?: Partial<Record<'left' | 'top' | 'right' | 'bottom', LocatedPhotoEdge>>;
  radiusPx?: number;
  surroundHex?: string | null;
  /** Large edge-anchored visual bands no rebuilt element explains -> native gradient rectangles */
  bands?: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    angleDeg: number;
    stops: Array<{ pos: number; colorHex: string }>;
  }>;
  inliers?: number;
  scale?: number;
  rotationDeg?: number;
  /** Sides trimmed so text baked into the photo (watermark / credit caption) that the reference does not show is
   * cropped out of view, e.g. ["bottom:走遍世界博物馆"] */
  trimmedForPhotoText?: string[];
  /** RGBA PNG of the ORIGINAL photo with its flattened flat-colour background keyed out (sticker / clip-art whose
   * transparency was flattened onto navy/white); present only when the reference does not show that colour. */
  cutoutDataUrl?: string;
  keyedFlatHex?: string;
  /** Seamlessly edge-padded real web photo when full-bleed snapping uncovered mild AI outpainting past the photo edge. */
  paddedDataUrl?: string;
  /** Distinct inset regions inside this photo that contradict the web photo (e.g. a secondary inset photo on top). */
  insetRegions?: Array<{ x: number; y: number; w: number; h: number }>;
  elapsedMs: number;
}

/** SIFT/RANSAC localisation of a real web photo inside the storyboard reference (where + crop + edge treatment). */
export async function locatePhotoInReferenceViaPython(params: {
  referenceBase64: string;
  webPhotoBase64: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  occupiedBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  roiHint?: { x: number; y: number; w: number; h: number };
}): Promise<LocatePhotoInReferenceResult> {
  return callPythonWorker<LocatePhotoInReferenceResult>(
    'locate_photo_in_reference',
    {
      referenceBase64: params.referenceBase64,
      webPhotoBase64: params.webPhotoBase64,
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
      ...(params.occupiedBoxes ? { occupiedBoxes: params.occupiedBoxes } : {}),
      ...(params.roiHint ? { roiHint: params.roiHint } : {}),
    },
    25000,
  );
}

export interface UnresolvedBitmapRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  area: number;
  edgeTouchCount: number;
  meanStd: number;
  meanGrad: number;
  isLikelyCutout: boolean;
}

export interface DetectUnresolvedBitmapRegionsResult {
  hasUnresolvedBitmaps: boolean;
  hasFullBleedHero: boolean;
  regions: UnresolvedBitmapRegion[];
  elapsedMs: number;
}

export interface PlannedAssetRegionInput {
  id?: string;
  kind?: 'real-photo' | 'illustration-cutout' | 'small-icon' | 'scene-panel';
  keepSlotFrame?: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  repeatedInstances?: Array<{ x: number; y: number; w: number; h: number }>;
}

export interface InnerBoardBoxInput {
  x: number;
  y: number;
  w: number;
  h: number;
  fillHex?: string;
}

export async function detectUnresolvedBitmapRegionsViaPython(params: {
  imageBase64: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  cardBoxes?: Array<{ x: number; y: number; w: number; h: number; enclosedTextCount?: number; hasGroundedText?: boolean }>;
  placedPhotoBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  insetRegions?: Array<{ x: number; y: number; w: number; h: number }>;
  stripChrome?: boolean;
  allowSmallIcons?: boolean;
  plannedRegions?: PlannedAssetRegionInput[];
  innerBoardBox?: InnerBoardBoxInput;
  hasCleanFramePlate?: boolean;
  vlmAuthoritative?: boolean;
}): Promise<DetectUnresolvedBitmapRegionsResult> {
  return callPythonWorker<DetectUnresolvedBitmapRegionsResult>(
    'detect_unresolved_bitmap_regions',
    {
      imageBase64: params.imageBase64,
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
      ...(params.cardBoxes ? { cardBoxes: params.cardBoxes } : {}),
      ...(params.placedPhotoBoxes ? { placedPhotoBoxes: params.placedPhotoBoxes } : {}),
      ...(params.insetRegions ? { insetRegions: params.insetRegions } : {}),
      stripChrome: params.stripChrome ?? false,
      allowSmallIcons: params.allowSmallIcons ?? false,
      ...(params.plannedRegions ? { plannedRegions: params.plannedRegions } : {}),
      ...(params.innerBoardBox ? { innerBoardBox: params.innerBoardBox } : {}),
      hasCleanFramePlate: params.hasCleanFramePlate ?? false,
      vlmAuthoritative: params.vlmAuthoritative ?? false,
    },
    20000,
  );
}

export interface MatchedSheetBitmapAsset {
  tileIndex: number;
  dataUrl: string;
  isCutout: boolean;
  sheetBox: { x: number; y: number; w: number; h: number };
  cutoutBandBounds?: Array<{ y0: number; y1: number; leftX: number; rightX: number }>;
  matchedPlanId?: string;
  repeatedInstances?: Array<{ x: number; y: number; w: number; h: number }>;
  box: { x: number; y: number; w: number; h: number };
  cropRect: { left: number; top: number; right: number; bottom: number };
  edges: Partial<Record<'left' | 'top' | 'right' | 'bottom', LocatedPhotoEdge>>;
  radiusPx: number;
  surroundHex?: string | null;
  matchMethod: 'sift' | 'multiscale-template';
  score: number;
}

export interface SegmentAndMatchAssetSheetResult {
  ok: boolean;
  reason?: string;
  tileCount: number;
  matchedCount?: number;
  assets: MatchedSheetBitmapAsset[];
  elapsedMs: number;
}

export async function segmentAndMatchAssetSheetViaPython(params: {
  sheetBase64: string;
  referenceBase64: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  occupiedBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  placedBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  unresolvedRegions?: Array<{ x: number; y: number; w: number; h: number }>;
  insetRegions?: Array<{ x: number; y: number; w: number; h: number }>;
  allowSmallIcons?: boolean;
  plannedRegions?: PlannedAssetRegionInput[];
}): Promise<SegmentAndMatchAssetSheetResult> {
  return callPythonWorker<SegmentAndMatchAssetSheetResult>(
    'segment_and_match_asset_sheet',
    {
      sheetBase64: params.sheetBase64,
      referenceBase64: params.referenceBase64,
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
      ...(params.occupiedBoxes ? { occupiedBoxes: params.occupiedBoxes } : {}),
      ...(params.placedBoxes ? { placedBoxes: params.placedBoxes } : {}),
      ...(params.unresolvedRegions ? { unresolvedRegions: params.unresolvedRegions } : {}),
      ...(params.insetRegions !== undefined ? { insetRegions: params.insetRegions } : {}),
      allowSmallIcons: params.allowSmallIcons ?? false,
      ...(params.plannedRegions ? { plannedRegions: params.plannedRegions } : {}),
    },
    35000,
  );
}

export interface AlignCleanPlateResult {
  aligned: boolean;
  dataUrl?: string;
  dx: number;
  dy: number;
  origMae?: number;
  alignedMae?: number;
  width?: number;
  height?: number;
  elapsedMs: number;
}

export async function alignCleanPlateToReferenceViaPython(params: {
  referenceBase64: string;
  cleanPlateBase64: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
}): Promise<AlignCleanPlateResult> {
  return callPythonWorker<AlignCleanPlateResult>(
    'align_clean_plate_to_reference',
    {
      referenceBase64: params.referenceBase64,
      cleanPlateBase64: params.cleanPlateBase64,
      ...(params.textBoxes ? { textBoxes: params.textBoxes } : {}),
    },
    25000,
  );
}

export interface SomPlanningOverlayResult {
  dataUrl: string;
  textIndex: Array<{ tag: string; id: string; text: string; x: number; y: number; w: number; h: number }>;
  boxIndex?: Array<{ tag: string; id: string; x: number; y: number; w: number; h: number; fillHex?: string }>;
  panelIndex?: Array<{ tag: string; id: string; kind: string; x: number; y: number; w: number; h: number }>;
  elapsedMs: number;
}

export async function renderSomPlanningOverlayViaPython(params: {
  imageBase64: string;
  textAnchors?: Array<{ id?: string; text?: string; x: number; y: number; w: number; h: number }>;
  cardBoxes?: Array<{ id?: string; x: number; y: number; w: number; h: number; fillHex?: string }>;
  visualPanels?: Array<{ id?: string; kind?: string; x: number; y: number; w: number; h: number }>;
}): Promise<SomPlanningOverlayResult> {
  return callPythonWorker<SomPlanningOverlayResult>(
    'render_som_planning_overlay',
    {
      imageBase64: params.imageBase64,
      textAnchors: params.textAnchors || [],
      ...(params.cardBoxes && params.cardBoxes.length > 0 ? { cardBoxes: params.cardBoxes } : {}),
      ...(params.visualPanels && params.visualPanels.length > 0 ? { visualPanels: params.visualPanels } : {}),
    },
    18000,
  );
}

export interface VerifyCleanPlateResidualTextResult {
  dataUrl: string;
  residualBeforeCount: number;
  residualAfterCount: number;
  scrubbed: boolean;
  width?: number;
  height?: number;
  elapsedMs: number;
}

export async function verifyCleanPlateResidualTextViaPython(params: {
  cleanPlateBase64: string;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
}): Promise<VerifyCleanPlateResidualTextResult> {
  return callPythonWorker<VerifyCleanPlateResidualTextResult>(
    'verify_clean_plate_residual_text',
    {
      cleanPlateBase64: params.cleanPlateBase64,
      textBoxes: params.textBoxes || [],
    },
    25000,
  );
}

export interface OutlinedTextStyleResult {
  fillHex: string;
  strokeHex: string;
  strokeWidthPx: number;
  hasHardShadow: boolean;
  shadowHex: string;
  shadowOffsetPx: number;
  elapsedMs: number;
}

export async function measureOutlinedTextStyleViaPython(params: {
  imageBase64: string;
  box: { x: number; y: number; w: number; h: number };
}): Promise<OutlinedTextStyleResult> {
  return callPythonWorker<OutlinedTextStyleResult>(
    'measure_outlined_text_style',
    {
      imageBase64: params.imageBase64,
      box: params.box,
    },
    15000,
  );
}

export interface TexturedFrameInnerBoardResult {
  found: boolean;
  innerBoardBox?: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillHex: string;
    borderHex: string;
    borderWidthPx: number;
  };
  topPerimeterHex?: string;
  isInnerBoardDark?: boolean;
  topPlaqueBox?: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillHex: string;
    borderHex: string;
  };
  outerMeanGrad?: number;
  outerColorDist?: number;
  boardCoverage?: number;
  elapsedMs: number;
}

export async function detectTexturedFrameInnerBoardViaPython(
  imageBase64: string,
): Promise<TexturedFrameInnerBoardResult> {
  return callPythonWorker<TexturedFrameInnerBoardResult>(
    'detect_textured_frame_inner_board',
    { imageBase64 },
    15000,
  );
}

export interface PlannedVectorSpecInput {
  id: string;
  kind: 'card' | 'pill' | 'grid' | 'polyline' | 'line';
  approxBox: { x: number; y: number; w: number; h: number };
  rows?: number;
  cols?: number;
  colorHint?: string;
  hasOutline?: boolean;
}

export interface MeasuredPlannedVector {
  id: string;
  kind: 'card' | 'pill' | 'grid' | 'polyline' | 'line';
  x: number;
  y: number;
  w: number;
  h: number;
  fillHex?: string;
  borderHex?: string;
  outerBorderHex?: string;
  borderWidthPx?: number;
  radiusPx?: number;
  rows?: number;
  cols?: number;
  cellFillHex?: string;
  points?: Array<{ x: number; y: number }>;
  outlineHex?: string;
  outlineWidthPx?: number;
  lineDirection?: 'horizontal' | 'vertical';
}

export async function measurePlannedRoiVectorsViaPython(params: {
  imageBase64: string;
  vectorSpecs: PlannedVectorSpecInput[];
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
}): Promise<{ vectors: MeasuredPlannedVector[]; elapsedMs: number }> {
  return callPythonWorker<{ vectors: MeasuredPlannedVector[]; elapsedMs: number }>(
    'measure_planned_roi_vectors',
    {
      imageBase64: params.imageBase64,
      vectorSpecs: params.vectorSpecs,
      textBoxes: params.textBoxes || [],
    },
    20000,
  );
}

export interface SnappedPlannedAssetBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  snapped: boolean;
  edgeDriftPx: number;
  radiusPx?: number;
  borderHex?: string;
  borderWidthPx?: number;
  repeatedInstances?: Array<{ x: number; y: number; w: number; h: number }>;
}

export async function snapPlannedAssetBoxesViaPython(params: {
  imageBase64: string;
  plannedAssets: Array<{
    id: string;
    kind?: 'real-photo' | 'illustration-cutout' | 'small-icon' | 'scene-panel';
    keepSlotFrame?: boolean;
    approxBox: { x: number; y: number; w: number; h: number };
    repeatedInstances?: Array<{ x: number; y: number; w: number; h: number }>;
  }>;
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
  innerBoardBox?: { x: number; y: number; w: number; h: number };
}): Promise<{ snappedAssets: SnappedPlannedAssetBox[]; elapsedMs: number }> {
  return callPythonWorker<{ snappedAssets: SnappedPlannedAssetBox[]; elapsedMs: number }>(
    'snap_planned_asset_boxes',
    {
      imageBase64: params.imageBase64,
      plannedAssets: params.plannedAssets,
      textBoxes: params.textBoxes || [],
      ...(params.innerBoardBox ? { innerBoardBox: params.innerBoardBox } : {}),
    },
    18000,
  );
}

export interface PhotoContactSheetResult {
  dataUrl: string;
  width: number;
  height: number;
  tileCount: number;
  slotMap: Array<{ slot: number; originalIndex: number }>;
  elapsedMs: number;
}

export async function buildPhotoContactSheetViaPython(params: {
  images: string[];
  cols?: number;
  rows?: number;
  tileW?: number;
  tileH?: number;
  quality?: number;
}): Promise<PhotoContactSheetResult> {
  return callPythonWorker<PhotoContactSheetResult>(
    'build_photo_contact_sheet',
    {
      images: params.images,
      cols: params.cols ?? 3,
      rows: params.rows ?? 2,
      tileW: params.tileW ?? 640,
      tileH: params.tileH ?? 400,
      quality: params.quality ?? 88,
    },
    15000,
  );
}

export interface VisualDoctorDiffBox {
  tag: string;
  x: number;
  y: number;
  w: number;
  h: number;
  severity: number;
}

export interface VisualDoctorDiffResult {
  ref1280DataUrl: string;
  cand1280DataUrl: string;
  diffHighlightDataUrl: string;
  diffBoxes: VisualDoctorDiffBox[];
  width: number;
  height: number;
  elapsedMs: number;
}

export async function renderVisualDoctorDiffViaPython(params: {
  referenceBase64: string;
  candidateBase64: string;
  worstRegions?: Array<{ x: number; y: number; w: number; h: number; deltaE?: number }>;
  maxWidth?: number;
}): Promise<VisualDoctorDiffResult> {
  return callPythonWorker<VisualDoctorDiffResult>(
    'render_visual_doctor_diff',
    {
      referenceBase64: params.referenceBase64,
      candidateBase64: params.candidateBase64,
      ...(params.worstRegions && params.worstRegions.length > 0 ? { worstRegions: params.worstRegions } : {}),
      maxWidth: params.maxWidth ?? 1280,
    },
    18000,
  );
}

export interface RawOcrTextBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  inkX: number;
  inkY: number;
  inkW: number;
  inkH: number;
  text: string;
  score: number;
  inkHex: string;
  localBgHex: string;
  strokeRatio: number;
  strokeWidthPx: number;
  fontSizePx: number;
  lineHeightEst: number;
  isVertical?: boolean;
  textStroke?: { colorHex: string; widthPx: number } | null;
}

export interface RawLayoutRegion {
  id: string;
  label: string;
  rawLabel?: string;
  score: number;
  x: number;
  y: number;
  w: number;
  h: number;
  readingOrder?: number;
  polygon?: Array<[number, number]>;
  maskFillRatio?: number;
}

export interface RawSlideCanvasPalette {
  dominantBgHex: string;
  isDarkEstimate: boolean;
  interiorMeanLuma: number;
  edgeMeanLuma: number;
  interiorMedianHex: string;
  edgeMedianHex: string;
  hasTexturedPerimeterEstimate: boolean;
}

export interface RawSlidePerceptionResult {
  width: number;
  height: number;
  ocrBoxes: RawOcrTextBox[];
  layoutRegions: RawLayoutRegion[];
  softHeroCandidates?: Array<{
    id?: string;
    x: number;
    y: number;
    w: number;
    h: number;
    score?: number;
    label?: string;
  }>;
  somOverlayDataUrl: string;
  canvasPalette: RawSlideCanvasPalette;
  dominantBgHex: string;
  isDarkEstimate: boolean;
  layoutModel?: string;
  elapsedMs: number;
}

export type VlmRoiKind =
  | 'card'
  | 'banner'
  | 'pill'
  | 'chevron'
  | 'line'
  | 'dashed-line'
  | 'arrow-line'
  | 'panel'
  | 'frame'
  | 'frame-board'
  | 'ellipse'
  | 'circle'
  | 'right-arrow'
  | 'triangle'
  | 'diamond'
  | 'hexagon'
  | 'star'
  | 'donut'
  | 'callout'
  | 'tab-block'
  | 'parallelogram'
  | 'trapezoid'
  | 'star4'
  | 'arc'
  | 'snip2SameRect'
  | 'connector'
  | 'svg-icon';

export interface VlmRoiSpec {
  id: string;
  kind: VlmRoiKind;
  x: number;
  y: number;
  w: number;
  h: number;
  colorHint?: string;
  isGradient?: boolean;
  hollow?: boolean;
  bleedMode?: string;
}

export interface VlmRoiMeasureRequest {
  imageBase64: string;
  rois: VlmRoiSpec[];
  textBoxes?: Array<{ x: number; y: number; w: number; h: number }>;
}

export interface MeasuredVlmRoi {
  id: string;
  kind: VlmRoiKind;
  x: number;
  y: number;
  w: number;
  h: number;
  fillHex: string;
  fillAlpha: number;
  borderHex: string;
  borderWidthPx: number;
  radiusPx: number;
  cornerRadii?: [number, number, number, number];
  foregroundIconHex?: string;
  dashStyle?: 'solid' | 'dash';
  lineDirection?: 'horizontal' | 'vertical';
  snapped?: boolean;
  innerBoardBox?: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillHex: string;
  };
}

export interface VlmRoiMeasureResult {
  rois: MeasuredVlmRoi[];
  elapsedMs: number;
}

export interface StitchPagesGridResult {
  dataUrl: string;
  rows: number;
  cols: number;
  width: number;
  height: number;
  pageCount: number;
}

export async function stitchPagesGridViaPython(params: {
  images: string[];
  cellWidth?: number;
  cellHeight?: number;
  gutterPx?: number;
}): Promise<StitchPagesGridResult> {
  return callPythonWorker<StitchPagesGridResult>(
    'stitch_pages_grid',
    {
      images: params.images,
      ...(typeof params.cellWidth === 'number' ? { cellWidth: params.cellWidth } : {}),
      ...(typeof params.cellHeight === 'number' ? { cellHeight: params.cellHeight } : {}),
      ...(typeof params.gutterPx === 'number' ? { gutterPx: params.gutterPx } : {}),
    },
    20000,
  );
}

export async function extractRawPerceptionViaPython(params: {
  imageBase64: string;
  minOcrScore?: number;
  includeSomOverlay?: boolean;
}): Promise<RawSlidePerceptionResult> {
  return callPythonWorker<RawSlidePerceptionResult>(
    'extract_raw_perception',
    {
      imageBase64: params.imageBase64,
      ...(typeof params.minOcrScore === 'number' ? { minOcrScore: params.minOcrScore } : {}),
      includeSomOverlay: params.includeSomOverlay ?? true,
    },
    35000,
  );
}

export async function measureVlmRoisViaPython(
  params: VlmRoiMeasureRequest,
): Promise<VlmRoiMeasureResult> {
  return callPythonWorker<VlmRoiMeasureResult>(
    'measure_vlm_rois',
    {
      imageBase64: params.imageBase64,
      rois: params.rois || [],
      ...(params.textBoxes && params.textBoxes.length > 0 ? { textBoxes: params.textBoxes } : {}),
    },
    20000,
  );
}

export function shutdownPythonWorker(): void {
  if (workerState.proc && !workerState.proc.killed) {
    workerState.proc.kill();
    workerState.proc = null;
  }
}
