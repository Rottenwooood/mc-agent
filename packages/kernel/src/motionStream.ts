import type { ActionResult, MotionStreamRequest, Receipt } from '@mc-agent/schema';
import { MOTION_STREAM_GRACE_MS } from '@mc-agent/schema';

type Batch = {
  request: MotionStreamRequest;
  resolve: (result: ActionResult) => void;
};

interface Session {
  id: string;
  pending?: Batch;
  wake?: () => void;
  cancel?: () => void;
  done?: Promise<ActionResult>;
  closing: boolean;
}

export class MotionStream {
  private session?: Session;

  constructor(
    private readonly execute: (run: (signal: AbortSignal, cancel: () => void) => Promise<Receipt>) => Promise<ActionResult>,
    private readonly drive: (request: MotionStreamRequest, signal: AbortSignal) => Promise<Receipt>,
    private readonly clean: () => Promise<void>,
    private readonly report: (receipt: Receipt, streamId: string) => ActionResult,
  ) {}

  submit(request: MotionStreamRequest): Promise<ActionResult> {
    const current = this.session;
    if (current) {
      if (current.id !== request.streamId || current.pending || current.closing) {
        return Promise.resolve(this.report({ accepted: false, code: 'busy', detail: 'stream busy or next batch already queued' }, request.streamId));
      }
      return new Promise((resolve) => {
        current.pending = { request, resolve };
        current.wake?.();
      });
    }
    return new Promise((resolve) => {
      const session: Session = { id: request.streamId, closing: false };
      this.session = session;
      let batch: Batch | undefined = { request, resolve };
      session.done = this.execute(async (signal, cancel) => {
        session.cancel = cancel;
        while (batch && !signal.aborted && !session.closing) {
          const receipt = await this.drive({ ...batch.request, holdTail: true }, signal);
          if (!receipt.accepted || signal.aborted || session.closing) {
            if (!signal.aborted) await this.clean();
            return receipt;
          }
          if (session.pending || batch.request.holdTail) {
            batch.resolve(this.report(receipt, session.id));
            batch = undefined;
            if (!session.pending) await this.wait(session, signal);
            if (!signal.aborted && !session.closing && session.pending) {
              batch = session.pending;
              session.pending = undefined;
              continue;
            }
          }
          break;
        }
        session.closing = true;
        if (!signal.aborted) await this.clean();
        return { accepted: true, code: 'ok' };
      }).then((result) => {
        batch?.resolve({ ...result, data: { streamId: session.id, receipt: result.data } });
        session.pending?.resolve({ ...result, effectStatus: 'unobservable', controlStatus: 'cancelled', reason: 'cancelled' });
        return result;
      }).finally(() => {
        if (this.session === session) this.session = undefined;
      });
    });
  }

  async exit(): Promise<ActionResult | undefined> {
    const session = this.session;
    if (!session) return undefined;
    session.closing = true;
    session.cancel?.();
    session.wake?.();
    return session.done;
  }

  private wait(session: Session, signal: AbortSignal): Promise<void> {
    if (signal.aborted || session.closing || session.pending) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        session.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, MOTION_STREAM_GRACE_MS);
      session.wake = wake;
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}
