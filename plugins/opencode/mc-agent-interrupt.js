// OpenCode v2 plugin for mc-agent real-time thinking interruption.
//
// Listens to the mc-agent resident Unix socket for `interrupt_started` events.
// When a survival/session rule triggers (onTrigger:"runFlow"|"stop", ifBusy:"interruptNow"):
//   1. Immediately aborts the active LLM turn via `ctx.session.interrupt({ sessionID, resume: false })`.
//   2. Does NOT wait for the P0 reflex flow to finish — sends `ack_interrupt` to resident and
//      immediately re-invokes the LLM via `ctx.session.prompt({ ..., delivery: "steer", resume: true })`
//      with the live HUD snapshot, running reflex name, interrupted thought snippet, and
//      `overrideReflex: true` takeover instructions.
//   3. The LLM decides whether to let the reflex finish or pass top-level `overrideReflex: true`
//      on any body tool (if reflex is still running, forcibly aborts reflex and runs the new action;
//      if reflex already finished, executes the new action directly).

import net from "node:net";
import { pathToFileURL } from "node:url";

const DEFAULT_SOCK_PATH = "/tmp/opencode/mc-agent.sock";
const MAX_PARTIAL_CHARS = 320;
const ACK_TIMEOUT_MS = 450;
const DEBUG = process.env.MCAGENT_PLUGIN_DEBUG === "1";

function dbg(...args) {
  if (DEBUG) console.error(`[mc-agent-interrupt ${new Date().toISOString()}]`, ...args);
}

function clipTail(text, limit) {
  const flat = String(text ?? "").replace(/\r/g, "").trim();
  if (flat.length <= limit) return flat;
  return `…${flat.slice(-limit)}`;
}

function fmtVec3(v) {
  if (!Array.isArray(v) || v.length < 3) return "unknown";
  return `[${v.slice(0, 3).map((n) => (typeof n === "number" ? Number(n.toFixed(1)) : n)).join(", ")}]`;
}

export function formatInterruptPrompt({ event, partialThinking = "", interrupted = false, reflexActive = true }) {
  const self = event?.hud?.self;
  const threats = Array.isArray(event?.hud?.threats) ? event.hud.threats : [];
  const activeFlow = event?.hud?.activeFlow;
  const lines = [
    `[MC-AGENT INTERRUPT] rule=${event?.ruleId ?? "unknown"} tick=${event?.tick ?? event?.hud?.tick ?? 0}`,
  ];
  if (event?.description) lines.push(`reason: ${event.description}`);
  if (event?.interruptedAction) lines.push(`preempted_body_action: ${event.interruptedAction}`);
  if (event?.flow) {
    lines.push(
      `reflex_flow: ${event.flow} (running in parallel right now; status=${reflexActive ? "active" : "finished"})`,
    );
  } else {
    lines.push("reflex_flow: none (body hard-stopped)");
  }
  if (self) {
    const flags = [];
    if (self.inLava) flags.push("IN_LAVA");
    if (self.inWater) flags.push("in_water");
    if (self.onGround === false) flags.push("airborne");
    lines.push(
      `live_self: hp=${self.hp ?? "?"}/${self.maxHp ?? 20} food=${self.food ?? "?"} pos=${fmtVec3(self.pos)}${flags.length ? ` flags=${flags.join(",")}` : ""}`,
    );
  }
  if (threats.length > 0) {
    const brief = threats.slice(0, 5).map((t) => `${t.type ?? "entity"}@${typeof t.dist === "number" ? t.dist.toFixed(1) : "?"}m`).join(", ");
    lines.push(`nearby_threats: ${brief}`);
  }
  if (activeFlow) {
    lines.push(`background_flow: ${activeFlow.name} (${activeFlow.jobId})`);
  }
  if (interrupted && partialThinking) {
    lines.push(`interrupted_thought: ${clipTail(partialThinking, MAX_PARTIAL_CHARS)}`);
  }
  lines.push(
    'action_policy: Reassess immediately from this live state. To take over the body now, pass top-level `"overrideReflex": true` on any body tool (`act__*`, `body__motion`, `body__hand`, `body__window`, `flow__run`): if the reflex is still running it will be forcibly cancelled and your action runs immediately; if the reflex already finished your action runs directly. Without `overrideReflex: true`, body calls are blocked while the reflex runs (non-body tools like `obs__look`, `obs__query`, `watch`, `memory`, `knowledge` remain usable).',
  );
  return lines.join("\n");
}

