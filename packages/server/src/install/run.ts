/**
 * Clean M3 manifest installer:
 * 1. Stages `@prismshadow/penguin-library-db` via `@prismshadow/penguin-library-plugin`.
 * 2. Boots the REAL PenguinHarness (`CorePlatformModule`) with `@penguinharness/onboarding`
 *    loaded through real `PluginHost`, real `AuthService` (`/api/auth/claim`), and real `HmrHost`.
 * 3. Downloads and verifies all remaining pinned packages (`library`, `web`, `plugin`, `asset`),
 *    pausing on error until the user clicks Retry in the Onboarding UI.
 * 4. Clears the temporary onboarding plugin and promotes in-place via existing `reassemble()` —
 *    keeping the exact same listener, DB, and authenticated `HttpOnly` session cookie!
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { parseManifest, type ModuleDef } from "@prismshadow/penguin-core/kernel";
import { HmrHost } from "@prismshadow/penguin-hmr";
import type { Auth } from "@prismshadow/penguin-library-auth";
import { originRule } from "@prismshadow/penguin-library-http/public-origin";
import { containedFile } from "@prismshadow/penguin-library-http/contained-file";
import { PluginHost, type LoadedPlugin } from "@prismshadow/penguin-library-plugin/host";
import { attachTerminalWebSocket } from "@prismshadow/penguin-library-terminal/ws";
import type { Workbench } from "@prismshadow/penguin-library-workbench/page";
import {
  workbenchApiRouter,
  workbenchUiEntryPath,
} from "@prismshadow/penguin-library-workbench/routes";
import { bootAppDeps, createApp } from "../app.js";
import { resolveServerConfig } from "../config.js";
import { HMR_TEST_PLUGINS_RESOURCE_ID, type ReassemblyChange } from "../hmr/capabilities.js";
import { liveNode } from "../hmr/live-node.js";
import {
  APP_PLUGINS_DIR,
  APP_PLUGINS_DIR_RESOURCE_ID,
  packagedPlatform,
  PlatformIface,
  platformImpl,
  type AppPluginsRoot,
  type PlatformApi,
} from "../hmr/platform.js";
import { attachUpgradeSeam, platformUpgradeDeps } from "../hmr/upgrade-seam.js";
import { fetchAndExtractPackage } from "./fetch.js";
import { parseReleaseManifest, type ReleaseManifest, type ReleasePackage } from "./manifest.js";

/** Minimum libraries staged before booting `CorePlatformModule` to serve the onboarding workbench. */
const ONBOARDING_PREFETCH_PKGS = [
  "@prismshadow/penguin-library-db",
  "@prismshadow/penguin-library-scope",
  "@prismshadow/penguin-library-workbench",
] as const;
const ONBOARDING_PREFETCH_SET = new Set<string>(ONBOARDING_PREFETCH_PKGS);
const INTEGRITY_MARKER = ".penguin-integrity";
export const ONBOARDING_WORKBENCH_PREFIX = "/api/workbenches/onboarding";

export interface OnboardingStatus {
  phase: "installing" | "error" | "booting" | "ready";
  fetched: number;
  total: number;
  name: string;
  registry: string;
  homePath: string;
  error?: string;
}

export interface OnboardingController {
  getStatus(): OnboardingStatus;
  requestRetry(): Promise<boolean> | boolean;
}

export interface ManifestInstallOptions {
  manifest: ReleaseManifest | unknown;
  registry: string;
  homeDir: string;
  installDir: string;
  /** Path to the precompiled onboarding workbench directory (e.g. `plugins/onboarding/workbenches/onboarding`). */
  onboardingWorkbenchDir: string;
  host?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  /** Optional delay (ms) between package fetches for demos/visual pacing. */
  paceMs?: number;
  /** Called right after real CorePlatformModule is listening with the real claim URL. */
  onReadyForOnboarding?: (info: { baseUrl: string; claimUrl: string; port: number }) => void;
  /** Called after in-place promotion to full PlatformModule completes. */
  onPromoted?: (info: { baseUrl: string; port: number }) => void;
}

export interface LiveManifestInstall {
  readonly port: number;
  readonly baseUrl: string;
  readonly claimUrl: string;
  readonly completed: Promise<void>;
  getStatus(): OnboardingStatus;
  close(): Promise<void>;
}

function appPluginDest(appPluginsDir: string, pkgName: string): string {
  return path.join(appPluginsDir, ...pkgName.split("/"));
}

