import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootModules,
  moduleDefOf,
  wire,
  type IfaceTable,
  type ManifestTable,
  type Resources,
} from "@prismshadow/penguin-core/kernel";
import {
  encodeServerId,
  generateServerId,
  SCOPE_SCHEMA_SQL,
  ScopeIdsRepo,
  type ScopeIds,
} from "@prismshadow/penguin-library-scope";
import workbenchIfaces from "../ifaces.json" with { type: "json" };
import { Workbench, WorkbenchModule } from "../src/page.js";

const noResources: Resources = { register: () => () => {}, claim: () => undefined };

async function bootWorkbench() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCOPE_SCHEMA_SQL);
  const scopeIds: ScopeIds = wire(ScopeIdsRepo, {
    db: { prepare: sqlite.prepare.bind(sqlite), exec: sqlite.exec.bind(sqlite) },
    identity: { serverId: encodeServerId(generateServerId()) },
  });
  const table = workbenchIfaces as unknown as IfaceTable & { modules: ManifestTable };
  const hostTable: IfaceTable = {
    ifaces: {
      ...table.ifaces,
      "penguin.server#WebShell": {
        name: "WebShell",
        methods: {},
        slots: { sessionTabs: { data: { key: "string", title: "string" } } },
      },
    },
    types: table.types,
  };
  const tree = await bootModules(moduleDefOf(WorkbenchModule, { manifests: table.modules }), {
    ifaces: table,
    resources: noResources,
    published: {
      ifaces: {
        Host: {
          scopeIds: table.ifaces["penguin#ScopeIds"]!,
          clock: table.ifaces["penguin#Clock"]!,
          log: table.ifaces["penguin#Log"]!,
          platformTable: table.ifaces["penguin#WorkbenchPlatformTable"]!,
        },
      },
      values: {
        Host: {
          scopeIds,
          clock: { now: () => new Date(2026, 11, 25, 12, 0, 0) },
          log: { line: () => undefined },
          platformTable: { table: () => hostTable },
        },
      },
    },
  });
  return {
    workbench: tree.api<Workbench>("WorkbenchModule", "Workbench"),
    reservations: () =>
      Number(
        (sqlite.prepare("SELECT COUNT(*) AS n FROM scope_id_reservations").get() as { n: number })
          .n,
      ),
    dispose: () => {
      tree.dispose();
      sqlite.close();
    },
  };
}

