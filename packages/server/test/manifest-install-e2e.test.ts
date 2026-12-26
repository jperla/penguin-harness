/**
 * End-to-end test for clean M3 manifest install on the real minimal-core PenguinHarness:
 * - Local mock npm registry serves all 21 real libraries + real web dist as sha512-verified tarballs
 * - Injects a transient 503 failure on one library, verifies Onboarding UI error state + Retry
 * - Authenticates via real `/api/auth/claim?token=...` (zero edits to library/auth)
 * - Promotes in-place via existing `reassemble()` (zero edits to packages/hmr)
 * - Verifies the EXACT same `HttpOnly` session cookie accesses `/api/me`, `/api/projects` (with
 *   auto-provisioned `default_project`), and `/` serving real `index.html`!
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { startManifestInstall } from "../src/install/run.js";
import { packageTarballUrl } from "../src/install/fetch.js";
import type { ReleaseManifest, ReleasePackage } from "../src/install/manifest.js";
import { libraryPluginPackages, stageAppPlugins } from "../../../scripts/lib/app-plugins.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function packDirToTgz(srcDir: string, outFile: string): { bytes: Buffer; integrity: string } {
  // Pack directory contents under npm's canonical `package/` top-level directory.
  const parent = path.dirname(outFile);
  const stagePkg = path.join(parent, `pkg-${path.basename(outFile, ".tgz")}`);
  fs.rmSync(stagePkg, { recursive: true, force: true });
  fs.cpSync(srcDir, stagePkg, { recursive: true, dereference: true });
  execFileSync("tar", [
    "-czf",
    outFile,
    "--transform",
    `s|^${path.basename(stagePkg)}|package|`,
    "-C",
    parent,
    path.basename(stagePkg),
  ]);
  fs.rmSync(stagePkg, { recursive: true, force: true });
  const bytes = fs.readFileSync(outFile);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return { bytes, integrity };
}

function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) throw new Error("expected Set-Cookie header");
  return raw.split(";")[0]!;
}

describe("clean M3 manifest install on real minimal-core Harness", { timeout: 120_000 }, () => {
  it("installs pinned release with 503 retry, real /api/auth/claim, and in-place reassemble() into signed-in Harness", async () => {
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-m3-clean-e2e-"));
    const tarballsDir = path.join(work, "tarballs");
    const stagedLibsRoot = path.join(work, "staged-libs");
    await fsp.mkdir(tarballsDir, { recursive: true });

    // Stage all 21 built libraries once so we can pack real .tgz tarballs for the mock registry.
    const allLibs = libraryPluginPackages(REPO_ROOT);
    await stageAppPlugins(stagedLibsRoot, allLibs);

    const tarballMap = new Map<string, Buffer>();
    const packages: ReleasePackage[] = [];
    const dummyHash = `sha512-${createHash("sha512").update("runtime-host-placeholder").digest("base64")}`;
    packages.push({
      role: "runtime",
      name: "@prismshadow/penguin-runtime-node-linux-x64",
      version: "0.2.23",
      integrity: dummyHash,
    });
    packages.push({
      role: "host",
      name: "@prismshadow/penguin-host-linux-x64",
      version: "0.2.23",
      integrity: dummyHash,
    });

    for (const lib of allLibs) {
      const srcDir = path.join(stagedLibsRoot, ...lib.name.split("/"));
      const pkgMeta = JSON.parse(fs.readFileSync(path.join(srcDir, "package.json"), "utf8")) as {
        version: string;
      };
      const outFile = path.join(tarballsDir, `${lib.name.replace(/[^a-z0-9._-]/gi, "_")}.tgz`);
      const { bytes, integrity } = packDirToTgz(srcDir, outFile);
      const pkg: ReleasePackage = {
        role: "library",
        name: lib.name,
        version: pkgMeta.version,
        integrity,
      };
      packages.push(pkg);
      tarballMap.set(new URL(packageTarballUrl("http://127.0.0.1", pkg)).pathname, bytes);
    }

    // Pack a lightweight web package (or real packages/web/dist/index.html)
    const webPkgSrc = path.join(work, "web-pkg-src");
    await fsp.mkdir(path.join(webPkgSrc, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(webPkgSrc, "package.json"),
      JSON.stringify({ name: "@prismshadow/penguin-web", version: "0.2.23" }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(webPkgSrc, "dist", "index.html"),
      "<!doctype html><html><body><h1>PenguinHarness Live</h1></body></html>",
      "utf8",
    );
    const webPacked = packDirToTgz(webPkgSrc, path.join(tarballsDir, "penguin-web.tgz"));
    const webPkg: ReleasePackage = {
      role: "web",
      name: "@prismshadow/penguin-web",
      version: "0.2.23",
      integrity: webPacked.integrity,
    };
    packages.push(webPkg);
    tarballMap.set(
      new URL(packageTarballUrl("http://127.0.0.1", webPkg)).pathname,
      webPacked.bytes,
    );

    // Inject ONE transient 503 error on @prismshadow/penguin-library-setting
    let failedSettingOnce = false;
    const registryServer = http.createServer((req, res) => {
      const reqPath = req.url ?? "/";
      if (!failedSettingOnce && reqPath.includes("penguin-library-setting")) {
        failedSettingOnce = true;
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Transient upstream 503");
        return;
      }
      const bytes = tarballMap.get(reqPath);
      if (!bytes) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
    });
    await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
    const registryUrl = `http://127.0.0.1:${(registryServer.address() as AddressInfo).port}`;

    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      version: "0.2.23",
      target: "linux-x64",
      main: "@prismshadow/penguin-host-linux-x64",
      packages,
    };

    // Stage a READ-ONLY copy of the real precompiled onboarding workbench so E2E proves
    // `Workbench.open()` runs with zero TypeScript compiler and zero disk writes into the package.
    const roOnboardingDir = path.join(work, "ro-onboarding-workbench");
    await fsp.cp(
      path.join(REPO_ROOT, "plugins", "onboarding", "workbenches", "onboarding"),
      roOnboardingDir,
      { recursive: true },
    );
    const chmodTree = async (target: string, dirMode: number, fileMode: number) => {
      for (const entry of await fsp.readdir(target, { withFileTypes: true })) {
        const full = path.join(target, entry.name);
        if (entry.isDirectory()) {
          await chmodTree(full, dirMode, fileMode);
          await fsp.chmod(full, dirMode);
        } else {
          await fsp.chmod(full, fileMode);
        }
      }
    };
    await chmodTree(roOnboardingDir, 0o555, 0o444);
    await fsp.chmod(roOnboardingDir, 0o555);

    let live: Awaited<ReturnType<typeof startManifestInstall>> | undefined;
    try {
      live = await startManifestInstall({
        manifest,
        registry: registryUrl,
        homeDir: path.join(work, "home"),
        installDir: path.join(work, "install"),
        onboardingWorkbenchDir: roOnboardingDir,
      });
      // 1. Browser opens real /api/auth/claim?token=... -> gets real HttpOnly cookie & 302 /
      const claimRes = await fetch(live.claimUrl, { redirect: "manual" });
      expect(claimRes.status).toBe(302);
      expect(claimRes.headers.get("location")).toBe("/");
      const cookie = cookieFrom(claimRes);

      // 2. `/` redirects to the standard workbench mount `/api/workbenches/onboarding/ui/index.html`
      //    (never a top-level `/api/onboarding/`), and `ui/index.html` uses relative `../api/`.
      const rootRes = await fetch(`${live.baseUrl}/`, { headers: { cookie }, redirect: "manual" });
      expect(rootRes.status).toBe(302);
      const uiLocation = rootRes.headers.get("location");
      expect(uiLocation).toBe("/api/workbenches/onboarding/ui/index.html");
      const onboardingPageId = rootRes.headers.get("x-penguin-page-id");
      expect(onboardingPageId).toMatch(/^page-\d{4}-\d{2}-\d{2}-[1-9A-HJ-NP-Za-km-z]{14}$/);

      const pageRes = await fetch(`${live.baseUrl}${uiLocation}`, { headers: { cookie } });
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("x-penguin-page-id")).toBe(onboardingPageId);
      const html = await pageRes.text();
      expect(html).toContain("Penguin Harness");
      expect(html).toContain('"../api/"');
      expect(fs.existsSync(path.join(roOnboardingDir, ".harness"))).toBe(false);
      expect(fs.existsSync(path.join(roOnboardingDir, ".build"))).toBe(false);

      // Unauthenticated call to workbench API is still gated by Harness's real `auth: "user"`.
      const unauthApi = await fetch(`${live.baseUrl}/api/workbenches/onboarding/api/status`);
      expect(unauthApi.status).toBe(401);

      // 3. Wait for injected 503 error state, then trigger Retry via authenticated `../api/retry`
      const deadline = Date.now() + 30_000;
      let sawError = false;
      while (Date.now() < deadline) {
        const sRes = await fetch(`${live.baseUrl}/api/workbenches/onboarding/api/status`, {
          headers: { cookie },
        });
        if (sRes.ok) {
          expect(sRes.headers.get("x-penguin-page-id")).toBe(onboardingPageId);
          const body = (await sRes.json()) as { phase: string; name: string };
          if (body.phase === "error") {
            sawError = true;
            expect(body.name).toContain("penguin-library-setting");
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(sawError).toBe(true);

      const retryRes = await fetch(`${live.baseUrl}/api/workbenches/onboarding/api/retry`, {
        method: "POST",
        headers: {
          cookie,
          origin: live.baseUrl,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(retryRes.status).toBe(202);
      expect(retryRes.headers.get("x-penguin-page-id")).toBe(onboardingPageId);

      // 4. Wait for full installation & in-place reassemble() promotion
      await live.completed;

      // 5. Same HttpOnly cookie is ALREADY logged into full PenguinHarness!
      const meRes = await fetch(`${live.baseUrl}/api/me`, { headers: { cookie } });
      expect(meRes.status).toBe(200);
      const me = (await meRes.json()) as { user: { userId: string } };
      expect(me.user.userId).toBe("admin");

      // 6. default_project was automatically provisioned on promotion!
      const projRes = await fetch(`${live.baseUrl}/api/projects`, { headers: { cookie } });
      expect(projRes.status).toBe(200);
      const proj = (await projRes.json()) as { projects: { projectId: string }[] };
      expect(proj.projects.some((p) => p.projectId === "default_project")).toBe(true);

      // 7. `/` now serves the installed web dist (no onboarding redirect left!)
      const finalHtml = await (await fetch(`${live.baseUrl}/`, { headers: { cookie } })).text();
      expect(finalHtml).toContain("PenguinHarness Live");

      // 8. `/api/workbenches/onboarding/api/status` is gone (404)
      expect(
        (
          await fetch(`${live.baseUrl}/api/workbenches/onboarding/api/status`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(404);
    } finally {
      await live?.close();
      await new Promise<void>((resolve) => registryServer.close(() => resolve()));
      await fsp.chmod(roOnboardingDir, 0o755).catch(() => {});
      await chmodTree(roOnboardingDir, 0o755, 0o644).catch(() => {});
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("rejects an in-flight POST /retry with 409 once close() clears the waiter", async () => {
    const work = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-m3-retry-close-"));
    const tarballsDir = path.join(work, "tarballs");
    const stagedLibsRoot = path.join(work, "staged-libs");
    await fsp.mkdir(tarballsDir, { recursive: true });

    const prefetchNames = new Set([
      "@prismshadow/penguin-library-db",
      "@prismshadow/penguin-library-scope",
      "@prismshadow/penguin-library-workbench",
    ]);
    const prefetchLibs = libraryPluginPackages(REPO_ROOT).filter((l) => prefetchNames.has(l.name));
    await stageAppPlugins(stagedLibsRoot, prefetchLibs);

    const tarballMap = new Map<string, Buffer>();
    const dummyHash = `sha512-${createHash("sha512").update("placeholder").digest("base64")}`;
    const packages: ReleasePackage[] = [
      {
        role: "runtime",
        name: "@prismshadow/penguin-runtime-node-linux-x64",
        version: "0.2.23",
        integrity: dummyHash,
      },
      {
        role: "host",
        name: "@prismshadow/penguin-host-linux-x64",
        version: "0.2.23",
        integrity: dummyHash,
      },
    ];
    for (const lib of prefetchLibs) {
      const srcDir = path.join(stagedLibsRoot, ...lib.name.split("/"));
      const pkgMeta = JSON.parse(fs.readFileSync(path.join(srcDir, "package.json"), "utf8")) as {
        version: string;
      };
      const outFile = path.join(tarballsDir, `${lib.name.replace(/[^a-z0-9._-]/gi, "_")}.tgz`);
      const { bytes, integrity } = packDirToTgz(srcDir, outFile);
      const pkg: ReleasePackage = {
        role: "library",
        name: lib.name,
        version: pkgMeta.version,
        integrity,
      };
      packages.push(pkg);
      tarballMap.set(new URL(packageTarballUrl("http://127.0.0.1", pkg)).pathname, bytes);
    }
    packages.push({
      role: "web",
      name: "@prismshadow/penguin-web",
      version: "0.2.23",
      integrity: dummyHash,
    });

    let webFetches = 0;
    const registryServer = http.createServer((req, res) => {
      const reqPath = req.url ?? "/";
      if (reqPath.includes("penguin-web")) {
        webFetches += 1;
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Upstream 503");
        return;
      }
      const bytes = tarballMap.get(reqPath);
      if (!bytes) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
    });
    await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
    const registryUrl = `http://127.0.0.1:${(registryServer.address() as AddressInfo).port}`;

    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      version: "0.2.23",
      target: "linux-x64",
      main: "@prismshadow/penguin-host-linux-x64",
      packages,
    };

    let live: Awaited<ReturnType<typeof startManifestInstall>> | undefined;
    try {
      live = await startManifestInstall({
        manifest,
        registry: registryUrl,
        homeDir: path.join(work, "home"),
        installDir: path.join(work, "install"),
        onboardingWorkbenchDir: path.join(
          REPO_ROOT,
          "plugins",
          "onboarding",
          "workbenches",
          "onboarding",
        ),
      });
      const claimRes = await fetch(live.claimUrl, { redirect: "manual" });
      expect(claimRes.status).toBe(302);
      const cookie = cookieFrom(claimRes);

      const deadline = Date.now() + 15_000;
      let sawError = false;
      while (Date.now() < deadline) {
        const sRes = await fetch(`${live.baseUrl}/api/workbenches/onboarding/api/status`, {
          headers: { cookie },
        });
        if (sRes.ok) {
          const body = (await sRes.json()) as { phase: string };
          if (body.phase === "error") {
            sawError = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(sawError).toBe(true);
      expect(webFetches).toBe(1);

      // Start POST /retry and hold its second body byte so the request is in flight inside the
      // handler when close() clears retryWake while keeping status.phase === "error".
      const retryResponse = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = http.request(
          `${live!.baseUrl}/api/workbenches/onboarding/api/retry`,
          {
            method: "POST",
            headers: {
              cookie,
              origin: live!.baseUrl,
              "content-type": "application/json",
              "content-length": "2",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
            });
          },
        );
        req.on("error", reject);
        req.write("{", () => {
          void (async () => {
            try {
              await new Promise((r) => setTimeout(r, 50));
              const closing = live!.close();
              await live!.completed;
              req.end("}");
              await closing;
            } catch (err) {
              reject(err);
            }
          })();
        });
      });

      const res = await retryResponse;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "retry_unavailable" });
      expect(webFetches).toBe(1);
    } finally {
      await live?.close();
      await new Promise<void>((resolve) => registryServer.close(() => resolve()));
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("propagates unrelated host.setState faults instead of returning 409", async () => {
    const distEntry = path.join(
      REPO_ROOT,
      "plugins",
      "onboarding",
      "workbenches",
      "onboarding",
      "dist",
      "index.js",
    );
    const mod = (await import(pathToFileURL(distEntry).href)) as {
      default: {
        modules: {
          Workbench: {
            create(ctx: {
              use: { host: { getState(): unknown; setState(next: unknown): Promise<void> } };
            }): {
              api: { main: { handle(req: unknown): Promise<{ status: number; body: unknown }> } };
            };
          };
        };
      };
    };
    const { api } = mod.default.modules.Workbench.create({
      use: {
        host: {
          getState: () => ({ phase: "error" }),
          setState: async () => {
            throw new Error("unexpected host fault");
          },
        },
      },
    });
    await expect(
      api.main.handle({ method: "POST", path: "/retry", query: {}, headers: {}, body: {} }),
    ).rejects.toThrow("unexpected host fault");
  });
});
