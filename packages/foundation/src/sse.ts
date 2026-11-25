// Server-Sent Events decoder (WHATWG text/event-stream, the subset we consume).
// Pure and framework-free: the observer and client adapters share it.

export interface SseEvent {
  /** Event name; defaults to "message". */
  event: string;
  /** Data lines joined with "\n" (no trailing newline). */
  data: string;
  id?: string;
  retry?: number;
}

/**
 * Incremental SSE decoder. Feed arbitrary text chunks; complete events are returned
 * as soon as their terminating blank line arrives. An event that never terminates is
 * discarded on end(), as the spec requires.
 */
export class SseDecoder {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private retryMs: number | undefined;

  push(chunk: string): SseEvent[] {
    if (chunk.length === 0) return [];
    this.buffer += chunk;
    const out: SseEvent[] = [];
    // Hold a trailing CR: the next chunk may start with LF and the pair is one break.
    let text = this.buffer;
    // A trailing CR is held in the buffer: the next chunk may start with LF (one break)
    // or with anything else (a bare CR line break).
    const heldCr = text.endsWith('\r');
    if (heldCr) text = text.slice(0, -1);
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    for (;;) {
      const nl = text.indexOf('\n');
      if (nl < 0) break;
      const line = text.slice(0, nl);
      text = text.slice(nl + 1);
      const dispatched = this.line(line);
      if (dispatched) out.push(dispatched);
    }
    this.buffer = heldCr ? text + '\r' : text;
    return out;
  }

  /** Signals end of stream; an unterminated event is dropped and all state cleared. */
  end(): void {
    this.buffer = '';
    this.eventName = '';
    this.dataLines = [];
  }

  /** The most recent event id seen, for Last-Event-ID reconnects. */
  get lastEventId(): string | undefined {
    return this.lastId;
  }

  private line(raw: string): SseEvent | null {
    if (raw.length === 0) return this.dispatch();
    if (raw.startsWith(':')) return null;

    const colon = raw.indexOf(':');
    const field = colon < 0 ? raw : raw.slice(0, colon);
    let value = colon < 0 ? '' : raw.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'event':
        this.eventName = value;
        return null;
      case 'data':
        this.dataLines.push(value);
        return null;
      case 'id':
        if (!value.includes('\0')) this.lastId = value;
        return null;
      case 'retry': {
        if (/^\d+$/.test(value)) this.retryMs = Number(value);
        return null;
      }
      default:
        return null;
    }
  }

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      return null;
    }
    const event: SseEvent = {
      event: this.eventName === '' ? 'message' : this.eventName,
      data: this.dataLines.join('\n'),
      ...(this.lastId !== undefined ? { id: this.lastId } : {}),
      ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
    };
    this.eventName = '';
    this.dataLines = [];
    return event;
  }
}
