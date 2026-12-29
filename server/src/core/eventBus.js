// In-process event bus. Used by the SSE stream and by future AI agents that
// want to subscribe to engine activity.
import { EventEmitter } from 'node:events';

class EventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(200);
  }

  publish(type, data = {}) {
    const event = { type, ts: Date.now(), data };
    this.emit('message', event);
    this.emit(type, event);
    return event;
  }

  subscribe(handler) {
    this.on('message', handler);
    return () => this.off('message', handler);
  }
}

export const eventBus = new EventBus();
