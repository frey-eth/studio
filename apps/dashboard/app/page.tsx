'use client';

import { useCallback, useEffect, useState, type SubmitEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { api, field, send } from '../lib/api';
import { Shell, useStudio } from '../lib/shell';

interface Kit {
  id: string;
  name: string;
}
interface Summary {
  id: string;
  name: string;
  status: string;
  createdAt: string;
}

const STAGE: Record<string, string> = {
  DRAFT: 'Mới tạo',
  RESEARCHING: 'Claude đang nghiên cứu',
  CONCEPTS_READY: 'Chờ chọn concept',
  CONCEPT_SELECTED: 'Đã chọn concept',
  STORYBOARD_READY: 'Có kịch bản',
  PRODUCING: 'Đang sản xuất',
};

const DEFAULT_KIT = {
  name: 'Yelio',
  language: 'vi',
  voiceGuide:
    'Yelio là người đồng hành cho những lúc bạn không muốn đi một mình. Giọng ấm áp, tự nhiên, không bao giờ giới thiệu như app hẹn hò.',
  bannedPhrases: [],
};

export default function Home() {
  return (
    <Shell active="/">
      <Projects />
    </Shell>
  );
}

function Projects() {
  const { canEdit, act } = useStudio();
  const [list, setList] = useState<Summary[]>();

  const load = useCallback(
    async () => setList((await api<{ items: Summary[] }>('/campaigns')).items),
    [],
  );
  useEffect(() => {
    void act(load);
  }, [load]);

  function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void act(async () => {
      const kits = (await api<{ items: Kit[] }>('/brand-kits')).items;
      const kit = kits[0] ?? (await send<{ id: string }>('POST', '/brand-kits', DEFAULT_KIT));
      const { id } = await send('POST', '/campaigns', {
        name: field(data, 'name'),
        brandKitId: kit.id,
        objective: field(data, 'objective'),
        brief: { goal: field(data, 'goal'), audience: field(data, 'audience'), durationSec: 15 },
      });
      window.location.assign(`/projects/${id}`);
    });
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[1fr_22rem]">
      <section className="space-y-3">
        <h1 className="text-lg font-semibold">Dự án</h1>
        {list?.length === 0 && (
          <Card>
            <CardContent className="text-muted-foreground text-sm">
              Chưa có dự án. Tạo một dự án để đi từ kịch bản đến video hoàn chỉnh.
            </CardContent>
          </Card>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {list?.map((c) => (
            <a key={c.id} href={`/projects/${c.id}`}>
              <Card className="hover:border-primary/50 transition">
                <CardHeader>
                  <CardTitle className="text-base">{c.name}</CardTitle>
                </CardHeader>
                <CardContent className="flex items-center justify-between text-sm">
                  <Badge variant="secondary">{STAGE[c.status] ?? c.status}</Badge>
                  <span className="text-muted-foreground">
                    {new Date(c.createdAt).toLocaleDateString('vi-VN')}
                  </span>
                </CardContent>
              </Card>
            </a>
          ))}
        </div>
      </section>

      {canEdit && (
        <Card>
          <CardHeader>
            <CardTitle>Dự án mới</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={create} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="name">Tên</Label>
                <Input id="name" name="name" placeholder="Bữa tối cùng Yelio" required />
              </div>
              <div className="space-y-2">
                <Label>Mục đích</Label>
                <Select name="objective" defaultValue="BRAND_AWARENESS">
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="BRAND_AWARENESS">Nhận biết thương hiệu</SelectItem>
                    <SelectItem value="USER_ACQUISITION">Thu hút người dùng</SelectItem>
                    <SelectItem value="EXPERT_ACQUISITION">Thu hút người đồng hành</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="goal">Muốn video nói điều gì</Label>
                <Textarea
                  id="goal"
                  name="goal"
                  rows={3}
                  minLength={10}
                  defaultValue="Giới thiệu Yelio, người đồng hành cho bữa tối"
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="audience">Người xem</Label>
                <Input
                  id="audience"
                  name="audience"
                  minLength={5}
                  defaultValue="Người trẻ đi làm ở thành phố"
                  required
                />
              </div>
              <Button className="w-full">Tạo dự án</Button>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