export function formatL4Brief(brief) {
  if (!brief || typeof brief !== "object") return null;
  const memories = Array.isArray(brief.memories) ? brief.memories : [];
  const knowledge = Array.isArray(brief.knowledge) ? brief.knowledge : [];
  const flows = Array.isArray(brief.flows) ? brief.flows : [];
  if (memories.length === 0 && knowledge.length === 0 && flows.length === 0) return null;

  const lines = [
    `[MC-AGENT L4 INDEX] world=${brief.worldName ?? brief.worldId ?? "default"} (${brief.worldId ?? "default"})`,
  ];
  if (memories.length > 0) {
    lines.push("world_memories (use memory get/list for full notes & images):");
    for (const m of memories) lines.push(`  - ${m}`);
  }
  if (knowledge.length > 0) {
    lines.push("global_knowledge (use knowledge get/list for details):");
    for (const k of knowledge) lines.push(`  - ${k}`);
  }
  if (flows.length > 0) {
    lines.push("custom_flows (use flow__lib inspect / flow__run):");
    for (const f of flows) lines.push(`  - ${f}`);
  }
  return lines.join("\n");
}

function defaultSharedState() {
  return (globalThis.__mcAgentInterruptPluginState ??= {
    handledEvents: new Set(),
    lastSessionID: null,
  });
}

function rememberHandled(set, key) {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > 256) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

