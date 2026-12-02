import assert from 'node:assert/strict';

export function installStreamCut() {
  const fetch = globalThis.fetch;
  const origin = new URL(process.env.MCAGENT_OBSERVER ?? 'http://127.0.0.1:8765').origin;
  let connected;
  let paused = false;
  const attempts = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin || url.pathname !== '/stream') return fetch(input, init);
    if (paused) return Promise.reject(new Error('fixture SSE transport disconnected'));
    attempts.push(Object.fromEntries(url.searchParams));
    connected = new AbortController();
    const signals = [connected.signal, init?.signal].filter(Boolean);
    return fetch(input, { ...init, signal: AbortSignal.any(signals) });
  };
  return {
    attempts,
    pause() {
      assert(connected, 'no real SSE connection to cut');
      paused = true;
      connected.abort();
    },
    resume() { paused = false; },
    close() {
      connected?.abort();
      globalThis.fetch = fetch;
    },
  };
}
