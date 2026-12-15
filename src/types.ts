export type ColorMode = 'color' | 'bw';
export type ScanType = 'nid' | 'document';
export type WorkspaceMode = ScanType;
export type ExportMode = 'image' | 'text' | 'both';
export type TextAlignMode = 'left' | 'center' | 'justify';
export type PrintStatus = 'ready' | 'printed';

export interface BoundingBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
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
  qualityNote: string;
  detectedName?: string;
}

export interface DocumentBlock {
  type: 'heading' | 'subheading' | 'paragraph' | 'bullet';
  text: string;
  align?: 'left' | 'center' | 'right';
}

export interface DocumentExtractResponse {
  detectedLanguage: string;
  suggestedTitle: string;
  detectedName?: string;
  extractedText: string;
  boundingBox: BoundingBox;
  orientationDegrees?: 0 | 90 | 180 | 270;
  blocks?: DocumentBlock[];
}

export interface LiveVisionResponse {
  objectType: string;
  visibleObjects?: string[];
  isDocument: boolean;
  angleOk?: boolean;
  placementOk?: boolean;
  poseReady?: boolean;
  orientationDegrees?: 0 | 90 | 180 | 270;
  guidance?: string;
  liveText: string;
  detectedName: string;
  corners: Array<{ x: number; y: number }> | null; // 4 corners [TL, TR, BR, BL] normalized 0..1000
}