export function createMcAgentInterruptPlugin(pluginDefaults = {}) {
  return {
    id: "mc-agent-interrupt",

    async setup(ctx) {
      const opts = { ...pluginDefaults, ...(ctx?.options ?? {}) };
      const sockPath = opts.sockPath || process.env.MCAGENT_SOCK || DEFAULT_SOCK_PATH;
      const captureFrame = opts.captureFrame === true;
      const wakeIdle = opts.wakeIdle === true;
      const injectL4Brief = opts.injectL4Brief !== false;
      const resetSessionFlows = opts.resetSessionFlows !== false;
      const reconnectInitialMs = opts.reconnectInitialMs ?? 250;
      const reconnectMaxMs = opts.reconnectMaxMs ?? 2000;
      const sameRuleGuardMs = opts.sameRuleGuardMs ?? 3000;
      const allowedAgents = new Set(
        Array.isArray(opts.agents) && opts.agents.length > 0
          ? opts.agents
          : (process.env.MCAGENT_OPENCODE_AGENTS
              ? process.env.MCAGENT_OPENCODE_AGENTS.split(",").map((s) => s.trim()).filter(Boolean)
              : ["mc-agent"]),
      );
      const shared = opts.sharedState ?? defaultSharedState();

      /** @type {Map<string, { running: boolean, matched: boolean, briefInjected: boolean, partial: string, lastActiveAt: number, lastInterruptRuleId: string | null, lastInterruptAt: number, toolCallSinceInterrupt: boolean }>} */
      const sessions = new Map();
      const pendingRpc = new Map();
      let nextRpcId = 1;
      let sock = null;
      let reconnectTimer = null;
      let reconnectDelay = reconnectInitialMs;
      let closed = false;

      function ensureSession(sessionID) {
        let entry = sessions.get(sessionID);
        if (!entry) {
          entry = {
            running: false,
            matched: false,
            briefInjected: false,
            partial: "",
            lastActiveAt: Date.now(),
            lastInterruptRuleId: null,
            lastInterruptAt: 0,
            toolCallSinceInterrupt: true,
          };
          sessions.set(sessionID, entry);
        }
        return entry;
      }

      async function classifySession(sessionID, eventData) {
        const entry = ensureSession(sessionID);
        if (allowedAgents.has("*")) {
          entry.matched = true;
          return true;
        }
        if (typeof eventData?.agent === "string" && allowedAgents.has(eventData.agent)) {
          entry.matched = true;
          return true;
        }
        if (typeof eventData?.tool === "string" && eventData.tool.startsWith("mc-agent")) {
          entry.matched = true;
          return true;
        }
        if (entry.matched) return true;
        try {
          const info = await ctx.session.get({ sessionID });
          if (!info || info.parentID) return false;
          if (typeof info.agent === "string" && allowedAgents.has(info.agent)) {
            entry.matched = true;
            return true;
          }
          if (typeof ctx.session.context === "function") {
            const messages = await ctx.session.context({ sessionID });
            if (Array.isArray(messages)) {
              for (let i = messages.length - 1; i >= Math.max(0, messages.length - 6); i -= 1) {
                const msg = messages[i];
                if (typeof msg?.agent === "string" && allowedAgents.has(msg.agent)) {
                  entry.matched = true;
                  return true;
                }
                const parts = Array.isArray(msg?.content) ? msg.content : [];
                if (parts.some((p) => typeof p?.name === "string" && p.name.startsWith("mc-agent"))) {
                  entry.matched = true;
                  return true;
                }
              }
            }
          }
        } catch {
          /* ignore transient lookup errors */
        }
        return entry.matched;
      }

      function sendRpc(payload, timeoutMs = ACK_TIMEOUT_MS) {
        if (!sock || sock.destroyed) return Promise.resolve(undefined);
        const id = nextRpcId++;
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            resolve(undefined);
          }, timeoutMs);
          pendingRpc.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          try {
            sock.write(`${JSON.stringify({ id, ...payload })}\n`);
          } catch {
            clearTimeout(timer);
            pendingRpc.delete(id);
            resolve(undefined);
          }
        });
      }

      function ackInterrupt(wantFrame) {
        return sendRpc({ op: "ack_interrupt", captureFrame: wantFrame });
      }

      async function maybeSyncSessionAndBrief(sessionID, { includeSession = false } = {}) {
        const entry = ensureSession(sessionID);
        if (!entry.matched) return;
        if (resetSessionFlows && shared.lastSessionID !== sessionID) {
          const resetRes = await sendRpc({ op: "session_reset", sessionId: sessionID });
          dbg("session_reset synced", { prev: shared.lastSessionID, next: sessionID, reset: resetRes?.reset, flowsCleared: resetRes?.flowsCleared });
        }
        shared.lastSessionID = sessionID;
        if (!injectL4Brief || entry.briefInjected) return;
        entry.briefInjected = true;
        const res = await sendRpc({ op: "l4_brief", includeSession });
        const text = formatL4Brief(res?.brief);
        if (!text) return;
        try {
          await ctx.session.prompt({
            sessionID,
            text,
            delivery: "steer",
            resume: false,
          });
          dbg("l4_brief injected", { sessionID, chars: text.length });
        } catch (error) {
          entry.briefInjected = false;
          dbg("l4_brief inject failed", String(error?.message ?? error));
        }
      }

      function pickTargetSessions() {
        const running = [];
        let latestMatched = null;
        for (const [sessionID, state] of sessions.entries()) {
          if (!state.matched) continue;
          if (state.running) running.push(sessionID);
          if (!latestMatched || state.lastActiveAt > latestMatched.lastActiveAt) {
            latestMatched = { sessionID, lastActiveAt: state.lastActiveAt };
          }
        }
        if (running.length > 0) return running;
        if (wakeIdle && latestMatched) return [latestMatched.sessionID];
        return [];
      }

      async function handleInterruptEvent(event) {
        const targets = pickTargetSessions();
        if (targets.length === 0) return;

        for (const sessionID of targets) {
          const dedupKey = `${sessionID}:${event.ruleId ?? ""}:${event.tick ?? 0}:${event.flow ?? ""}`;
          if (!rememberHandled(shared.handledEvents, dedupKey)) continue;

          const state = ensureSession(sessionID);
          const now = Date.now();
          const ruleId = event.ruleId ?? "";
          if (
            sameRuleGuardMs > 0
            && state.lastInterruptRuleId === ruleId
            && !state.toolCallSinceInterrupt
            && now - state.lastInterruptAt < sameRuleGuardMs
          ) {
            dbg("suppressed duplicate same-rule interrupt during guard window", {
              sessionID,
              ruleId,
              elapsedMs: now - state.lastInterruptAt,
            });
            continue;
          }
          state.lastInterruptRuleId = ruleId;
          state.lastInterruptAt = now;
          state.toolCallSinceInterrupt = false;
          const partialThinking = state.partial;
          state.partial = "";

          // Step 1: Hard-abort active LLM thinking immediately.
          dbg("interrupt_started", { sessionID, ruleId: event.ruleId, flow: event.flow, tick: event.tick, partialLen: partialThinking.length });
          let interrupted = false;
          try {
            const res = await ctx.session.interrupt({ sessionID, resume: false });
            interrupted = Boolean(res?.interrupted);
            dbg("session.interrupt done", { sessionID, interrupted });
          } catch (error) {
            console.error(`[mc-agent-interrupt] session.interrupt failed: ${error?.message ?? error}`);
          }

          // Step 2: Do NOT wait for reflex completion — acknowledge interrupt and immediately
          // re-invoke the LLM concurrently with the running reflex.
          const ack = await ackInterrupt(captureFrame);
          dbg("ack_interrupt done", { sessionID, ack });
          const text = formatInterruptPrompt({
            event,
            partialThinking,
            interrupted,
            reflexActive: ack?.reflexActive ?? Boolean(event.flow),
          });
          const files = ack?.framePath
            ? [{ uri: pathToFileURL(ack.framePath).href, name: "mc-agent-interrupt-frame.png" }]
            : undefined;

          try {
            await ctx.session.prompt({
              sessionID,
              text,
              ...(files ? { files } : {}),
              delivery: "steer",
              resume: true,
            });
            dbg("session.prompt done", { sessionID, delivery: "steer", resume: true });
          } catch (error) {
            console.error(`[mc-agent-interrupt] session.prompt failed: ${error?.message ?? error}`);
          }
        }
      }

      function scheduleReconnect() {
        if (closed || reconnectTimer) return;
        const delay = reconnectDelay;
        reconnectDelay = Math.min(reconnectMaxMs, Math.round(reconnectDelay * 1.6));
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectSocket();
        }, delay);
      }

      function connectSocket() {
        if (closed) return;
        const client = net.connect(sockPath);
        sock = client;
        client.setEncoding("utf8");
        let buf = "";

        client.on("connect", () => {
          reconnectDelay = reconnectInitialMs;
        });

        client.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            let msg;
            try {
              msg = JSON.parse(line);
            } catch {
              continue;
            }
            if (typeof msg?.id === "number" && pendingRpc.has(msg.id)) {
              const resolver = pendingRpc.get(msg.id);
              pendingRpc.delete(msg.id);
              resolver(msg);
              continue;
            }
            if (msg?.op === "event" && msg.event?.kind === "interrupt_started") {
              void handleInterruptEvent(msg.event);
            }
          }
        });

        client.on("error", () => {
          /* resident may not be started yet; reconnect quietly */
        });

        client.on("close", () => {
          if (sock === client) sock = null;
          for (const [, resolver] of pendingRpc) resolver(undefined);
          pendingRpc.clear();
          scheduleReconnect();
        });
      }

      connectSocket();

      const eventController = new AbortController();
      void (async () => {
        try {
          for await (const ev of ctx.event.subscribe({ signal: eventController.signal })) {
            const sessionID = ev?.data?.sessionID;
            if (DEBUG && ev?.type?.startsWith("session.")) {
              dbg("oc_event", ev.type, { sessionID, keys: Object.keys(ev.data || {}) });
            }
            if (!sessionID) continue;
            const entry = ensureSession(sessionID);
            entry.lastActiveAt = Date.now();

            if (ev.type === "session.agent.selected") {
              if (allowedAgents.has("*")) {
                entry.matched = true;
              } else if (typeof ev.data?.agent === "string") {
                entry.matched = allowedAgents.has(ev.data.agent);
              }
              if (entry.matched) await maybeSyncSessionAndBrief(sessionID);
            } else if (ev.type === "session.execution.started") {
              entry.running = true;
              entry.partial = "";
              const matched = await classifySession(sessionID, ev.data);
              if (matched) await maybeSyncSessionAndBrief(sessionID);
            } else if (
              ev.type === "session.compacted"
              || ev.type === "session.compaction.completed"
            ) {
              entry.briefInjected = false;
              if (entry.matched) await maybeSyncSessionAndBrief(sessionID, { includeSession: true });
            } else if (
              ev.type === "session.execution.succeeded"
              || ev.type === "session.execution.failed"
              || ev.type === "session.execution.interrupted"
            ) {
              entry.running = false;
            } else if (ev.type === "session.reasoning.delta" || ev.type === "session.text.delta") {
              const delta = typeof ev.data?.delta === "string"
                ? ev.data.delta
                : typeof ev.data?.text === "string"
                  ? ev.data.text
                  : "";
              if (delta) {
                entry.partial = clipTail(`${entry.partial}${delta}`, MAX_PARTIAL_CHARS * 2);
              }
            } else if (typeof ev.type === "string" && ev.type.includes("tool")) {
              entry.toolCallSinceInterrupt = true;
              await classifySession(sessionID, ev.data);
            }
          }
        } catch {
          /* aborted on cleanup */
        }
      })();

      return () => {
        closed = true;
        eventController.abort();
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (sock) {
          sock.destroy();
          sock = null;
        }
        for (const [, resolver] of pendingRpc) resolver(undefined);
        pendingRpc.clear();
      };
    },
  };
}

export default createMcAgentInterruptPlugin();
