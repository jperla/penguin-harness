/**
 * Shared HTTP encoding and single-page Hono router builder for Penguin workbenches.
 *
 * Used by both multi-tenant Agent routes (`./routes.js`) and standalone single-page mounts
 * (`createWorkbenchPageRouters`), keeping MIME types, header sanitization (stripping cookies and
 * auth headers), body caps, and response streaming in one place.
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { containedFile, isSafeRelPath } from "@prismshadow/penguin-library-http/contained-file";
import { HttpError } from "@prismshadow/penguin-library-http/errors";
import { mediaType } from "@prismshadow/penguin-library-http/media-type";
import { UI_DIR } from "./folder-io.js";
import type { WorkbenchPage } from "./page.js";
import type { WorkbenchRequest, WorkbenchResponse } from "./workbench.js";

export const WORKBENCH_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const WITHHELD_REQUEST_HEADERS = new Set(["cookie", "authorization", "proxy-authorization"]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);

const tooLarge = () =>
  new HttpError(
    413,
    "payload_too_large",
    `A workbench request body is at most ${MAX_BODY_BYTES} bytes`,
  );

export const isWorkbenchJson = (contentType: string | undefined): boolean => {
  if (contentType === undefined) return true;
  const type = mediaType(contentType);
  return (
    type?.type === "application" && (type.subtype === "json" || type.subtype.endsWith("+json"))
  );
};

export function parseWorkbenchJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export function forwardedWorkbenchHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!WITHHELD_REQUEST_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  });
  return out;
}

export async function readCappedWorkbenchBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function streamOf(chunks: AsyncIterable<Uint8Array | string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let iterator: AsyncIterator<Uint8Array | string> | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      iterator ??= chunks[Symbol.asyncIterator]();
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else
          controller.enqueue(
            typeof next.value === "string" ? encoder.encode(next.value) : next.value,
          );
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      await iterator?.return?.();
    },
  });
}

export function workbenchResponseToHttp(
  response: WorkbenchResponse,
  extraHeaders?: Record<string, string>,
): Response {
  const status = response.status ?? 200;
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers ?? {})) {
    if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    try {
      headers.set(name, value);
    } catch {
      continue;
    }
  }
  for (const [name, value] of Object.entries(extraHeaders ?? {})) {
    headers.set(name, value);
  }
  const bodiless =
    status === 101 ||
    status === 103 ||
    status === 204 ||
    status === 205 ||
    status === 304 ||
    (status >= 300 && status < 400);
  if (response.stream !== undefined && bodiless) {
    const it = response.stream[Symbol.asyncIterator]();
    void it.return?.(undefined);
  }
  if (response.stream !== undefined && !bodiless) {
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
    return new Response(streamOf(response.stream), { status, headers });
  }
  if (response.bytes !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
    return new Response(bodiless ? null : response.bytes, { status, headers });
  }
  if (headers.has("content-type")) {
    const text = typeof response.body === "string" ? response.body : "";
    return new Response(bodiless ? null : text, { status, headers });
  }
  if (bodiless) return new Response(null, { status, headers });
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(response.body ?? null), { status, headers });
}

/** Extracts the first safe relative `renderer.iframe.src` declared in `WebModule.sessionTabs`. */
export function workbenchUiEntryPath(page: WorkbenchPage): string | null {
  for (const manifest of page.manifests) {
    const tabs = manifest.contributes["WebModule.sessionTabs"];
    if (!Array.isArray(tabs)) continue;
    for (const tab of tabs) {
      const src = (tab as { renderer?: { iframe?: { src?: unknown } } } | null)?.renderer?.iframe
        ?.src;
      if (typeof src !== "string") continue;
      const rel = src.trim().replace(/^\.\//, "");
      if (isSafeRelPath(rel)) return rel;
    }
  }
  return null;
}

function stripPrefix(fullPath: string, prefix: string): string {
  const clean = prefix.replace(/\/+$/, "");
  if (!clean) return fullPath || "/";
  if (fullPath === clean) return "/";
  return fullPath.startsWith(`${clean}/`) ? fullPath.slice(clean.length) : fullPath;
}

/** Builds a sanitized `WorkbenchRequest` from a Hono context (strips auth/cookie headers, enforces 50 MiB cap). */
export async function readWorkbenchRequest(
  c: Context,
  subPath: string,
): Promise<WorkbenchRequest> {
  const request: WorkbenchRequest = {
    method: c.req.method,
    path: subPath === "" ? "/" : subPath,
    query: c.req.query(),
    headers: forwardedWorkbenchHeaders(c.req.raw.headers),
    body: null,
  };
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();
    const bytes = await readCappedWorkbenchBody(c.req.raw.body);
    if (isWorkbenchJson(c.req.header("content-type"))) request.body = parseWorkbenchJson(bytes);
    else if (bytes.byteLength > 0) request.bytes = bytes;
  }
  return request;
}

/**
 * Builds standard sibling Hono routers (`ui` for `<base>/ui/*` and `api` for `<base>/api/*`)
 * over a live `WorkbenchPage` so workbench UIs can call relative `../api/*` under any mount.
 */
export function createWorkbenchPageRouters(
  page: WorkbenchPage,
  opts: { uiPrefix: string; apiPrefix: string },
): { ui: Hono; api: Hono } {
  const uiRoot = path.join(page.dir, UI_DIR);

  const ui = new Hono();
  ui.get("/*", async (c) => {
    const sub = stripPrefix(c.req.path, opts.uiPrefix).replace(/^\/+/, "");
    const rel = sub === "" ? "index.html" : sub;
    if (!isSafeRelPath(rel)) return new Response("Not Found", { status: 404 });
    const file = await containedFile(uiRoot, rel);
    if (file === null) return new Response("Not Found", { status: 404 });
    const ext = path.extname(file).toLowerCase();
    const stream = Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": WORKBENCH_MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
        "x-penguin-page-id": page.pageId,
      },
    });
  });

  const api = new Hono();
  api.all("/*", async (c) => {
    const main = page.main;
    if (main === null) return c.json({ error: "workbench_has_no_main" }, 404);
    const request = await readWorkbenchRequest(c, stripPrefix(c.req.path, opts.apiPrefix));
    const response = await main.handle(request);
    return workbenchResponseToHttp(response, { "x-penguin-page-id": page.pageId });
  });

  return { ui, api };
}
