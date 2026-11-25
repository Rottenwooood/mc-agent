// Instance-local alert mailbox (spec §3.4): consumed by the next tool response.
import type { WatchAlert } from '@mc-agent/schema';

export class AlertMailbox {
  private readonly items: WatchAlert[] = [];

  push(alert: WatchAlert): void {
    this.items.push(alert);
    while (this.items.length > 256) this.items.shift();
  }

  drain(): WatchAlert[] {
    return this.items.splice(0);
  }

  get size(): number {
    return this.items.length;
  }
}