describe("Workbench directory contract and #2243 pageId lifecycle", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("describes with 0 reservations, opens precompiled ESM, preserves pageId across reload, and retires on dispose", async () => {
    const rt = await bootWorkbench();
    cleanups.push(() => rt.dispose());

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-wb-page-"));
    cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
    await fsp.mkdir(path.join(dir, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "headless-app",
        version: "1.0.0",
        type: "module",
        main: "./dist/index.js",
        penguin: {
          modules: [
            {
              name: "Workbench",
              requires: { host: { iface: "penguin#WorkbenchHost", from: "Host" } },
              provides: { main: "penguin#WorkbenchMain" },
              contributes: {},
            },
          ],
        },
      }),
    );
    const writeVersion = (version: number) =>
      fsp.writeFile(
        path.join(dir, "dist", "index.js"),
        `export default { modules: { Workbench: { create(ctx) { return { api: { main: { async handle() { return { status: 200, body: { version: ${version}, pageId: ctx.pageId, hostPageId: ctx.use.host.pageId } }; } } } }; } } } };\n`,
      );
    await writeVersion(1);

    const desc = await rt.workbench.describe(dir);
    expect(desc.name).toBe("headless-app");
    expect(rt.reservations()).toBe(0);

    const page = await rt.workbench.open(dir);
    expect(page.pageId).toMatch(/^page-2026-12-25-[1-9A-HJ-NP-Za-km-z]{14}$/);
    expect(rt.reservations()).toBe(1);
    const req = { method: "GET", path: "/", query: {}, headers: {}, body: null };
    expect((await page.main!.handle(req)).body).toEqual({
      version: 1,
      pageId: page.pageId,
      hostPageId: page.pageId,
    });

    await writeVersion(2);
    await page.reload();
    expect(rt.reservations()).toBe(1);
    expect((await page.main!.handle(req)).body).toMatchObject({ version: 2, pageId: page.pageId });

    await fsp.writeFile(path.join(dir, "dist", "index.js"), "export default { broken: true };\n");
    await expect(page.reload()).rejects.toThrow();
    expect((await page.main!.handle(req)).body).toMatchObject({ version: 2, pageId: page.pageId });

    await writeVersion(3);
    const firstId = page.pageId;
    page.dispose();
    await expect(page.reload()).rejects.toThrow("workbench page disposed");

    const reopened = await rt.workbench.open(dir);
    expect(reopened.pageId).not.toBe(firstId);
    expect(rt.reservations()).toBe(2);
    expect((await reopened.main!.handle(req)).body).toMatchObject({
      version: 3,
      pageId: reopened.pageId,
    });
    reopened.dispose();
  });

  it("blocks provisional reload state writes and retires stalled reload subscriptions on dispose", async () => {
    const rt = await bootWorkbench();
    cleanups.push(() => rt.dispose());

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-wb-page-guard-"));
    cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
    await fsp.mkdir(path.join(dir, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "guarded-app",
        version: "1.0.0",
        type: "module",
        main: "./dist/index.js",
        penguin: {
          modules: [
            {
              name: "Workbench",
              requires: { host: { iface: "penguin#WorkbenchHost", from: "Host" } },
              provides: { main: "penguin#WorkbenchMain" },
              contributes: {},
            },
          ],
        },
      }),
    );
    await fsp.writeFile(
      path.join(dir, "dist", "index.js"),
      `export default {
        modules: {
          Workbench: {
            create(ctx) {
              return {
                api: {
                  main: {
                    async handle(req) {
                      if (req.method === "POST") {
                        await ctx.use.host.setState(req.body);
                        return { status: 200, body: { saved: true } };
                      }
                      return { status: 200, body: { state: ctx.use.host.getState() } };
                    },
                  },
                },
              };
            },
          },
        },
      };\n`,
    );

    let unsubscribed = 0;
    let createSessionCalls = 0;
    let runCalls = 0;
    const page = await rt.workbench.open(dir, {
      createHost: () => ({
        subscribe: () => () => {
          unsubscribed += 1;
        },
        createSession: async () => {
          createSessionCalls += 1;
          return { sessionId: "s1" };
        },
        run: async () => {
          runCalls += 1;
          return { sessionId: "s1", queued: false };
        },
      }),
    });

    await page.main!.handle({
      method: "POST",
      path: "/",
      query: {},
      headers: {},
      body: { keep: "live" },
    });
    expect(JSON.parse(await fsp.readFile(path.join(dir, "state.json"), "utf8"))).toEqual({
      keep: "live",
    });

    // A provisional reload candidate that mutates getState() or writes state before failing must
    // not corrupt either the retained live page's in-memory state or state.json on disk.
    await fsp.writeFile(
      path.join(dir, "dist", "index.js"),
      `export default {
        modules: {
          Workbench: {
            async create(ctx) {
              const s = ctx.use.host.getState();
              if (s && typeof s === "object") s.keep = "mutated";
              await ctx.use.host.setState({ corrupted: true });
              throw new Error("boom");
            },
          },
        },
      };\n`,
    );
    await expect(page.reload()).rejects.toThrow("workbench cannot persist state before activation");
    expect(
      (await page.main!.handle({ method: "GET", path: "/", query: {}, headers: {}, body: null }))
        .body,
    ).toEqual({
      state: { keep: "live" },
    });
    expect(JSON.parse(await fsp.readFile(path.join(dir, "state.json"), "utf8"))).toEqual({
      keep: "live",
    });

    // A stalled reload that subscribed before page.dispose() must retire its subscription immediately
    // and reject post-disposal host effects.
    let releaseBoot!: () => void;
    let bootStarted!: () => void;
    const bootStartedPromise = new Promise<void>((r) => {
      bootStarted = r;
    });
    const stalledGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    (globalThis as Record<string, unknown>).__wbTestGate = { bootStarted, stalledGate };
    cleanups.push(() => {
      delete (globalThis as Record<string, unknown>).__wbTestGate;
    });
    await fsp.writeFile(
      path.join(dir, "dist", "index.js"),
      `export default {
        modules: {
          Workbench: {
            async create(ctx) {
              ctx.use.host.subscribe("s1", () => {});
              globalThis.__wbTestGate.bootStarted();
              await globalThis.__wbTestGate.stalledGate;
              let createErr = null;
              let runErr = null;
              try { await ctx.use.host.createSession("a"); } catch (e) { createErr = e.message; }
              try { await ctx.use.host.run("s1", "hi"); } catch (e) { runErr = e.message; }
              globalThis.__wbTestGate.errors = { createErr, runErr };
              return { api: { main: { async handle() { return { status: 200, body: {} }; } } } };
            },
          },
        },
      };\n`,
    );

    const reloadPromise = page.reload();
    await bootStartedPromise;
    expect(unsubscribed).toBe(0);
    page.dispose();
    expect(unsubscribed).toBe(1);
    releaseBoot();
    await expect(reloadPromise).rejects.toThrow("workbench page disposed");
    expect(createSessionCalls).toBe(0);
    expect(runCalls).toBe(0);
    expect((globalThis as Record<string, unknown>).__wbTestGate).toMatchObject({
      errors: {
        createErr: "workbench instance disposed",
        runErr: "workbench instance disposed",
      },
    });
  });
});
