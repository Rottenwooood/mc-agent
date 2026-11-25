// JSON-Lines framing for the client-mod control socket.
// Pure, incremental, and tolerant of partial lines; malformed lines are reported, not thrown.

export interface JsonLinesBatch {
  /** Successfully parsed values, in arrival order. */
  values: unknown[];
  /** Lines that were not valid JSON (trailing CR/whitespace trimmed). */
  invalid: string[];
}

export class JsonLinesDecoder {
  private buffer = '';

  push(chunk: string): JsonLinesBatch {
    const values: unknown[] = [];
    const invalid: string[] = [];
    if (chunk.length === 0) return { values, invalid };

    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) break;
      const raw = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim().length === 0) continue;
      try {
        values.push(JSON.parse(line) as unknown);
      } catch {
        invalid.push(line);
      }
    }
    return { values, invalid };
  }

  /** Parses a final line that was not newline-terminated. */
  end(): JsonLinesBatch {
    const line = this.buffer.trim();
    this.buffer = '';
    if (line.length === 0) return { values: [], invalid: [] };
    try {
      return { values: [JSON.parse(line) as unknown], invalid: [] };
    } catch {
      return { values: [], invalid: [line] };
    }
  }
}

/** One JSON value plus the newline that terminates it. */
export function encodeJsonLine(value: unknown): string {
  return JSON.stringify(value) + '\n';
}
