import type { PluginContext } from "../../packages/plugin-sdk/index.js";

type RequestState = { tail: Promise<void>; retryAt: number; failure?: number };
const states = new WeakMap<typeof fetch, RequestState>();

function cooldown(state: RequestState) {
  const cause = state.failure ? `HTTP ${state.failure}` : "network error";
  const seconds = Math.ceil((state.retryAt - Date.now()) / 1000);
  return Object.assign(new Error(`Chaturbate is temporarily limiting requests (${cause}). Automatic retry in ${seconds} seconds. Your favorites are saved.`),
    { statusCode: state.failure === 429 ? 429 : 502, retryAt: state.retryAt });
}

// The room list, followed list, and exact status endpoint share an IP limit.
// Serialize them and apply one cooldown, including when another tab is open.
export async function chaturbateRequest(context: PluginContext, url: string, init: RequestInit): Promise<Response> {
  let state = states.get(context.fetch);
  if (!state) { state = { tail: Promise.resolve(), retryAt: 0 }; states.set(context.fetch, state); }
  const previous = state.tail;
  let release!: () => void;
  state.tail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    init.signal?.throwIfAborted();
    if (Date.now() < state.retryAt) throw cooldown(state);
    let response: Response;
    try { response = await context.fetch(url, init); }
    catch (error) {
      if (!context.signal?.aborted) {
        state.failure = undefined;
        state.retryAt = Date.now() + 60_000;
      }
      throw error;
    }
    if (response.status === 429 || response.status === 503) {
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : retryAfter ? (Date.parse(retryAfter) - Date.now()) / 1000 : 120;
      state.failure = response.status;
      state.retryAt = Date.now() + Math.max(60, Number.isFinite(seconds) ? seconds : 120) * 1000;
      throw cooldown(state);
    }
    return response;
  } finally { release(); }
}
