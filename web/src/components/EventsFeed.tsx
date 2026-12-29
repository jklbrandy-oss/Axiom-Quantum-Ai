import { cx, fmtTime } from '../lib/format';

export type FeedEvent = {
  id?: number;
  ts: number;
  level?: string;
  category?: string;
  message: string;
};

export function EventsFeed({ events }: { events: FeedEvent[] }) {
  if (!events || events.length === 0) return <div className="empty">No activity yet.</div>;
  return (
    <div className="feed">
      {events.map((e, i) => (
        <div
          key={e.id ?? `${e.ts}-${i}`}
          className={cx('feed-item', e.level === 'warn' && 'warn', e.level === 'error' && 'error')}
        >
          <span className="feed-time">{fmtTime(e.ts)}</span>
          <span className={cx('feed-cat', e.category)}>{(e.category || 'system').slice(0, 8)}</span>
          <span className="feed-msg">{e.message}</span>
        </div>
      ))}
    </div>
  );
}
