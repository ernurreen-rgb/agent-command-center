import { randomBytes } from 'node:crypto';

const MAX_BUFFERED_EVENTS = 200;
export const TASK_EVENT = 'app.message.created';

export interface BridgeEvent {
  eventId: string;
  name: typeof TASK_EVENT;
  timestamp: string;
  data: Record<string, string>;
  cursor: string;
}

/** An ephemeral, single-audience replay window. A cursor never crosses agents or server instances. */
export class BridgeEventWindow {
  private readonly eventEpoch = randomBytes(12).toString('hex');
  private seq = 0;
  private evictedUpToSeq = 0;
  private readonly entries: { seq: number; event: BridgeEvent }[] = [];

  private cursor(seq: number) { return `cur_${this.eventEpoch}_${seq}`; }
  get latestCursor() { return this.seq ? this.cursor(this.seq) : null; }

  sequenceOf(eventId:string) { return this.entries.find(x=>x.event.eventId===eventId)?.seq; }

  append(data: Record<string, string>): BridgeEvent {
    const seq = ++this.seq;
    const event = { eventId: 'evt_' + randomBytes(8).toString('hex'), name: TASK_EVENT,
      timestamp: new Date().toISOString(), data, cursor: this.cursor(seq) } as const;
    this.entries.push({ seq, event });
    if (this.entries.length > MAX_BUFFERED_EVENTS) this.evictedUpToSeq = this.entries.shift()!.seq;
    return event;
  }

  poll(cursor: string | null | undefined, channel: string | undefined, maxEvents: number) {
    let after = this.evictedUpToSeq;
    let truncated = false;
    if (cursor != null) {
      const match = /^cur_([0-9a-f]+)_(0|[1-9]\d*)$/.exec(cursor);
      const seq = match ? Number(match[2]) : NaN;
      if (match?.[1] === this.eventEpoch && Number.isSafeInteger(seq) && seq >= after && seq <= this.seq) after = seq;
      else truncated = true;
    }
    const matching = this.entries.filter(x => x.seq > after && (channel === undefined || x.event.data.channel === channel));
    const events = matching.slice(0, maxEvents).map(x => x.event);
    const hasMore = matching.length > events.length;
    // Skip non-matching entries too; a poll with no results still makes progress.
    return { events, cursor: hasMore ? events[events.length - 1].cursor : this.latestCursor, truncated, hasMore, nextPollMs: 5000 };
  }
}
