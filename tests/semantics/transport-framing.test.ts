import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { JsonLinesDecoder, SseDecoder, TimeoutPortError, encodeJsonLine, getJson } from '@mc-agent/foundation';

describe('SseDecoder', () => {
  it('parses one complete event', () => {
    const d = new SseDecoder();
    expect(d.push('event: self_tick\ndata: {"tick":1}\n\n')).toEqual([
      { event: 'self_tick', data: '{"tick":1}' },
    ]);
  });

  it('defaults the event name to message', () => {
    const d = new SseDecoder();
    expect(d.push('data: hi\n\n')).toEqual([{ event: 'message', data: 'hi' }]);
  });

  it('joins multiple data lines with a newline', () => {
    const d = new SseDecoder();
    expect(d.push('event: x\ndata: a\ndata: b\ndata:\n\n')).toEqual([{ event: 'x', data: 'a\nb\n' }]);
  });

  it('ignores comments and unknown fields', () => {
    const d = new SseDecoder();
    expect(d.push(': keepalive\nfoo: bar\ndata: ok\n\n')).toEqual([{ event: 'message', data: 'ok' }]);
  });

  it('handles a line split across chunks', () => {
    const d = new SseDecoder();
    expect(d.push('event: sel')).toEqual([]);
    expect(d.push('f_tick\ndata: {"a"')).toEqual([]);
    expect(d.push(':1}\n\n')).toEqual([{ event: 'self_tick', data: '{"a":1}' }]);
  });

  it('handles CRLF, including a split between CR and LF', () => {
    const d = new SseDecoder();
    expect(d.push('data: one\r')).toEqual([]);
    expect(d.push('\ndata: two\r\n\r\n')).toEqual([{ event: 'message', data: 'one\ntwo' }]);
  });

  it('treats a bare CR split across chunks as one line break', () => {
    const d = new SseDecoder();
    expect(d.push('data: one\r')).toEqual([]);
    expect(d.push('data: two\n\n')).toEqual([{ event: 'message', data: 'one\ntwo' }]);
  });

  it('dispatches nothing for an event with no data', () => {
    const d = new SseDecoder();
    expect(d.push('event: x\n\n')).toEqual([]);
    expect(d.push('data: y\n\n')).toEqual([{ event: 'message', data: 'y' }]);
  });

  it('tracks id and retry, and exposes lastEventId', () => {
    const d = new SseDecoder();
    expect(d.push('id: 42\nretry: 1500\ndata: a\n\n')).toEqual([
      { event: 'message', data: 'a', id: '42', retry: 1500 },
    ]);
    expect(d.lastEventId).toBe('42');
  });

  it('ignores a non-numeric retry and a NUL id', () => {
    const d = new SseDecoder();
    expect(d.push('retry: soon\nid: a\0b\ndata: a\n\n')).toEqual([{ event: 'message', data: 'a' }]);
    expect(d.lastEventId).toBeUndefined();
  });

  it('drops an unterminated event on end()', () => {
    const d = new SseDecoder();
    expect(d.push('data: partial')).toEqual([]);
    d.end();
    expect(d.push('data: fresh\n\n')).toEqual([{ event: 'message', data: 'fresh' }]);
  });

  it('dispatches in order when several events arrive together', () => {
    const d = new SseDecoder();
    const events = d.push('data: 1\n\ndata: 2\n\ndata: 3\n\n');
    expect(events.map((e) => e.data)).toEqual(['1', '2', '3']);
  });
});

describe('JsonLinesDecoder', () => {
  it('parses several values from one chunk', () => {
    const d = new JsonLinesDecoder();
    expect(d.push('{"id":1}\n{"id":2}\n')).toEqual({ values: [{ id: 1 }, { id: 2 }], invalid: [] });
  });

  it('buffers a partial line across chunks', () => {
    const d = new JsonLinesDecoder();
    expect(d.push('{"id":')).toEqual({ values: [], invalid: [] });
    expect(d.push('7}\n')).toEqual({ values: [{ id: 7 }], invalid: [] });
  });

  it('accepts CRLF and skips blank lines', () => {
    const d = new JsonLinesDecoder();
    expect(d.push('\r\n{"a":1}\r\n\r\n')).toEqual({ values: [{ a: 1 }], invalid: [] });
  });

  it('reports malformed lines without losing following ones', () => {
    const d = new JsonLinesDecoder();
    expect(d.push('not json\n{"ok":true}\n')).toEqual({ values: [{ ok: true }], invalid: ['not json'] });
  });

  it('parses a final unterminated line on end()', () => {
    const d = new JsonLinesDecoder();
    expect(d.push('{"tail":1}')).toEqual({ values: [], invalid: [] });
    expect(d.end()).toEqual({ values: [{ tail: 1 }], invalid: [] });
    expect(d.end()).toEqual({ values: [], invalid: [] });
  });

  it('reports a malformed final line on end()', () => {
    const d = new JsonLinesDecoder();
    d.push('oops');
    expect(d.end()).toEqual({ values: [], invalid: ['oops'] });
  });

  it('round-trips through encodeJsonLine', () => {
    const line = encodeJsonLine({ id: 3, op: 'motion.walk', args: { pos: [1, 2, 3] } });
    expect(line.endsWith('\n')).toBe(true);
    const d = new JsonLinesDecoder();
    expect(d.push(line)).toEqual({ values: [{ id: 3, op: 'motion.walk', args: { pos: [1, 2, 3] } }], invalid: [] });
  });
});

describe('http request timeout', () => {
  it('times out when response body stalls after headers', async () => {
    let closeConn: (() => void) | undefined;
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ok":true');
      closeConn = () => res.destroy();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address() as { port: number };
    try {
      await expect(getJson(`http://127.0.0.1:${addr.port}/slow`, { timeoutMs: 40 }))
        .rejects.toBeInstanceOf(TimeoutPortError);
    } finally {
      closeConn?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
