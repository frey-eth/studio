'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { api, usd, type Budget, type GpuType, type Session, type User } from './api';
import { Gate } from './gate';
import { useLiveReload, useSession } from './session';

interface Studio {
  user: User;
  canEdit: boolean;
  /** Chosen GPU type; '' lets the system take any that is in stock. */
  gpu: string;
  /** The user has agreed, in this tab, that generating rents a real GPU. */
  paid: boolean;
  act: (work: () => Promise<unknown>) => Promise<void>;
}

const Context = createContext<Studio | undefined>(undefined);

export function useStudio(): Studio {
  const studio = useContext(Context);
  if (!studio) throw new Error('useStudio needs <Shell>');
  return studio;
}

const short = (id: string) =>
  id.replace('NVIDIA ', '').replace('GeForce ', '').replace(' Generation', '');

const PHASE: Record<string, string> = {
  REQUESTED: 'đang thuê máy',
  STARTING: 'đang khởi động',
  RUNNING: 'đang chạy',
  STOPPING: 'đang tắt',
};

const fail = (cause: unknown) =>
  toast.error(cause instanceof Error ? cause.message : 'Thao tác thất bại');

export function Shell({ active, children }: { active: string; children: ReactNode }) {
  const { user, problem, retry } = useSession();
  const [budget, setBudget] = useState<Budget>();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [types, setTypes] = useState<GpuType[]>([]);
  const [gpu, setGpu] = useState('');
  const [paid, setPaid] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [b, s] = await Promise.all([
        api<Budget>('/budget'),
        api<{ items: Session[] }>('/gpu/sessions'),
      ]);
      setBudget(b);
      setSessions(s.items);
    } catch (cause) {
      fail(cause);
    }
  }, []);

  const signedIn = user !== undefined;
  useEffect(() => {
    if (!signedIn) return;
    setGpu(localStorage.getItem('gpu') ?? '');
    setPaid(sessionStorage.getItem('paid') === 'yes');
    void refresh();
    api<{ items: GpuType[] }>('/gpu/types')
      .then((r) => setTypes(r.items))
      .catch(fail);
  }, [signedIn, refresh]);
  useLiveReload(signedIn, ['gpu.session', 'job.updated'], () => void refresh());

  if (!user) return <Gate problem={problem} retry={retry} />;

  const act = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (cause) {
      fail(cause);
    }
    await refresh();
  };
  const live = sessions.find((s) => s.status !== 'CLOSED');
  const used = budget ? Number(budget.spentMicros) + Number(budget.reservedMicros) : 0;

  return (
    <Context value={{ user, canEdit: user.role !== 'APPROVER', gpu, paid, act }}>
      <header className="bg-background/85 sticky top-0 z-10 border-b backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <a href="/" className="font-semibold tracking-tight">
            <span className="text-primary">●</span> Yelio Studio
          </a>
          <nav className="flex gap-1 text-sm">
            {[
              ['/', 'Dự án'],
              ['/quick', 'Video nhanh'],
            ].map(([href, label]) => (
              <Button
                key={href}
                asChild
                variant={active === href ? 'secondary' : 'ghost'}
                size="sm"
              >
                <a href={href}>{label}</a>
              </Button>
            ))}
          </nav>
          <div className="ml-auto flex flex-wrap items-center gap-3 text-sm">
            <div className="text-muted-foreground flex items-center gap-2">
              GPU
              <Select
                value={gpu || 'auto'}
                onValueChange={(v) => {
                  const next = v === 'auto' ? '' : v;
                  setGpu(next);
                  localStorage.setItem('gpu', next);
                }}
              >
                <SelectTrigger size="sm" className="w-60">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Tự động (máy nào còn)</SelectItem>
                  {types.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {short(t.id)}
                      {t.approxHourlyUsd ? ` · ~$${t.approxHourlyUsd}/giờ` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {budget && (
              <span
                title={`Đang giữ trước ${usd(budget.reservedMicros)}`}
                className="text-muted-foreground"
              >
                {usd(used.toString())} / {usd(budget.limitMicros)}
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              title={user.email}
              onClick={() =>
                void act(async () => {
                  await api('/auth/logout', { method: 'POST' });
                  window.location.assign('/login');
                })
              }
            >
              Đăng xuất
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-4 py-6">
        {live && (
          <Card className="flex-row flex-wrap items-center gap-3 border-emerald-400/30 px-5 py-3 text-sm">
            <span className="size-2 animate-pulse rounded-full bg-emerald-400" />
            <span>
              {short(live.gpuType)} {PHASE[live.status] ?? live.status} ·{' '}
              {usd(live.hourlyRateMicros)}/giờ
              {live.status === 'STARTING' && ' · máy mới cần khoảng 10 phút để sẵn sàng'}
            </span>
            {user.role === 'ADMIN' && (
              <Button
                variant="outline"
                size="sm"
                className="text-destructive ml-auto"
                onClick={() =>
                  void act(() => api(`/gpu/sessions/${live.id}/stop`, { method: 'POST' }))
                }
              >
                Dừng GPU và hủy job đang chờ
              </Button>
            )}
          </Card>
        )}
        {user.role !== 'APPROVER' && (
          <Label className="text-muted-foreground font-normal">
            <Checkbox
              checked={paid}
              onCheckedChange={(v) => {
                setPaid(v === true);
                sessionStorage.setItem('paid', v === true ? 'yes' : '');
              }}
            />
            Tôi đồng ý thuê GPU thật khi bấm tạo ảnh hoặc video (tốn tiền)
          </Label>
        )}
        {children}
      </main>
    </Context>
  );
}
