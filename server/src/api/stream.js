// Server-Sent Events stream: pushes engine ticks, trades and log events to the UI.
import { Router } from 'express';
import { eventBus } from '../core/eventBus.js';
import { getEngineStatus } from '../services/tradingEngine.js';

const router = Router();

router.get('/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const send = (name, payload) => {
    try {
      res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* socket already gone */
    }
  };

  send('hello', { ts: Date.now(), engine: getEngineStatus() });

  const unsubscribe = eventBus.subscribe((event) => {
    send(event?.type || 'event', event);
  });
  const heartbeat = setInterval(() => {
    try {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      /* ignore */
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

export default router;
