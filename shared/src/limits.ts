// API limits every buyer gets. They are the orchestrator's defaults (env vars override them, see CLAUDE.md §4) and
// the numbers the web app publishes on the landing page and /docs, so they are defined once, here.

/** Requests per minute per API key, across every POST (chat completions, file uploads, batch creation). */
export const DEFAULT_RATE_LIMIT_RPM = 120;
/** Interactive requests one account may have running at once. Batch API work does not count. */
export const DEFAULT_MAX_CONCURRENT_PER_USER = 8;
/**
 * How long a new interactive request waits for a free host before 429 no_capacity. 0 = answer at once: OpenRouter counts
 * every 5xx against a provider's uptime and asks for an early 429 instead of queueing, then sends the request to another
 * provider, and a direct buyer's SDK retries after Retry-After. Batch API work never waits in line.
 */
export const DEFAULT_QUEUE_TIMEOUT_MS = 0;
/** After a host failed mid-request, how long the next attempt waits for another free host (the buyer already has part of the answer). */
export const DEFAULT_FAILOVER_WAIT_MS = 15_000;
/** Batch API: largest input file, most requests in one file, and bytes of files one account may keep stored. */
export const DEFAULT_BATCH_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_BATCH_MAX_REQUESTS = 10_000;
export const DEFAULT_BATCH_MAX_STORAGE_BYTES = 25 * 1024 * 1024;
/** Batch files and finished batches are deleted after this long. */
export const DEFAULT_BATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Chat completions with tools: most function tools in one request (OpenAI's limit) and their total size as JSON. */
export const MAX_TOOLS = 128;
export const MAX_TOOLS_JSON_BYTES = 512 * 1024;
/**
 * Requests that offer tools: how long a host may go quiet before it is failed over (first token included). Ollama
 * sends a tool call only once it is complete, so a long call (a whole file as an argument) is silent while it runs.
 */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 180_000;
