import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet } from './api';

// Polling GET hook. Pass intervalMs <= 0 to fetch only once (or on refresh()).
export function useApi<T = any>(path: string, intervalMs = 5000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const d = await apiGet<T>(path);
        if (!cancelled) {
          setData(d);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Request failed');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    if (intervalMs <= 0) {
      return () => {
        cancelled = true;
      };
    }
    const id = window.setInterval(run, intervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [path, intervalMs, tick]);

  return { data, error, loading, refresh };
}

export type StreamEvent = { type: string; ts: number; data: any };

const STREAM_EVENTS = ['hello', 'tick', 'trade', 'signal', 'event'];

// Server-Sent Events subscription with auto-reconnect (handled by EventSource).
export function useEventStream(onEvent: (e: StreamEvent) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const es = new EventSource('/api/stream');
    const makeHandler = (name: string) => (ev: Event) => {
      const msg = ev as MessageEvent;
      let payload: any = null;
      try {
        payload = JSON.parse(msg.data);
      } catch {
        payload = null;
      }
      if (name === 'hello') {
        setConnected(true);
        cb.current({ type: 'hello', ts: Date.now(), data: payload });
        return;
      }
      cb.current({ type: name, ts: payload?.ts ?? Date.now(), data: payload?.data ?? payload });
    };
    const listeners = STREAM_EVENTS.map((name) => {
      const handler = makeHandler(name) as EventListener;
      es.addEventListener(name, handler);
      return { name, handler };
    });
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    return () => {
      for (const l of listeners) es.removeEventListener(l.name, l.handler);
      es.close();
    };
  }, []);

  return connected;
}

// Ticking clock value for "time ago" labels.
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}
