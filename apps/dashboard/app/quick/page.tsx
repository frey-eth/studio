'use client';

import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { api, assetUrl, field, send, uploadImage, usd, type Job } from '../../lib/api';
import { useLiveReload } from '../../lib/session';
import { Shell, useStudio } from '../../lib/shell';

const STATUS: Record<string, string> = {
  QUEUED: 'Đang chờ',
  WAITING_BUDGET: 'Chờ ngân sách',
  SUBMITTED: 'Đã gửi GPU',
  RUNNING: 'Đang tạo',
  SUCCEEDED: 'Xong',
  FAILED: 'Lỗi',
  CANCELLED: 'Đã hủy',
};
const ACTIVE = ['QUEUED', 'WAITING_BUDGET', 'SUBMITTED', 'RUNNING'];

export default function Quick() {
  return (
    <Shell active="/quick">
      <Videos />
    </Shell>
  );
}

function Videos() {
  const { canEdit, gpu, paid, act } = useStudio();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => setJobs((await api<{ items: Job[] }>('/jobs')).items), []);
  useEffect(() => {
    void act(load);
  }, [load]);
  useLiveReload(true, ['job.updated'], () => void act(load));

  const run = (work: () => Promise<unknown>) =>
    void act(async () => {
      await work();
      await load();
    });

  async function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('image');
    if (!(file instanceof File)) return;
    setBusy(true);
    try {
      const inputImageKey = await uploadImage(file);
      await api('/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': `web-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        },
        body: JSON.stringify({
          kind: 'IMAGE_TO_VIDEO',
          gpuType: gpu,
          params: {
            prompt: field(data, 'prompt'),
            seed: Math.floor(Math.random() * 2 ** 31),
            inputImageKey,
            lengthFrames: Number(field(data, 'frames')),
          },
        }),
      });
      form.reset();
      toast.success('Đã gửi job');
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Không gửi được');
    }
    setBusy(false);
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[22rem_1fr]">
      {canEdit && (
        <Card>
          <CardHeader>
            <CardTitle>Một clip từ một ảnh</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void create(e)} className="space-y-3">
              <Input type="file" name="image" accept="image/*" required />
              <Textarea
                name="prompt"
                rows={3}
                placeholder="Mô tả chuyển động (tiếng Anh)"
                required
              />
              <Select name="frames" defaultValue="25">
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25">1 giây (thử, rẻ)</SelectItem>
                  <SelectItem value="49">2 giây</SelectItem>
                  <SelectItem value="73">3 giây</SelectItem>
                  <SelectItem value="121">5 giây</SelectItem>
                </SelectContent>
              </Select>
              <Button className="w-full" disabled={busy || !paid}>
                {busy ? 'Đang gửi…' : 'Tạo video'}
              </Button>
              <p className="text-muted-foreground text-xs">
                Ảnh được cắt giữa về khổ dọc 704×1280. Tick đồng ý thuê GPU ở phía trên để bật nút.
              </p>
            </form>
          </CardContent>
        </Card>
      )}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-3">
        {jobs.map((job) => {
          const output = job.outputs[0];
          return (
            <article key={job.id} className="space-y-2">
              <div className="bg-muted/40 relative flex aspect-[9/16] items-center justify-center overflow-hidden rounded-xl border text-center text-xs">
                {output?.mimeType.startsWith('video/') ? (
                  <video
                    src={assetUrl(output.id)}
                    controls
                    loop
                    playsInline
                    className="size-full object-cover"
                  />
                ) : output ? (
                  <img src={assetUrl(output.id)} alt="" className="size-full object-cover" />
                ) : (
                  <div className="w-3/4 space-y-2">
                    <p className="text-muted-foreground">{STATUS[job.status] ?? job.status}</p>
                    {job.status === 'RUNNING' && <Progress value={job.progress} />}
                  </div>
                )}
              </div>
              <div className="flex items-center justify-between text-xs">
                <Badge variant={job.status === 'FAILED' ? 'destructive' : 'secondary'}>
                  {STATUS[job.status] ?? job.status}
                  {job.cancelling && ' (đang hủy)'}
                </Badge>
                <span className="text-muted-foreground">
                  {job.actualMicros ? usd(job.actualMicros) : ''}
                </span>
              </div>
              <p className="text-muted-foreground line-clamp-2 text-xs">{job.params.prompt}</p>
              {job.errorMessage && job.status !== 'SUCCEEDED' && (
                <p className="text-destructive line-clamp-3 text-xs">{job.errorMessage}</p>
              )}
              <div className="flex gap-2">
                {canEdit && ACTIVE.includes(job.status) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => run(() => send('POST', `/jobs/${job.id}/cancel`))}
                  >
                    Hủy
                  </Button>
                )}
                {canEdit && ['FAILED', 'CANCELLED'].includes(job.status) && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!paid}
                    onClick={() => run(() => send('POST', `/jobs/${job.id}/retry`))}
                  >
                    Thử lại
                  </Button>
                )}
                {output && (
                  <Button asChild variant="outline" size="sm">
                    <a
                      href={assetUrl(output.id)}
                      download={`${job.id}.${output.mimeType.split('/')[1]}`}
                    >
                      Tải về
                    </a>
                  </Button>
                )}
              </div>
            </article>
          );
        })}
        {jobs.length === 0 && <p className="text-muted-foreground text-sm">Chưa có video nào.</p>}
      </section>
    </div>
  );
}
