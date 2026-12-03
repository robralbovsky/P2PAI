// Ollama treats an untagged name as `<name>:latest` and reports models by their full tag, so a buyer asking for
// `flint-1.1` means the `flint-1.1:latest` hosts serve. Resolving it once, before dispatch, gives routing, the
// per-host queue, the `infer` frame, pricing and the ledger one canonical id.

export const LATEST_TAG = ":latest";

/**
 * The model id to route `requested` to (route suffixes such as `:trusted` already removed). An exact match always
 * wins; only an untagged name nobody serves falls back to `<name>:latest`, and only if that is served. A name that
 * already has a tag (`qwen3.5:4b`) is never changed.
 */
export function resolveModelAlias(requested: string, isServed: (model: string) => boolean): string {
  if (isServed(requested) || requested.includes(":")) return requested;
  const latest = `${requested}${LATEST_TAG}`;
  return isServed(latest) ? latest : requested;
}
