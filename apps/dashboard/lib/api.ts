export interface Job {
  id: string;
  kind: string;
  status: string;
  progress: number;
  params: { prompt: string; lengthFrames?: number };
  errorCode: string | null;
  errorMessage: string | null;
  actualMicros: string | null;
  createdAt: string;
  cancelling: boolean;
  outputs: { id: string; mimeType: string }[];
}
export interface Budget {
  month: string;
  simulated: boolean;
  limitMicros: string;
  spentMicros: string;
  reservedMicros: string;
}
export interface Session {
  id: string;
  status: string;
  gpuType: string;
  hourlyRateMicros: string;
  stopAt: string;
}
export interface GpuType {
  id: string;
  approxHourlyUsd?: number;
}
export interface User {
  email: string;
  role: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const offline = 'Không kết nối được máy chủ API. Thử lại sau ít phút.';
  const response = await fetch(`/api/v1${path}`, init).catch(() => {
    throw new ApiError(0, offline);
  });
  if ([502, 503, 504].includes(response.status)) throw new ApiError(response.status, offline);
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new ApiError(response.status, body?.error?.message ?? `Lỗi ${response.status}`);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export const usd = (micros: string) => `$${(Number(micros) / 1_000_000).toFixed(3)}`;

/** Center-crops any picture to the 704x1280 PNG the video model expects. */
export async function toKeyframe(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = 704;
  canvas.height = 1280;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Trình duyệt không hỗ trợ xử lý ảnh');
  const scale = Math.max(canvas.width / bitmap.width, canvas.height / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  context.drawImage(
    bitmap,
    (canvas.width - width) / 2,
    (canvas.height - height) / 2,
    width,
    height,
  );
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Không chuyển được ảnh'))),
      'image/png',
    ),
  );
}

export const send = <T = { id: string }>(method: string, path: string, body?: unknown) =>
  api<T>(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};

export const assetUrl = (id: string) => `/api/v1/assets/${id}/content`;

/** Crops the picture, uploads it and returns its storage key. */
export async function uploadImage(file: File): Promise<string> {
  const image = await toKeyframe(file).catch(() => {
    throw new ApiError(
      0,
      'Không đọc được ảnh này. Hãy dùng file JPG hoặc PNG (ảnh HEIC không được).',
    );
  });
  const { key } = await api<{ key: string }>('/assets/uploads', {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: image,
  });
  return key;
}