async function ensureAppPluginsManifest(
  appPluginsDir: string,
  libraries: readonly ReleasePackage[],
): Promise<void> {
  await fsp.mkdir(appPluginsDir, { recursive: true });
  const dependencies = Object.fromEntries(
    [...libraries].sort((a, b) => a.name.localeCompare(b.name)).map((p) => [p.name, p.version]),
  );
  await fsp.writeFile(
    path.join(appPluginsDir, "package.json"),
    `${JSON.stringify({ private: true, dependencies }, null, 2)}\n`,
    "utf8",
  );
}

function mountOnboardingWorkbenchPlugin(
  workbenchDir: string,
  controller: OnboardingController,
  onMounted: () => void,
): LoadedPlugin {
  const uiPrefix = `${ONBOARDING_WORKBENCH_PREFIX}/ui`;
  const apiPrefix = `${ONBOARDING_WORKBENCH_PREFIX}/api`;
  const mod: ModuleDef = {
    manifest: parseManifest({
      name: "OnboardingWorkbenchRoutes",
      requires: { workbench: { iface: "penguin#Workbench" } },
      provides: {},
      contributes: {
        "HttpModule.routes": [
          { id: "OnboardingWorkbenchRoutes.ui", prefix: uiPrefix, auth: "none", order: 50 },
          { id: "OnboardingWorkbenchRoutes.api", prefix: apiPrefix, auth: "user", order: 50 },
          { id: "OnboardingWorkbenchRoutes.entry", prefix: "/", auth: "none", order: 950 },
        ],
      },
      children: [],
    }),
    async create(ctx) {
      const workbench = ctx.use.workbench as Workbench;
      const page = await workbench.open(workbenchDir, {
        createHost: () => ({
          getState: () => controller.getStatus(),
          async setState(next) {
            if ((next as { action?: unknown } | null)?.action === "retry") {
              const accepted = await controller.requestRetry();
              if (!accepted) {
                throw Object.assign(new Error("Retry is not available"), {
                  code: "retry_unavailable",
                });
              }
            }
          },
        }),
      });
      ctx.effect(() => page.dispose());
      const uiEntryRel = workbenchUiEntryPath(page);
      if (
        uiEntryRel === null ||
        !uiEntryRel.startsWith("ui/") ||
        (await containedFile(page.dir, uiEntryRel)) === null
      ) {
        page.dispose();
        throw new Error(
          `Onboarding workbench at ${page.dir} declares no contained ui/* iframe entry`,
        );
      }
      const ui = new Hono();
      // `onboardingWorkbenchDir` is a read-only packaged directory; `uiEntryRel` is verified above.
      ui.use(
        "/*",
        serveStatic({
          root: path.join(page.dir, "ui"),
          rewriteRequestPath: (p) => p.slice(uiPrefix.length) || "/",
          onFound: (_file, c) => {
            c.header("cache-control", "no-store");
            c.header("x-penguin-page-id", page.pageId);
          },
        }),
      );
      const api = workbenchApiRouter(page, apiPrefix);
      const entry = new Hono();
      entry.get(
        "/",
        () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `${ONBOARDING_WORKBENCH_PREFIX}/${uiEntryRel}`,
              "cache-control": "no-store",
              "x-penguin-page-id": page.pageId,
            },
          }),
      );
      onMounted();
      return {
        api: {},
        bind: {
          "OnboardingWorkbenchRoutes.ui": ui,
          "OnboardingWorkbenchRoutes.api": api,
          "OnboardingWorkbenchRoutes.entry": entry,
        },
      };
    },
  };
  return { specifier: "@penguinharness/onboarding", modules: [mod], replaces: [] };
}

