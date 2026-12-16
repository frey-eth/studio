'use client';

import { Check, Film, ImageIcon, Clapperboard, ScrollText } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode, type SubmitEvent } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { api, assetUrl, field, send, uploadImage, usd } from '../../../lib/api';
import { useLiveReload } from '../../../lib/session';
import { Shell, useStudio } from '../../../lib/shell';

interface JobState {
  id: string;
  status: string;
  progress: number;
  error: string | null;
}
interface Scene {
  id: string;
  position: number;
  keyframePrompt: string;
  motionPrompt: string;
  voiceLine: string | null;
  durationMs: number;
  imageId: string | null;
  videoId: string | null;
  imageJob: JobState | null;
  videoJob: JobState | null;
}
interface Check {
  id: string;
  verdict: string;
  measured: string;
  expected: string;
}
interface Detail {
  id: string;
  name: string;
  costMicros: string;
  run: { status: string; error: string | null } | null;
  concepts: { id: string; status: string; content: Record<string, string> }[];
  scenes: Scene[];
  render: {
    id: string;
    status: string;
    version: number;
    outputId: string | null;
    assetIds: (string | null)[] | null;
    error: string | null;
    qa: { verdict: string; checks: Check[] } | null;
  } | null;
}

type Draft = Pick<Scene, 'keyframePrompt' | 'motionPrompt' | 'voiceLine' | 'durationMs'>;

const LOOK =
  'vertical cinematic photograph, warm soft light, natural skin texture, shallow depth of field, no text, no logo';

const DINNER: Draft[] = [
  {
    keyframePrompt: `one young Vietnamese woman sitting alone at a small restaurant table by the window at night, a warm bowl of noodles in front of her, ${LOOK}`,
    motionPrompt: 'very slow push-in, she looks up and smiles softly, steam rising from the bowl',
    voiceLine: 'Có những bữa tối ta không muốn ăn một mình.',
    durationMs: 3000,
  },
  {
    keyframePrompt: `three adult friends ordering dinner together at a cozy Vietnamese restaurant, casual clothes, friendly body language, ${LOOK}`,
    motionPrompt: 'gentle handheld movement, friends lean in and chat, natural laughter',
    voiceLine: 'Yelio giúp bạn tìm người đồng hành.',
    durationMs: 3000,
  },
  {
    keyframePrompt: `three friends raising glasses of iced tea over a steaming hotpot, wide shot of the table, ${LOOK}`,
    motionPrompt: 'slow pull-back, they raise their glasses and clink them, warm smiles',
    voiceLine: 'Yelio, người đồng hành của bạn.',
    durationMs: 3000,
  },
];

const BLANK: Draft = { keyframePrompt: '', motionPrompt: '', voiceLine: '', durationMs: 3000 };

const ACTIVE = ['QUEUED', 'WAITING_BUDGET', 'SUBMITTED', 'RUNNING'];
const busy = (job: JobState | null) => job !== null && ACTIVE.includes(job.status);

const CHECK: Record<string, string> = {
  resolution: 'Độ phân giải',
  duration: 'Thời lượng',
  'black-frames': 'Khung đen',
  subtitles: 'Phụ đề',
};
const MARK: Record<string, string> = {
  PASS: 'text-emerald-400',
  WARN: 'text-amber-300',
  FAIL: 'text-destructive',
};
const RENDER: Record<string, string> = {
  AWAITING_APPROVAL: 'chờ duyệt',
  APPROVED: 'đã duyệt',
  REJECTED: 'bị từ chối',
};

type Run = (work: () => Promise<unknown>) => Promise<void>;

export default function Project() {
  return (
    <Shell active="/">
      <Workflow />
    </Shell>
  );
}

