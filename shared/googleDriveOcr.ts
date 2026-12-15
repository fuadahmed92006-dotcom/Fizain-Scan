import type { CloudVisionSummary } from './cloudVision';

export interface DriveOcrSummary {
  used: boolean;
  ocrText: string;
  contextPrompt: string;
}

export function resolveDriveAccessTokenHeader(
  rawHeader: string | string[] | null | undefined
): string | null {
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/^Bearer\s+/i, '').trim();
  if (cleaned.length < 20 || cleaned.length > 4096) return null;
  return cleaned;
}

function base64ToBytes(cleanBase64: string): Uint8Array {
  const binary = atob(cleanBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function extractTextWithGoogleDriveOcr(
  cleanBase64: string,
  mimeType: string,
  driveAccessToken: string | null,
  timeoutMs = 2800
): Promise<DriveOcrSummary | null> {
  if (!driveAccessToken || !cleanBase64 || !mimeType) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let createdFileId: string | null = null;

  try {
    const bytes = base64ToBytes(cleanBase64);
    const boundary = `fizain_drive_ocr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const encoder = new TextEncoder();

    const headerPart = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        JSON.stringify({
          name: `fizain-ocr-temp-${Date.now()}`,
          mimeType: 'application/vnd.google-apps.document',
        }) +
        `\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
    );
    const footerPart = encoder.encode(`\r\n--${boundary}--`);

    const multipartBody = new Uint8Array(
      headerPart.length + bytes.length + footerPart.length
    );
    multipartBody.set(headerPart, 0);
    multipartBody.set(bytes, headerPart.length);
    multipartBody.set(footerPart, headerPart.length + bytes.length);

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${driveAccessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: multipartBody,
      }
    );

    if (!uploadRes.ok) return null;
    const uploadJson = (await uploadRes.json()) as { id?: string };
    createdFileId = typeof uploadJson.id === 'string' ? uploadJson.id : null;
    if (!createdFileId) return null;

    const exportRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(createdFileId)}/export?mimeType=text%2Fplain`,
      {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${driveAccessToken}`,
        },
      }
    );

    if (!exportRes.ok) return null;
    const rawText = await exportRes.text();
    const cleanedText = rawText
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!cleanedText) return null;

    return {
      used: true,
      ocrText: cleanedText,
      contextPrompt: `Google Drive Document OCR (reconstructed lines & layout):\n"""\n${cleanedText.slice(0, 2400)}\n"""`,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (createdFileId) {
      void fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(createdFileId)}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${driveAccessToken}`,
          },
        }
      ).catch(() => {});
    }
  }
}

export function buildFusedGroundingPrompt(
  vision: CloudVisionSummary | null,
  driveOcr: DriveOcrSummary | null
): string {
  const sections: string[] = [];
  if (vision?.contextPrompt) {
    sections.push(
      `SECOND-AI GROUNDING (Google Cloud Vision API — pixel text bounds, localized objects, plastic/desk separation):\n${vision.contextPrompt}`
    );
  }
  if (driveOcr?.contextPrompt) {
    sections.push(
      `THIRD-AI GROUNDING (Google Drive Document OCR — multi-script line & paragraph reconstruction; cross-verify text clarity, orientation, and text-bearing paper region):\n${driveOcr.contextPrompt}`
    );
  }
  if (sections.length === 0) return '';
  return `\n\n${sections.join('\n\n')}\n`;
}
