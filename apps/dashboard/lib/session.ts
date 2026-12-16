'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type User } from './api';

/** Who is signed in. Pages load no other data until this has answered. */
export function useSession() {
  const [user, setUser] = useState<User>();
  const [problem, setProblem] = useState('');

  const check = useCallback(async () => {
    setProblem('');
    try {
      setUser(await api<User>('/auth/me'));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) window.location.replace('/login');
      else setProblem(cause instanceof Error ? cause.message : 'Không tải được dữ liệu');
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  return { user, problem, retry: () => void check() };
}

// One event stream per tab, shared by every component that listens.
let stream: EventSource | undefined;
let listeners = 0;

/**
 * Reloads when the server announces one of `events`. Polls only while the event
 * stream is down, and never for a hidden tab.
 */
export function useLiveReload(enabled: boolean, events: string[], reload: (event: string) => void) {
  const latest = useRef(reload);
  latest.current = reload;
  const names = events.join(',');

  useEffect(() => {
    if (!enabled) return;
    const source = (stream ??= new EventSource('/api/v1/events'));
    listeners += 1;
    const handle = (event: Event) => latest.current(event.type);
    for (const name of names.split(',')) source.addEventListener(name, handle);
    const timer = setInterval(() => {
      if (source.readyState !== EventSource.OPEN && !document.hidden) latest.current('poll');
    }, 15_000);
    return () => {
      for (const name of names.split(',')) source.removeEventListener(name, handle);
      clearInterval(timer);
      listeners -= 1;
      if (listeners === 0) {
        source.close();
        stream = undefined;
      }
    };
  }, [enabled, names]);
}
