import { useEffect, useState } from 'react';

// The frontend talks only to its own backend, by relative /v1 URLs and polling (spec §7.8).
const pollMs = 5000;

export interface Organization {
  id: string;
  name: string;
  role: 'bi' | 'bank';
  modules: string[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Product {
  id: string;
  name: string;
  createdAt: string;
}

/** RFC 9457 Problem Details as the backend returns them. */
export interface Problem {
  title: string;
  status: number;
  detail?: string;
  correlationId?: string;
}

type State<T> = { data?: T; problem?: Problem };

/** Fetches `path` now and every few seconds while mounted. */
export function usePoll<T>(path: string): State<T> {
  const [state, setState] = useState<State<T>>({});

  useEffect(() => {
    let active = true;
    const load = async () => {
      let next: State<T>;
      try {
        const res = await fetch(path, { headers: { accept: 'application/json' } });
        next = res.ok ? { data: (await res.json()) as T } : { problem: (await res.json()) as Problem };
      } catch {
        next = { problem: { title: 'Backend unreachable', status: 0 } };
      }
      if (active) setState(next);
    };
    void load();
    const timer = setInterval(load, pollMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [path]);

  return state;
}