export async function startManifestInstall(
  opts: ManifestInstallOptions,
): Promise<LiveManifestInstall> {
  const manifest = parseReleaseManifest(opts.manifest);
  const hostAddr = opts.host ?? "127.0.0.1";
  const stageDir = path.join(opts.installDir, ".stage");
  const appPluginsDir = path.join(opts.installDir, APP_PLUGINS_DIR);
  const webDistDir = path.join(opts.installDir, "web-dist");
  await fsp.mkdir(opts.homeDir, { recursive: true });
  const manifestLibraries = manifest.packages.filter((p) => p.role === "library");
  await ensureAppPluginsManifest(appPluginsDir, manifestLibraries);

  // 1. Stage the minimal libraries onboarding requires (`db`, `scope`, `workbench`) before booting
  //    `CorePlatformModule`; reuse a previously staged copy only when its recorded manifest integrity matches.
  for (const coreName of ONBOARDING_PREFETCH_PKGS) {
    const corePkg = manifest.packages.find((p) => p.name === coreName);
    if (!corePkg) {
      throw new Error(`Release manifest must include ${coreName}`);
    }
    const coreDest = appPluginDest(appPluginsDir, corePkg.name);
    const expectedMarker = `${corePkg.name}@${corePkg.version}:${corePkg.integrity}`;
    const markerFile = path.join(coreDest, INTEGRITY_MARKER);
    const verified =
      fs.existsSync(path.join(coreDest, "package.json")) &&
      fs.existsSync(markerFile) &&
      fs.readFileSync(markerFile, "utf8").trim() === expectedMarker;
    if (!verified) {
      await fetchAndExtractPackage(corePkg, coreDest, {
        registry: opts.registry,
        stageDir,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      await fsp.writeFile(markerFile, `${expectedMarker}\n`, "utf8");
    }
  }

  // Remaining downloadable packages (libraries besides onboarding prefetch + web + optional plugins/assets).
  const remaining: ReleasePackage[] = manifest.packages.filter(
    (p) =>
      !ONBOARDING_PREFETCH_SET.has(p.name) &&
      (p.role === "library" || p.role === "web" || p.role === "plugin" || p.role === "asset"),
  );

  let status: OnboardingStatus = {
    phase: "installing",
    fetched: ONBOARDING_PREFETCH_PKGS.length,
    total: remaining.length + ONBOARDING_PREFETCH_PKGS.length,
    name: remaining[0]?.name ?? "",
    registry: opts.registry,
    homePath: opts.homeDir,
  };
  let retryWake: (() => void) | null = null;
  let closed = false;
  const downloadAbort = new AbortController();
  const baseFetch = opts.fetchImpl ?? globalThis.fetch;
  const cancellableFetch: typeof fetch = (input, init) => {
    const signal =
      init?.signal != null
        ? AbortSignal.any([init.signal, downloadAbort.signal])
        : downloadAbort.signal;
    return baseFetch(input, { ...init, signal });
  };

  let onboardingMounted = false;
  const pluginHost = new PluginHost();
  pluginHost.use(
    mountOnboardingWorkbenchPlugin(
      opts.onboardingWorkbenchDir,
      {
        getStatus: () => ({ ...status }),
        requestRetry: () => {
          if (closed || status.phase !== "error" || retryWake === null) return false;
          const wake = retryWake;
          retryWake = null;
          status = { ...status, phase: "installing", error: undefined };
          wake();
          return true;
        },
      },
      () => {
        onboardingMounted = true;
      },
    ),
  );

  // 2. Boot REAL PenguinHarness in minimal-core mode (`CorePlatformModule`) pinned to verified prefetch libs.
  const reassembleRef: { current: ((change?: ReassemblyChange) => Promise<boolean>) | null } = {
    current: null,
  };

  const config = {
    ...resolveServerConfig({ PENGUIN_HOME: opts.homeDir }),
    root: opts.homeDir,
    host: hostAddr,
    port: opts.port ?? 0,
    dbPath: path.join(opts.homeDir, "web.db"),
    webDist: webDistDir,
    seedAdminPassword: null,
  };
  const hmrHost = new HmrHost<PlatformApi>(opts.homeDir, {
    ...packagedPlatform,
    iface: PlatformIface,
    impl: {
      create: (ctx, context, children) =>
        platformImpl.create(ctx, context, children, (r) => {
          reassembleRef.current = (change) => r(change);
        }),
    },
  });

  const deps = await bootAppDeps(config, [], undefined, pluginHost, hmrHost, undefined, {
    dir: appPluginsDir,
    coreSpecifiers: ONBOARDING_PREFETCH_PKGS,
  });
  if (!onboardingMounted) {
    deps.hmr.dispose();
    deps.channels.dispose();
    deps.db.close();
    throw new Error("Core boot succeeded without mounting OnboardingWorkbenchRoutes");
  }
  const app = createApp(deps);

  // 3. Seed real admin + mint real one-time /api/auth/claim token (ZERO edits to library/auth).
  const liveAuth = liveNode<Auth>(deps, "IdentityModule", "Auth");
  await liveAuth().seedAdmin();
  const claimToken = liveAuth().mintFirstLogin();
  if (!claimToken) {
    throw new Error("AuthService did not mint a first-login claim token");
  }

  // 4. Bind real HTTP server + real WebSocket upgrade seams on the requested host/port.
  const server = serve({
    fetch: app.fetch,
    hostname: hostAddr,
    port: opts.port ?? 0,
  });
  const log = (line: string) => console.log(line);
  attachTerminalWebSocket(server as http.Server, {
    hmr: deps.hmr,
    ...originRule(deps.config),
    get authService() {
      return liveAuth();
    },
    desktopLink: deps.desktopLink,
    log,
  });
  attachUpgradeSeam(server as http.Server, platformUpgradeDeps(deps.hmr, log));
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;
  config.port = port;
  const publicHost = hostAddr === "127.0.0.1" || hostAddr === "0.0.0.0" ? "localhost" : hostAddr;
  const baseUrl = `http://${publicHost}:${port}`;
  const claimUrl = `${baseUrl}/api/auth/claim?token=${encodeURIComponent(claimToken)}`;
  opts.onReadyForOnboarding?.({ baseUrl, claimUrl, port });

  // 5. Background installation loop with Retry support -> in-place `reassemble()` promotion.
  const completed = (async () => {
    let index = 0;
    while (index < remaining.length) {
      if (closed) return;
      const pkg = remaining[index]!;
      status = {
        ...status,
        phase: "installing",
        fetched: index + ONBOARDING_PREFETCH_PKGS.length,
        name: `${pkg.name}@${pkg.version}`,
        error: undefined,
      };
      if (opts.paceMs && opts.paceMs > 0) {
        await new Promise((r) => setTimeout(r, opts.paceMs));
      }
      if (closed) return;

      const dest =
        pkg.role === "library"
          ? appPluginDest(appPluginsDir, pkg.name)
          : pkg.role === "web"
            ? path.join(opts.installDir, ".web-pkg")
            : path.join(opts.installDir, "packages", ...pkg.name.split("/"));

      try {
        await fetchAndExtractPackage(pkg, dest, {
          registry: opts.registry,
          stageDir,
          fetchImpl: cancellableFetch,
        });
        if (pkg.role === "web") {
          const distSrc = fs.existsSync(path.join(dest, "dist", "index.html"))
            ? path.join(dest, "dist")
            : dest;
          await fsp.rm(webDistDir, { recursive: true, force: true });
          await fsp.cp(distSrc, webDistDir, { recursive: true });
        }
        index += 1;
      } catch (err) {
        if (closed) return;
        const message = err instanceof Error ? err.message : String(err);
        status = {
          ...status,
          phase: "error",
          name: `${pkg.name}@${pkg.version}`,
          error: message,
        };
        await new Promise<void>((resolve) => {
          retryWake = resolve;
        });
      }
    }

    if (closed) return;
    status = {
      ...status,
      phase: "booting",
      fetched: remaining.length + ONBOARDING_PREFETCH_PKGS.length,
      name: "Starting PenguinHarness…",
      error: undefined,
    };
    const pace = opts.paceMs ?? 0;
    if (pace > 0) {
      await new Promise((r) => setTimeout(r, Math.min(pace * 2, 600)));
    }

    // Promote CorePlatformModule -> full PlatformModule via `reassemble(change)` so a failed
    // boot rolls back both `coreOnly` and the onboarding plugin and waits for the user to Retry.
    const reassemble = reassembleRef.current;
    if (reassemble === null) {
      throw new Error("Harness reassemble handle not available");
    }
    while (!closed) {
      const prevAppPlugins = hmrHost.resources.claim<AppPluginsRoot>(APP_PLUGINS_DIR_RESOURCE_ID);
      const ok = await reassemble({
        write: async () => {
          if (prevAppPlugins !== undefined) {
            hmrHost.resources.register(APP_PLUGINS_DIR_RESOURCE_ID, {
              dir: prevAppPlugins.dir,
              required: prevAppPlugins.required,
            });
          }
          hmrHost.resources.register(HMR_TEST_PLUGINS_RESOURCE_ID, null);
        },
        undo: async () => {
          if (prevAppPlugins !== undefined) {
            hmrHost.resources.register(APP_PLUGINS_DIR_RESOURCE_ID, prevAppPlugins);
          }
          hmrHost.resources.register(HMR_TEST_PLUGINS_RESOURCE_ID, pluginHost);
        },
      });
      if (ok || closed) break;
      status = {
        ...status,
        phase: "error",
        error: "Harness failed to promote to full PlatformModule",
      };
      await new Promise<void>((resolve) => {
        retryWake = resolve;
      });
      if (closed) return;
      status = {
        ...status,
        phase: "booting",
        name: "Starting PenguinHarness…",
        error: undefined,
      };
    }
    if (closed) return;
    status = {
      ...status,
      phase: "ready",
      name: "PenguinHarness is ready",
    };
    opts.onPromoted?.({ baseUrl, port });
  })();

  return {
    port,
    baseUrl,
    claimUrl,
    completed,
    getStatus: () => ({ ...status }),
    async close() {
      closed = true;
      downloadAbort.abort();
      if (retryWake) {
        const w = retryWake;
        retryWake = null;
        w();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await completed.catch(() => undefined);
      try {
        deps.hmr.dispose();
        deps.channels.dispose();
        deps.db.close();
      } catch {}
    },
  };
}
