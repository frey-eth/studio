import type { Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type { WorkflowGraph } from '../workflows.js';
import { closeServer, listen, readBody, reply } from './server.js';

/** Enough of the ComfyUI HTTP and WebSocket API to exercise the provider. */
export class FakeComfy {
  url = '';
  ready = true;
  /** Number of queue polls a job stays "running". */
  runningPolls = 1;
  failNext = false;
  /** When set, requests to matching paths answer 503. */
  outage: string | undefined;
  /** Starts an outage right after the next accepted submission. */
  outageAfterSubmit: string | undefined;
  readonly submissions: { promptId: string; graph: WorkflowGraph }[] = [];
  readonly uploads: string[] = [];
  private readonly jobs = new Map<string, { polls: number; fail: boolean; prefix: string }>();
  private server: Server | undefined;
  private sockets: WebSocketServer | undefined;

  async start(): Promise<this> {
    const { server, url } = await listen(async (req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://fake');
      if (this.outage && pathname.startsWith(this.outage)) return reply(res, 503);
      if (!this.ready) return reply(res, 503);

      if (pathname === '/system_stats') return reply(res, 200, {});
      if (pathname === '/upload/image') {
        const name = /filename="([^"]+)"/.exec((await readBody(req)).toString('latin1'))?.[1];
        if (!name) return reply(res, 400);
        this.uploads.push(name);
        return reply(res, 200, { name, subfolder: '', type: 'input' });
      }
      if (pathname === '/prompt') {
        const body = JSON.parse((await readBody(req)).toString()) as {
          prompt_id: string;
          prompt: WorkflowGraph;
        };
        const save = Object.values(body.prompt).find((n) => n.class_type.startsWith('Save'));
        this.submissions.push({ promptId: body.prompt_id, graph: body.prompt });
        this.jobs.set(body.prompt_id, {
          polls: this.runningPolls,
          fail: this.failNext,
          prefix: `${String(save?.inputs.filename_prefix)}.${save?.class_type === 'SaveVideo' ? 'mp4' : 'png'}`,
        });
        this.failNext = false;
        this.outage = this.outageAfterSubmit ?? this.outage;
        this.outageAfterSubmit = undefined;
        this.broadcast({ type: 'progress', data: { value: 1, max: 2, prompt_id: body.prompt_id } });
        return reply(res, 200, { prompt_id: body.prompt_id, number: 1, node_errors: {} });
      }
      if (pathname === '/queue') {
        const running: unknown[][] = [];
        for (const [id, job] of this.jobs) {
          if (job.polls > 0) {
            job.polls--;
            running.push([0, id]);
          }
        }
        return reply(res, 200, { queue_running: running, queue_pending: [] });
      }
      if (pathname.startsWith('/history/')) {
        const id = pathname.slice('/history/'.length);
        const job = this.jobs.get(id);
        if (!job) return reply(res, 200, {});
        const file = { filename: job.prefix.split('/').pop(), subfolder: '', type: 'output' };
        return reply(res, 200, {
          [id]: {
            outputs: job.fail ? {} : { '58': { images: [file] } },
            status: {
              status_str: job.fail ? 'error' : 'success',
              completed: !job.fail,
              messages: job.fail ? [['execution_error', { exception_message: 'boom' }]] : [],
            },
          },
        });
      }
      if (pathname === '/view') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return void res.end(Buffer.from('fake-media-bytes'));
      }
      if (pathname === '/interrupt') return reply(res, 200, {});
      return reply(res, 404);
    });
    this.server = server;
    this.url = url;
    this.sockets = new WebSocketServer({ server, path: '/ws' });
    return this;
  }

  private broadcast(message: unknown): void {
    for (const socket of this.sockets?.clients ?? []) socket.send(JSON.stringify(message));
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets?.clients ?? []) socket.terminate();
    this.sockets?.close();
    if (this.server) await closeServer(this.server);
  }
}
