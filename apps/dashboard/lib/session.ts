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
    const stream = new EventSource('/api/v1/events');
    for (const name of names.split(',')) stream.addEventListener(name, () => latest.current(name));
    const timer = setInterval(() => {
      if (stream.readyState !== EventSource.OPEN && !document.hidden) latest.current('poll');
    }, 15_000);
    return () => {
      stream.close();
      clearInterval(timer);
    };
  }, [enabled, names]);
}
