import { ToolError } from "./errors.js";

// What both clients (DigitalOcean API and Spaces) need from HTTP: no redirects, a deadline that covers the body as
// well as the headers, a size limit that is enforced while reading, and errors that are safe to show.

const TIMEOUT_MS = 30_000;
/** Failures from before anything was sent, so the request can't have had an effect. */
const NOT_SENT = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"];

/** Added to a write's error when the change may have happened anyway, so that nobody blindly creates things twice. */
export const maybeDone = (method: string) => (method === "GET" ? "" : ". The change may still have gone through: check before trying again");

function failure(service: string, method: string, e: unknown): ToolError {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return new ToolError(`${service} request timed out after ${TIMEOUT_MS / 1000}s${maybeDone(method)}`);
  }
  const code = (e as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  const known = typeof code === "string" ? code : "";
  return new ToolError(`${service} request failed (network error${known ? ": " + known : ""})${NOT_SENT.includes(known) ? "" : maybeDone(method)}`);
}

export async function send(service: string, url: string, init: { method: string; headers: Record<string, string> | Headers; body?: string }): Promise<Response> {
  try {
    // redirect: "error" so that credentials are never carried anywhere else
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw failure(service, init.method, e);
  }
}

/** The whole body, or undefined if it is larger than max bytes; in that case the rest is never downloaded. */
export async function readBody(service: string, method: string, response: Response, max: number): Promise<Uint8Array | undefined> {
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > max) return undefined; // leaving the loop cancels the stream
      chunks.push(chunk);
    }
  } catch (e) {
    throw failure(service, method, e);
  }
  return Buffer.concat(chunks);
}

export async function readText(service: string, method: string, response: Response, max: number): Promise<string> {
  const bytes = await readBody(service, method, response, max);
  if (!bytes) throw new ToolError(`${service} response too large${maybeDone(method)}`);
  return new TextDecoder().decode(bytes);
}