function Workflow() {
  const { id } = useParams<{ id: string }>();
  const { canEdit, gpu, paid, user, act } = useStudio();
  const [detail, setDetail] = useState<Detail>();
  const [tab, setTab] = useState<string>();

  const load = useCallback(async () => setDetail(await api<Detail>(`/campaigns/${id}`)), [id]);
  useEffect(() => {
    void act(load);
  }, [load]);
  useLiveReload(true, ['job.updated', 'campaign.updated'], () => void act(load));

  if (!detail) return <p className="text-muted-foreground text-sm">Đang tải…</p>;

  const run: Run = (work) =>
    act(async () => {
      try {
        await work();
      } finally {
        await load();
      }
    });
  const generate = (scene: Scene, kind: 'image' | 'video') =>
    send('POST', `/scenes/${scene.id}/${kind}`, { gpuType: gpu });
  const { scenes, render } = detail;
  const images = scenes.filter((s) => s.imageId).length;
  const videos = scenes.filter((s) => s.videoId).length;
  const needImage = scenes.filter((s) => !s.imageId && !busy(s.imageJob));
  const needVideo = scenes.filter((s) => s.imageId && !s.videoId && !busy(s.videoJob));
  const ready = scenes.length > 0 && videos === scenes.length;
  const rendering = render !== null && ['QUEUED', 'RENDERING', 'QA'].includes(render.status);
  const outdated =
    render?.assetIds != null && render.assetIds.join() !== scenes.map((s) => s.videoId).join();
  const firstOpen =
    scenes.length === 0 ? 'script' : images < scenes.length ? 'images' : !ready ? 'videos' : 'cut';

  const all = (list: Scene[], kind: 'image' | 'video') =>
    void run(async () => {
      for (const scene of list) await generate(scene, kind);
    });

  return (
    <div className="space-y-5">
      <div>
        <a href="/" className="text-muted-foreground hover:text-foreground text-sm">
          ← Dự án
        </a>
        <h1 className="text-xl font-semibold">{detail.name}</h1>
        <p className="text-muted-foreground text-sm">
          Chi phí đã ghi cho dự án: {usd(detail.costMicros)}
        </p>
      </div>

      <Tabs value={tab ?? firstOpen} onValueChange={setTab} className="gap-5">
        <TabsList className="h-auto w-full flex-wrap justify-start">
          <TabsTrigger value="script">
            <ScrollText /> Kịch bản {scenes.length > 0 && <Check className="text-emerald-400" />}
          </TabsTrigger>
          <TabsTrigger value="images">
            <ImageIcon /> Ảnh {images}/{scenes.length}
          </TabsTrigger>
          <TabsTrigger value="videos">
            <Film /> Video {videos}/{scenes.length}
          </TabsTrigger>
          <TabsTrigger value="cut">
            <Clapperboard /> Ghép và duyệt
            {render?.status === 'APPROVED' && !outdated && <Check className="text-emerald-400" />}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="script">
          {canEdit && <ScriptStep detail={detail} run={run} />}
        </TabsContent>

        <TabsContent value="images" className="space-y-4">
          {scenes.length === 0 ? (
            <p className="text-muted-foreground text-sm">Cần có kịch bản trước.</p>
          ) : (
            <>
              {canEdit && needImage.length > 0 && (
                <Button disabled={!paid} onClick={() => all(needImage, 'image')}>
                  Tạo {needImage.length} ảnh còn thiếu
                </Button>
              )}
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                {scenes.map((s) => (
                  <div key={s.id} className="space-y-2">
                    <Frame label={`Cảnh ${s.position}`} job={s.imageJob}>
                      {s.imageId && (
                        <img src={assetUrl(s.imageId)} alt="" className="size-full object-cover" />
                      )}
                    </Frame>
                    {canEdit && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!paid || busy(s.imageJob)}
                          onClick={() => void run(() => generate(s, 'image'))}
                        >
                          {s.imageId ? 'Tạo lại' : 'Tạo ảnh'}
                        </Button>
                        <Button asChild variant="outline" size="sm">
                          <label className="cursor-pointer">
                            Tải ảnh lên
                            <input
                              type="file"
                              accept="image/*"
                              className="hidden"
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                if (!file) return;
                                void run(async () =>
                                  send('PUT', `/scenes/${s.id}/image`, {
                                    key: await uploadImage(file),
                                  }),
                                );
                              }}
                            />
                          </label>
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="videos" className="space-y-4">
          {images === 0 ? (
            <p className="text-muted-foreground text-sm">Cần có ảnh trước.</p>
          ) : (
            <>
              {canEdit && needVideo.length > 0 && (
                <Button disabled={!paid} onClick={() => all(needVideo, 'video')}>
                  Tạo {needVideo.length} video còn thiếu
                </Button>
              )}
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                {scenes.map((s) => (
                  <div key={s.id} className="space-y-2">
                    <Frame label={`Cảnh ${s.position}`} job={s.videoJob}>
                      {s.videoId && (
                        <video
                          src={assetUrl(s.videoId)}
                          controls
                          loop
                          playsInline
                          className="size-full object-cover"
                        />
                      )}
                    </Frame>
                    {canEdit && s.imageId && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!paid || busy(s.videoJob)}
                        onClick={() => void run(() => generate(s, 'video'))}
                      >
                        {s.videoId ? 'Tạo lại' : 'Tạo video'}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="cut" className="space-y-4">
          {canEdit && (
            <Button
              disabled={!ready || rendering}
              onClick={() => void run(() => send('POST', `/campaigns/${detail.id}/renders`))}
            >
              {rendering ? 'Đang ghép…' : render ? 'Ghép lại' : 'Ghép phim'}
            </Button>
          )}
          {!ready && (
            <p className="text-muted-foreground text-sm">Mọi cảnh cần có video trước khi ghép.</p>
          )}
          {render?.status === 'FAILED' && (
            <Alert variant="destructive">
              <AlertDescription>{render.error}</AlertDescription>
            </Alert>
          )}
          {render?.outputId && (
            <div className="grid gap-5 md:grid-cols-[16rem_1fr]">
              <video
                src={assetUrl(render.outputId)}
                controls
                playsInline
                className="aspect-[9/16] w-full rounded-xl border bg-black"
              />
              <Card className="self-start">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    Bản ghép {render.version}
                    <Badge variant={render.status === 'REJECTED' ? 'destructive' : 'secondary'}>
                      {RENDER[render.status] ?? render.status}
                    </Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {outdated && (
                    <Alert>
                      <AlertDescription>
                        Có cảnh đã đổi sau bản ghép này. Hãy ghép lại.
                      </AlertDescription>
                    </Alert>
                  )}
                  <ul className="space-y-1 text-sm">
                    {render.qa?.checks.map((c) => (
                      <li key={c.id}>
                        <span className={MARK[c.verdict]}>
                          {c.verdict === 'PASS' ? '✓' : c.verdict === 'WARN' ? '!' : '✕'}
                        </span>{' '}
                        {CHECK[c.id] ?? c.id}: {c.measured}
                      </li>
                    ))}
                  </ul>
                  {render.status === 'AWAITING_APPROVAL' && user.role !== 'EDITOR' && (
                    <Decide failed={render.qa?.verdict === 'FAIL'} id={render.id} run={run} />
                  )}
                  {render.status === 'AWAITING_APPROVAL' && user.role === 'EDITOR' && (
                    <p className="text-muted-foreground text-sm">
                      Chờ người duyệt (Approver hoặc Admin).
                    </p>
                  )}
                  {render.status === 'APPROVED' && (
                    <Button asChild>
                      <a href={assetUrl(render.outputId)} download={`${detail.name}.mp4`}>
                        Tải video về
                      </a>
                    </Button>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Frame({
  label,
  job,
  children,
}: {
  label: string;
  job: JobState | null;
  children: ReactNode;
}) {
  const working = busy(job);
  return (
    <div className="bg-muted/40 text-muted-foreground relative flex aspect-[9/16] items-center justify-center overflow-hidden rounded-xl border text-xs">
      {children || (!working && <span>{label}</span>)}
      {working && job && (
        <div className="absolute inset-x-0 bottom-0 space-y-1.5 bg-black/80 p-2.5 text-zinc-200">
          <p>
            {job.status === 'RUNNING'
              ? `Đang tạo ${job.progress}%`
              : job.status === 'WAITING_BUDGET'
                ? 'Chờ ngân sách'
                : 'Đang chờ GPU'}
          </p>
          <Progress value={job.progress} />
          {job.error && <p className="text-destructive line-clamp-3">{job.error}</p>}
        </div>
      )}
      {job?.status === 'FAILED' && (
        <p className="text-destructive absolute inset-x-0 bottom-0 line-clamp-4 bg-black/85 p-2.5">
          {job.error ?? 'Lỗi'}
        </p>
      )}
    </div>
  );
}

function ScriptStep({ detail, run }: { detail: Detail; run: Run }) {
  const [draft, setDraft] = useState<Draft[]>();
  const writing = detail.run?.status === 'QUEUED' || detail.run?.status === 'RUNNING';
  const chosen = detail.concepts.find((c) => c.status === 'SELECTED');

  const read = (data: FormData, count: number): Draft[] =>
    Array.from({ length: count }, (_, i) => ({
      keyframePrompt: field(data, `keyframePrompt-${i}`),
      motionPrompt: field(data, `motionPrompt-${i}`),
      voiceLine: field(data, `voiceLine-${i}`),
      durationMs: Number(field(data, `seconds-${i}`)) * 1000,
    }));

  if (draft) {
    return (
      <form
        className="space-y-4"
        onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
          e.preventDefault();
          const scenes = read(new FormData(e.currentTarget), draft.length);
          void run(async () => {
            await send('POST', `/campaigns/${detail.id}/storyboard`, { scenes });
            setDraft(undefined);
          });
        }}
      >
        {draft.map((s, i) => (
          <Card key={i}>
            <CardContent>
              <SceneFields scene={s} index={i} />
            </CardContent>
          </Card>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button>Lưu kịch bản</Button>
          <Button
            type="button"
            variant="outline"
            disabled={draft.length >= 8}
            onClick={(e) => {
              const form = e.currentTarget.form;
              if (form) setDraft([...read(new FormData(form), draft.length), BLANK]);
            }}
          >
            Thêm cảnh
          </Button>
          <Button type="button" variant="ghost" onClick={() => setDraft(undefined)}>
            Bỏ
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => setDraft(DINNER)}>
          Dùng mẫu "bữa tối" (3 cảnh)
        </Button>
        <Button variant="outline" onClick={() => setDraft([BLANK])}>
          Tự viết cảnh
        </Button>
        <Button
          variant="outline"
          disabled={writing}
          onClick={() => void run(() => send('POST', `/campaigns/${detail.id}/concepts:generate`))}
        >
          {writing ? 'Claude đang làm…' : 'Nhờ Claude gợi ý 5 concept'}
        </Button>
      </div>
      {detail.run?.status === 'FAILED' && (
        <Alert variant="destructive">
          <AlertDescription>{detail.run.error}</AlertDescription>
        </Alert>
      )}

      {detail.concepts.length > 1 && (
        <div className="grid gap-3 md:grid-cols-2">
          {detail.concepts.map((k) => (
            <Card key={k.id} className={k.status === 'SELECTED' ? 'border-primary/60' : ''}>
              <CardHeader>
                <CardTitle className="text-base">{k.content.title}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-primary text-sm">{k.content.hook}</p>
                <p className="text-muted-foreground text-sm">{k.content.narrative}</p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={k.status === 'SELECTED'}
                  onClick={() => void run(() => send('POST', `/concepts/${k.id}/select`))}
                >
                  {k.status === 'SELECTED' ? 'Đã chọn' : 'Chọn'}
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {chosen && detail.scenes.length === 0 && (
        <Button
          disabled={writing}
          onClick={() => void run(() => send('POST', `/concepts/${chosen.id}/storyboard:generate`))}
        >
          Claude viết kịch bản cho concept đã chọn
        </Button>
      )}

      {detail.scenes.length > 0 && (
        <div className="space-y-4">
          {detail.scenes.map((s) => (
            <Card key={`${s.id}-${s.keyframePrompt}-${s.motionPrompt}-${s.durationMs}`}>
              <CardContent>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const [scene] = read(new FormData(e.currentTarget), 1);
                    void run(() => send('PATCH', `/scenes/${s.id}`, scene));
                  }}
                >
                  <SceneFields scene={s} index={0} number={s.position} />
                  <Button variant="outline" size="sm">
                    Lưu cảnh {s.position}
                  </Button>
                </form>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

function SceneFields({ scene, index, number }: { scene: Draft; index: number; number?: number }) {
  const seconds = scene.durationMs / 1000;
  const options = [1, 2, 3, 4, 5];
  if (!options.includes(seconds)) options.push(seconds);
  return (
    <div className="space-y-3">
      <p className="text-primary text-sm font-medium">Cảnh {number ?? index + 1}</p>
      <div className="space-y-2">
        <Label>Ảnh đầu (tiếng Anh)</Label>
        <Textarea
          rows={2}
          name={`keyframePrompt-${index}`}
          defaultValue={scene.keyframePrompt}
          required
        />
      </div>
      <div className="space-y-2">
        <Label>Chuyển động (tiếng Anh)</Label>
        <Input name={`motionPrompt-${index}`} defaultValue={scene.motionPrompt} required />
      </div>
      <div className="flex gap-3">
        <div className="grow space-y-2">
          <Label>Phụ đề (tiếng Việt)</Label>
          <Input name={`voiceLine-${index}`} defaultValue={scene.voiceLine ?? ''} />
        </div>
        <div className="w-24 space-y-2">
          <Label>Giây</Label>
          <Select name={`seconds-${index}`} defaultValue={String(seconds)}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((v) => (
                <SelectItem key={v} value={String(v)}>
                  {v}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}

function Decide({ id, failed, run }: { id: string; failed: boolean; run: Run }) {
  const [reason, setReason] = useState('');
  const decide = (decision: string) =>
    void run(() => send('POST', `/renders/${id}/decision`, { decision, overrideReason: reason }));
  return (
    <div className="space-y-2">
      {failed && (
        <Input
          placeholder="Kiểm tra chất lượng không đạt. Ghi lý do nếu vẫn duyệt"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      )}
      <div className="flex gap-2">
        <Button onClick={() => decide('APPROVED')}>Duyệt</Button>
        <Button variant="outline" onClick={() => decide('REJECTED')}>
          Từ chối
        </Button>
      </div>
    </div>
  );
}
