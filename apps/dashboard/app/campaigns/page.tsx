'use client';

import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { api, usd } from '../../lib/api';
import { Gate } from '../../lib/gate';
import { useLiveReload, useSession } from '../../lib/session';

interface Kit {
  id: string;
  name: string;
  version: number;
}
interface Summary {
  id: string;
  name: string;
  status: string;
}
interface Detail extends Summary {
  costMicros: string;
  run: { status: string; error: string | null } | null;
  concepts: { id: string; status: string; content: Record<string, string> }[];
  scenes: Scene[];
  research: { insights: { finding: string; sourceUrl: string }[] } | null;
}

interface Scene {
  id: string;
  position: number;
  keyframePrompt: string;
  motionPrompt: string;
  voiceLine: string | null;
  durationMs: number;
}

const post = (path: string, body?: unknown) =>
  api<{ id: string }>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const value = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};

export default function Campaigns() {
  const { user, problem, retry } = useSession();
  const [kits, setKits] = useState<Kit[]>([]);
  const [list, setList] = useState<Summary[]>([]);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');

  const load = useCallback(async (...work: (() => Promise<void>)[]) => {
    try {
      await Promise.all(work.map((w) => w()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Không tải được dữ liệu');
    }
  }, []);
  const loadKits = useCallback(
    async () => setKits((await api<{ items: Kit[] }>('/brand-kits')).items),
    [],
  );
  const loadList = useCallback(
    async () => setList((await api<{ items: Summary[] }>('/campaigns')).items),
    [],
  );
  const loadDetail = useCallback(async () => {
    setDetail(selected ? await api<Detail>(`/campaigns/${selected}`) : undefined);
  }, [selected]);
  const refresh = useCallback(
    () => load(loadKits, loadList, loadDetail),
    [load, loadKits, loadList, loadDetail],
  );

  const signedIn = user !== undefined;
  useEffect(() => {
    if (signedIn) void load(loadKits, loadList);
  }, [signedIn, load, loadKits, loadList]);
  useEffect(() => {
    if (signedIn) void load(loadDetail);
  }, [signedIn, load, loadDetail]);
  useLiveReload(signedIn, ['campaign.updated'], () => void load(loadList, loadDetail));

  async function act(work: () => Promise<unknown>) {
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Thao tác thất bại');
    }
    await refresh();
  }

  function saveKit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(async () => {
      await post('/brand-kits', {
        name: value(data, 'name'),
        language: value(data, 'language'),
        voiceGuide: value(data, 'voiceGuide'),
        bannedPhrases: value(data, 'banned').split(','),
      });
      form.reset();
    });
  }

  function createCampaign(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(async () => {
      const { id } = await post('/campaigns', {
        name: value(data, 'name'),
        brandKitId: value(data, 'brandKitId'),
        objective: value(data, 'objective'),
        brief: {
          goal: value(data, 'goal'),
          audience: value(data, 'audience'),
          keyMessage: value(data, 'keyMessage'),
          callToAction: value(data, 'callToAction'),
          durationSec: Number(value(data, 'durationSec')),
        },
      });
      form.reset();
      setSelected(id);
    });
  }

  function saveScene(event: SubmitEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void act(() =>
      api(`/scenes/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          keyframePrompt: value(data, 'keyframePrompt'),
          motionPrompt: value(data, 'motionPrompt'),
          voiceLine: value(data, 'voiceLine'),
          durationMs: Math.round(Number(value(data, 'seconds')) * 1000),
        }),
      }),
    );
  }

  const running = detail?.run?.status === 'QUEUED' || detail?.run?.status === 'RUNNING';

  if (!user) return <Gate problem={problem} retry={retry} />;

  return (
    <main className="mx-auto max-w-5xl space-y-5 p-4 md:p-8">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Chiến dịch</h1>
        <a className="btn-ghost" href="/">
          Video và GPU
        </a>
      </header>
      {error && <p className="card border-red-900 text-sm text-red-400">{error}</p>}

      <section className="grid items-start gap-5 md:grid-cols-2">
        <details className="card" open={kits.length === 0}>
          <summary className="cursor-pointer font-medium">1. Thương hiệu ({kits.length})</summary>
          <form onSubmit={saveKit} className="mt-3 space-y-3">
            <input className="field" name="name" placeholder="Tên thương hiệu" required />
            <input className="field" name="language" defaultValue="vi" placeholder="Mã ngôn ngữ" />
            <textarea
              className="field"
              name="voiceGuide"
              rows={5}
              placeholder="Sản phẩm làm gì, cho ai, giọng điệu thế nào"
              required
            />
            <input className="field" name="banned" placeholder="Cụm từ cấm, cách nhau bằng dấu phẩy" />
            <button className="btn">Lưu (trùng tên sẽ tạo phiên bản mới)</button>
          </form>
        </details>

        <details className="card" open={kits.length > 0 && list.length === 0}>
          <summary className="cursor-pointer font-medium">2. Tạo chiến dịch</summary>
          <form onSubmit={createCampaign} className="mt-3 space-y-3">
            <input className="field" name="name" placeholder="Tên chiến dịch" required />
            <select className="field" name="brandKitId" required>
              {kits.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} (v{k.version})
                </option>
              ))}
            </select>
            <select className="field" name="objective">
              <option value="BRAND_AWARENESS">Nhận biết thương hiệu</option>
              <option value="USER_ACQUISITION">Thu hút người dùng</option>
              <option value="EXPERT_ACQUISITION">Thu hút chuyên gia</option>
            </select>
            <textarea className="field" name="goal" minLength={10} placeholder="Mục tiêu" required />
            <textarea
              className="field"
              name="audience"
              minLength={5}
              placeholder="Khán giả"
              required
            />
            <input className="field" name="keyMessage" placeholder="Thông điệp chính" />
            <input className="field" name="callToAction" placeholder="Lời kêu gọi hành động" />
            <input
              className="field"
              name="durationSec"
              type="number"
              min={10}
              max={40}
              defaultValue={20}
            />
            <button className="btn" disabled={kits.length === 0}>
              Tạo
            </button>
          </form>
        </details>
      </section>

      <nav className="flex flex-wrap gap-2">
        {list.map((c) => (
          <button
            key={c.id}
            className={`btn-ghost ${c.id === selected ? 'border-amber-400' : ''}`}
            onClick={() => setSelected(c.id)}
          >
            {c.name}
          </button>
        ))}
      </nav>

      {detail && (
        <section className="space-y-4">
          <div className="card flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-medium">{detail.name}</h2>
              <p className="text-sm text-zinc-400">
                {detail.status} · đã tốn {usd(detail.costMicros)}
              </p>
              {detail.run?.status === 'FAILED' && (
                <p className="text-sm text-red-400">{detail.run.error}</p>
              )}
            </div>
            <button
              className="btn"
              disabled={running}
              onClick={() => void act(() => post(`/campaigns/${detail.id}/concepts:generate`))}
            >
              {running ? 'Claude đang nghiên cứu…' : 'Tạo 5 concept (tốn phí Claude)'}
            </button>
          </div>

          {detail.concepts.map((k) => (
            <article
              key={k.id}
              className={`card space-y-2 ${k.status === 'SELECTED' ? 'border-amber-400' : ''}`}
            >
              <h3 className="font-medium">{k.content.title}</h3>
              <p className="text-amber-300">{k.content.hook}</p>
              <p className="text-sm">{k.content.narrative}</p>
              <p className="text-xs text-zinc-400">
                Hình ảnh: {k.content.visualStyle} · Cảm xúc: {k.content.targetEmotion}
              </p>
              <p className="text-xs text-zinc-500">{k.content.rationale}</p>
              <button
                className="btn-ghost"
                disabled={k.status === 'SELECTED'}
                onClick={() => void act(() => post(`/concepts/${k.id}/select`))}
              >
                {k.status === 'SELECTED' ? 'Đã chọn' : 'Chọn concept này'}
              </button>
              {k.status === 'SELECTED' && (
                <button
                  className="btn ml-2"
                  disabled={running}
                  onClick={() => void act(() => post(`/concepts/${k.id}/storyboard:generate`))}
                >
                  {running ? 'Claude đang viết…' : 'Viết kịch bản và storyboard'}
                </button>
              )}
            </article>
          ))}

          {detail.scenes.length > 0 && <h3 className="font-medium">Storyboard</h3>}
          {detail.scenes.map((s) => (
            <form
              key={`${s.id}-${s.keyframePrompt}-${s.durationMs}`}
              onSubmit={(e) => saveScene(e, s.id)}
              className="card space-y-2"
            >
              <p className="text-sm text-amber-300">Cảnh {s.position}</p>
              <label className="block text-xs text-zinc-400">
                Khung hình đầu
                <textarea className="field" name="keyframePrompt" defaultValue={s.keyframePrompt} />
              </label>
              <label className="block text-xs text-zinc-400">
                Chuyển động
                <input className="field" name="motionPrompt" defaultValue={s.motionPrompt} />
              </label>
              <label className="block text-xs text-zinc-400">
                Lời đọc
                <input className="field" name="voiceLine" defaultValue={s.voiceLine ?? ''} />
              </label>
              <div className="flex gap-2">
                <input
                  className="field max-w-24"
                  name="seconds"
                  type="number"
                  step="0.5"
                  min={1}
                  max={5}
                  defaultValue={s.durationMs / 1000}
                />
                <button className="btn-ghost">Lưu cảnh</button>
              </div>
            </form>
          ))}

          {detail.research && (
            <details className="card">
              <summary className="cursor-pointer font-medium">Nghiên cứu</summary>
              <ul className="mt-3 space-y-2 text-sm">
                {detail.research.insights.map((i, n) => (
                  <li key={n}>
                    {i.finding}{' '}
                    {/^https?:\/\//.test(i.sourceUrl) && (
                      <a className="text-sky-400" href={i.sourceUrl} target="_blank" rel="noreferrer">
                        nguồn
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </main>
  );
}
