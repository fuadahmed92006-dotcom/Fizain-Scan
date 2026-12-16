export type ColorMode = 'color' | 'bw';
export type ScanFilterMode = 'clean' | 'original' | 'bw';
export type PdfPaperFormat = 'a4' | 'letter';
export type ScanType = 'nid' | 'document' | 'passport';
export type WorkspaceMode = ScanType;
export type ExportMode = 'image' | 'text' | 'both';
export type TextAlignMode = 'left' | 'center' | 'justify';
export type PrintStatus = 'ready' | 'printed';
export type PassportBgColor = 'skyblue' | 'blue' | 'white' | 'lightgray';
export type PassportSizeId = '45x55' | '35x45' | '51x51';

export interface PassportPromptPalette {
  label: string;
  centerRgb: [number, number, number];
  edgeRgb: [number, number, number];
}

export interface BoundingBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface PassportAnalyzeResponse {
  faceBox: BoundingBox;
  headTopY: number;
  headRollDegrees: number;
  subjectOutline: Array<{ x: number; y: number }>;
  exposureDelta: number;
  warmCast: number;
  promptBg?: PassportPromptPalette;
}

export interface UserProfile {
  uid: string;
  displayName: string;
  email: string;
  defaultColorMode: ColorMode;
  darkMode: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ScanJob {
  id: string;
  ownerId: string;
  title: string;
  scanType: ScanType;
  colorMode: ColorMode;
  pickupCode: string;
  copies: number;
  paperSize: 'A4';
  language: string;
  extractedText: string;
  exportMode: ExportMode;
  fontSize: number;
  lineHeight: number;
  textAlign: TextAlignMode;
  frontImageData: string;
  backImageData: string;
  pageCount?: number;
  printStatus: PrintStatus;
  expiresAtMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ScanDocumentPage {
  id: string;
  ownerId: string;
  pageIndex: number;
  imageData: string;
  extractedText: string;
  language: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface NidAnalyzeResponse {
  boundingBox: BoundingBox;
  rotationDegrees: number;
  orientationDegrees?: 0 | 90 | 180 | 270;
  detectedSide?: 'front' | 'back';
  qualityNote: string;
  detectedName?: string;
}

export interface DocumentKeyDetail {
  label: string;
  value: string;
}

export interface DocumentExtractResponse {
  detectedLanguage: string;
  suggestedTitle: string;
  detectedName?: string;
  documentType?: string;
  documentSummary?: string;
  keyDetails?: DocumentKeyDetail[];
  extractedText: string;
  boundingBox: BoundingBox;
  orientationDegrees?: 0 | 90 | 180 | 270;
}

export interface LiveVisionResponse {
  objectType: string;
  isDocument: boolean;
  angleOk?: boolean;
  placementOk?: boolean;
  hasPlasticSleeve?: boolean;
  hasColoredEdgeDesign?: boolean;
  visionConnected?: boolean;
  orientationDegrees?: 0 | 90 | 180 | 270;
  guidance?: string;
  corners: Array<{ x: number; y: number }> | null; // 4 corners [TL, TR, BR, BL] normalized 0..1000
}

export interface DocumentVerifyResponse {
  isClear: boolean;
  issues: string[];
  cleanContentBox: BoundingBox;
  orientationDegrees: 0 | 90 | 180 | 270;
  fixStrategy: 'none' | 'denoise_and_trim' | 'reprocess_gentle' | 'retake_recommended';
  summary: string;
}

