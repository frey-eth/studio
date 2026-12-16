'use client';

import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import {
  api,
  toKeyframe,
  usd,
  type Budget,
  type Job,
  type Session,
} from '../lib/api';
import { Gate } from '../lib/gate';
import { useLiveReload, useSession } from '../lib/session';

const STATUS: Record<string, [string, string]> = {
  QUEUED: ['Đang chờ', 'text-zinc-400'],
  WAITING_BUDGET: ['Chờ ngân sách', 'text-orange-400'],
  SUBMITTED: ['Đã gửi GPU', 'text-sky-400'],
  RUNNING: ['Đang tạo', 'text-sky-400'],
  SUCCEEDED: ['Xong', 'text-emerald-400'],
  FAILED: ['Lỗi', 'text-red-400'],
  CANCELLED: ['Đã hủy', 'text-zinc-500'],
};
const ACTIVE = ['QUEUED', 'WAITING_BUDGET', 'SUBMITTED', 'RUNNING'];

export default function Home() {
  const { user, problem, retry } = useSession();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [budget, setBudget] = useState<Budget>();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** Progress or failure of the create form, shown next to its button. */
  const [note, setNote] = useState('');

  const load = useCallback(async (...work: (() => Promise<void>)[]) => {
    try {
      await Promise.all(work.map((w) => w()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Không tải được dữ liệu');
    }
  }, []);
  const loadJobs = useCallback(async () => setJobs((await api<{ items: Job[] }>('/jobs')).items), []);
  const loadBudget = useCallback(async () => setBudget(await api<Budget>('/budget')), []);
  const loadSessions = useCallback(
    async () => setSessions((await api<{ items: Session[] }>('/gpu/sessions')).items),
    [],
  );
  const refresh = useCallback(
    () => load(loadJobs, loadBudget, loadSessions),
    [load, loadJobs, loadBudget, loadSessions],
  );

  const signedIn = user !== undefined;
  useEffect(() => {
    if (signedIn) void refresh();
  }, [signedIn, refresh]);
  useLiveReload(signedIn, ['job.updated', 'gpu.session'], (event) => {
    if (event === 'job.updated') void load(loadJobs, loadBudget);
    else if (event === 'gpu.session') void load(loadSessions, loadBudget);
    else void refresh();
  });

  async function act(work: () => Promise<unknown>) {
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Thao tác thất bại');
    }
    await refresh();
  }

  async function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('image');
    const prompt = data.get('prompt');
    if (!(file instanceof File) || typeof prompt !== 'string') return;
    setBusy(true);
    try {
      setNote('1/3 Đang xử lý ảnh…');
      const image = await toKeyframe(file).catch(() => {
        throw new Error('Không đọc được ảnh này. Hãy dùng file JPG hoặc PNG (ảnh HEIC không được).');
      });
      setNote('2/3 Đang tải ảnh lên…');
      const { key } = await api<{ key: string }>('/assets/uploads', {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: image,
      });
      setNote('3/3 Đang tạo job…');
      await api('/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': `web-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        },
        body: JSON.stringify({
          kind: 'IMAGE_TO_VIDEO',
          params: {
            prompt,
            seed: Math.floor(Math.random() * 2 ** 31),
            inputImageKey: key,
            lengthFrames: Number(data.get('frames')),
          },
        }),
      });
      form.reset();
      setNote('Đã gửi. Theo dõi ở thẻ bên dưới.');
    } catch (cause) {
      setNote(`Lỗi: ${cause instanceof Error ? cause.message : 'không gửi được'}`);
    }
    setBusy(false);
    await refresh();
  }

  if (!user) return <Gate problem={problem} retry={retry} />;

  const canEdit = user.role !== 'APPROVER';
  const live = sessions.find((s) => s.status !== 'CLOSED');
  const used = budget ? Number(budget.spentMicros) + Number(budget.reservedMicros) : 0;

  return (
    <main className="mx-auto max-w-5xl space-y-5 p-4 md:p-8">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Yelio Video Factory</h1>
        <a className="btn-ghost" href="/campaigns">
          Chiến dịch
        </a>
        <button
          className="btn-ghost"
          onClick={() =>
            void act(async () => {
              await api('/auth/logout', { method: 'POST' });
              window.location.assign('/login');
            })
          }
        >
          {user.email} · Đăng xuất
        </button>
      </header>

      {error && <p className="card border-red-900 text-sm text-red-400">{error}</p>}

      <section className="grid gap-5 md:grid-cols-2">
        {budget && (
          <div className="card space-y-2">
            <h2 className="text-sm text-zinc-400">
              Ngân sách GPU {budget.month}
              {budget.simulated && ' (giả lập)'}
            </h2>
            <p className="text-2xl font-semibold">
              {usd(budget.spentMicros)}{' '}
              <span className="text-base text-zinc-500">/ {usd(budget.limitMicros)}</span>
            </p>
            <progress
              className="h-2 w-full accent-amber-400"
              max={Number(budget.limitMicros) || 1}
              value={used}
            />
            <p className="text-xs text-zinc-500">Đang giữ trước {usd(budget.reservedMicros)}</p>
          </div>
        )}
        <div className="card space-y-2">
          <h2 className="text-sm text-zinc-400">GPU</h2>
          {live ? (
            <>
              <p className="text-lg font-semibold text-emerald-400">{live.status}</p>
              <p className="text-sm">
                {live.gpuType} · {usd(live.hourlyRateMicros)}/giờ · tự tắt trước{' '}
                {new Date(live.stopAt).toLocaleTimeString('vi-VN')}
              </p>
              {user.role === 'ADMIN' && (
                <button
                  className="btn-ghost border-red-800 text-red-400"
                  onClick={() =>
                    void act(() => api(`/gpu/sessions/${live.id}/stop`, { method: 'POST' }))
                  }
                >
                  Dừng GPU và hủy job đang chờ
                </button>
              )}
            </>
          ) : (
            <p className="text-lg text-zinc-500">Không có pod nào đang chạy</p>
          )}
        </div>
      </section>

      {canEdit && (
        <form onSubmit={(e) => void create(e)} className="card space-y-3">
          <h2 className="font-medium">Tạo video từ ảnh</h2>
          <input className="field" type="file" name="image" accept="image/*" required />
          <textarea
            className="field"
            name="prompt"
            rows={3}
            placeholder="Mô tả chuyển động (tiếng Anh cho kết quả tốt hơn)"
            required
          />
          <div className="flex gap-3">
            <select className="field max-w-52" name="frames" defaultValue="25">
              <option value="25">1 giây (thử, rẻ)</option>
              <option value="49">2 giây</option>
              <option value="73">3 giây</option>
              <option value="121">5 giây</option>
            </select>
            <button className="btn" disabled={busy}>
              {busy ? 'Đang gửi…' : 'Tạo video'}
            </button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="paid" required />
            Tôi đồng ý thuê GPU thật (tốn tiền)
          </label>
          {note && (
            <p className={`text-sm ${note.startsWith('Lỗi') ? 'text-red-400' : 'text-amber-300'}`}>
              {note}
            </p>
          )}
          <p className="text-xs text-zinc-500">
            Ảnh được cắt giữa về 704×1280. GPU khởi động mất khoảng 6 phút ở job đầu tiên.
          </p>
        </form>
      )}

      <section className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {jobs.map((job) => {
          const [label, color] = STATUS[job.status] ?? [job.status, ''];
          const output = job.outputs[0];
          return (
            <article key={job.id} className="card space-y-2">
              <div className="flex justify-between text-sm">
                <span className={color}>
                  {label}
                  {job.cancelling && ' (đang hủy)'}
                </span>
                <span className="text-zinc-500">
                  {job.actualMicros ? usd(job.actualMicros) : ''}
                </span>
              </div>
              {output?.mimeType.startsWith('video/') && (
                <video
                  className="aspect-[9/16] w-full rounded-lg bg-black"
                  src={`/api/v1/assets/${output.id}/content`}
                  controls
                  loop
                  playsInline
                />
              )}
              {output?.mimeType.startsWith('image/') && (
                <img
                  className="w-full rounded-lg"
                  src={`/api/v1/assets/${output.id}/content`}
                  alt=""
                />
              )}
              {job.status === 'RUNNING' && (
                <progress className="h-2 w-full accent-sky-400" max={100} value={job.progress} />
              )}
              <p className="line-clamp-2 text-sm">{job.params.prompt}</p>
              {job.errorMessage && job.status !== 'SUCCEEDED' && (
                <p className="line-clamp-3 text-xs text-red-400">{job.errorMessage}</p>
              )}
              <div className="flex gap-2">
                {canEdit && ACTIVE.includes(job.status) && (
                  <button
                    className="btn-ghost"
                    onClick={() => void act(() => api(`/jobs/${job.id}/cancel`, { method: 'POST' }))}
                  >
                    Hủy
                  </button>
                )}
                {canEdit && ['FAILED', 'CANCELLED'].includes(job.status) && (
                  <button
                    className="btn-ghost"
                    onClick={() => void act(() => api(`/jobs/${job.id}/retry`, { method: 'POST' }))}
                  >
                    Thử lại
                  </button>
                )}
                {output && (
                  <a
                    className="btn-ghost"
                    href={`/api/v1/assets/${output.id}/content`}
                    download={`${job.id}.${output.mimeType.split('/')[1]}`}
                  >
                    Tải về
                  </a>
                )}
              </div>
            </article>
          );
        })}
        {jobs.length === 0 && <p className="text-sm text-zinc-500">Chưa có video nào.</p>}
      </section>
    </main>
  );
}
