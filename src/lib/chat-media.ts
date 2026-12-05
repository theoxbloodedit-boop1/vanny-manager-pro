"use client";

/**
 * 0025 — chat media helpers (browser only).
 *  - compressPhoto: phone photos are 3–8 MB; we resize to 1600 px max and
 *    re-encode as JPEG (~150–400 KB) so they upload fast on mobile data.
 *  - fileToDataUrl: documents / audio files as-is (the server checks the type).
 *  - startVoiceRecording: MediaRecorder at a low bitrate (≈ 240 KB / minute).
 */

export const MAX_UPLOAD_BYTES = 3_000_000;
export const MAX_VOICE_SECONDS = 300;

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Lecture du fichier impossible."));
    r.readAsDataURL(file);
  });
}

/** Approximate decoded size of a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Math.floor((b64.length * 3) / 4);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Photo illisible sur ce téléphone. Essayez une autre photo."));
    img.src = src;
  });
}

/** Resize + JPEG. Falls back to the original file if the browser cannot decode it. */
export async function compressPhoto(file: File): Promise<string> {
  const original = await fileToDataUrl(file);
  let img: HTMLImageElement;
  try {
    img = await loadImage(original);
  } catch (e) {
    if (dataUrlBytes(original) <= 2_000_000 && /^data:image\/(png|jpeg|webp)/.test(original)) return original;
    throw e;
  }
  const maxSide = 1600;
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return original;
  ctx.fillStyle = "#ffffff"; // transparent PNG → white, not black, in JPEG
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const q of [0.82, 0.7, 0.55]) {
    const out = canvas.toDataURL("image/jpeg", q);
    if (dataUrlBytes(out) <= 1_500_000) return out;
  }
  return canvas.toDataURL("image/jpeg", 0.45);
}

export interface VoiceRecording {
  /** Stop and get the audio. */
  stop: () => Promise<{ dataUrl: string; durationSec: number; name: string }>;
  /** Stop and throw everything away. */
  cancel: () => void;
  startedAt: number;
}

const PREFERRED_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm", "audio/aac"];

export function voiceSupported(): boolean {
  return typeof window !== "undefined" && typeof window.MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

export async function startVoiceRecording(): Promise<VoiceRecording> {
  if (!voiceSupported()) {
    throw new Error("Ce téléphone ne permet pas d’enregistrer ici. Envoyez plutôt un fichier audio avec 📎.");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    throw new Error("Le micro est bloqué. Autorisez le micro pour ce site dans le navigateur, puis réessayez.");
  }
  const mimeType = PREFERRED_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
  const rec = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
  const chunks: BlobPart[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  const startedAt = Date.now();
  rec.start(1000);
  const release = () => stream.getTracks().forEach((t) => t.stop());

  return {
    startedAt,
    cancel: () => {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      release();
    },
    stop: () =>
      new Promise((resolve, reject) => {
        rec.onstop = async () => {
          release();
          try {
            const type = rec.mimeType || mimeType || "audio/webm";
            const blob = new Blob(chunks, { type });
            if (blob.size === 0) throw new Error("Enregistrement vide. Maintenez le micro un peu plus longtemps.");
            const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : type.includes("aac") ? "aac" : "webm";
            const durationSec = Math.min(MAX_VOICE_SECONDS, Math.round((Date.now() - startedAt) / 1000));
            resolve({ dataUrl: await fileToDataUrl(blob), durationSec, name: `message-vocal.${ext}` });
          } catch (e) {
            reject(e instanceof Error ? e : new Error("Enregistrement impossible."));
          }
        };
        if (rec.state !== "inactive") rec.stop();
      }),
  };
}

export function formatBytes(n: number): string {
  if (n < 1000) return `${n} o`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} Ko`;
  return `${(n / 1_000_000).toFixed(1).replace(".", ",")} Mo`;
}

export function formatDuration(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
}
