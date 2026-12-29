import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { useEventStream, type StreamEvent } from './hooks';

type StreamState = {
  connected: boolean;
  tick: any | null;
  lastEvent: StreamEvent | null;
  pulse: number;
};

const StreamCtx = createContext<StreamState>({ connected: false, tick: null, lastEvent: null, pulse: 0 });

// Single shared SSE connection for the whole dashboard.
export function StreamProvider({ children }: { children: ReactNode }) {
  const [tick, setTick] = useState<any | null>(null);
  const [lastEvent, setLastEvent] = useState<StreamEvent | null>(null);
  const [pulse, setPulse] = useState(0);

  const connected = useEventStream((e) => {
    setLastEvent(e);
    if (e.type === 'tick') {
      setTick(e.data);
      setPulse((p) => p + 1);
    } else if (e.type === 'trade' || e.type === 'event') {
      setPulse((p) => p + 1);
    }
  });

  const value = useMemo<StreamState>(
    () => ({ connected, tick, lastEvent, pulse }),
    [connected, tick, lastEvent, pulse]
  );
  return <StreamCtx.Provider value={value}>{children}</StreamCtx.Provider>;
}

export function useStream(): StreamState {
  return useContext(StreamCtx);
}
