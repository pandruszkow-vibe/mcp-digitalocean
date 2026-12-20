import { ToolError } from "./errors.js";

const ORIGIN = "https://api.digitalocean.com";
const PREFIX = "/v2";
const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 4_000_000;
const MAX_ERROR_CHARS = 500;

/** Encode one path segment. ':' stays literal (legal in paths; needed for IPv6 and SSH fingerprints). */
function segment(value: string | number): string {
  const s = String(value);
  if (s === "" || s === "." || s === "..") throw new Error(`illegal path segment "${s}"`);
  return encodeURIComponent(s).replace(/%3A/gi, ":");
}

/**
 * Tagged template that builds an API path, encoding every interpolated value as exactly one path segment:
 *   path`/droplets/${id}/actions`
 * so a value can never add segments, a query string or a fragment.
 */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += segment(v) + strings[i + 1]!;
  });
  return out;
}

export class DoApi {
  constructor(private readonly token: string) {}

  /** Query parameters that are undefined or false are left out, so validated tool arguments can be passed as they are. */
  get<T>(apiPath: string, params?: Record<string, unknown>): Promise<T> {
    return this.request<T>("GET", apiPath, params);
  }

  post<T>(apiPath: string, body: unknown): Promise<T> {
    return this.request<T>("POST", apiPath, undefined, body);
  }

  patch<T>(apiPath: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", apiPath, undefined, body);
  }

  /** Some DELETEs carry a JSON body (removing rules, Droplets or tags from a firewall). */
  async delete(apiPath: string, body?: unknown): Promise<void> {
    await this.request<void>("DELETE", apiPath, undefined, body);
  }

  /** The final URL must be exactly origin + /v2 + the path we built. Anything the URL parser would normalise is refused. */
  private buildUrl(apiPath: string, params?: Record<string, unknown>): string {
    const url = new URL(ORIGIN + PREFIX + apiPath);
    if (url.origin !== ORIGIN || url.pathname !== PREFIX + apiPath || url.search !== "" || url.hash !== "") {
      throw new Error(`refusing non-canonical API path: ${apiPath}`);
    }
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== false) url.searchParams.set(k, String(v));
    return url.toString();
  }

  private async request<T>(method: string, apiPath: string, params?: Record<string, unknown>, body?: unknown): Promise<T> {
    const url = this.buildUrl(apiPath, params);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "error", // never carry the bearer token anywhere else
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        throw new ToolError(`DigitalOcean API request timed out after ${TIMEOUT_MS / 1000}s`);
      }
      const code = (e as { cause?: { code?: unknown } }).cause?.code;
      throw new ToolError(`DigitalOcean API request failed (network error${typeof code === "string" ? ": " + code : ""})`);
    }

    const text = await response.text();
    if (text.length > MAX_RESPONSE_CHARS) throw new ToolError("DigitalOcean API response too large");

    if (!response.ok) {
      let detail = "";
      try {
        const json = JSON.parse(text) as { id?: unknown; message?: unknown };
        detail = [json.id, json.message].filter(x => typeof x === "string").join(": ");
      } catch {
        /* non-JSON error body (e.g. an HTML proxy page): ignore it entirely */
      }
      const retry = response.status === 429 ? ` (retry after ${response.headers.get("retry-after") ?? "a while"}s)` : "";
      throw new ToolError(`DigitalOcean API error ${response.status}${retry}${detail ? ": " + detail.slice(0, MAX_ERROR_CHARS) : ""}`);
    }

    if (response.status === 204 || text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ToolError("DigitalOcean API returned a non-JSON response");
    }
  }
}
