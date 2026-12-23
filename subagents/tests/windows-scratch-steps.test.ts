import { closeSync, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimScratch, compilerScratchArea, leaseOf } from "../src/windows-scratch-lease.js";
import { checkAndRetireScratch, listScratchEntries, removeRetiredScratch } from "../src/windows-scratch-steps.js";
import { reclaimCompilerScratch } from "../src/windows-scratch.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const sharing = vi.hoisted(() => ({ isEnforced: true, held: new Set<string>() }));

/** Refuses to open what somebody holds, as Windows does. Only recovery opens files through node:fs/promises. */
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (path: string, flags: string | number) => {
      if (sharing.held.has(path)) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      // Windows itself would enforce the exclusive flag.
      const file = await actual.open(path, sharing.isEnforced ? flags : "r+");
      if (sharing.isEnforced) {
        sharing.held.add(path);
        const close = file.close.bind(file);
        file.close = () => {
          sharing.held.delete(path);
          return close();
        };
      }
      return file;
    },
  };
});

const { signal } = new AbortController();

describe("steps of the compiler scratch recovery", () => {
  let area: string;

  beforeEach(async () => {
    vi.stubEnv("LOCALAPPDATA", await makeTempDir());
    area = compilerScratchArea();
    sharing.isEnforced = true;
    sharing.held.clear();
  });

  afterEach(() => vi.unstubAllEnvs());

  /** Leaves what a killed parent leaves. */
  async function abandon(marker: string) {
    const { directory, lease } = claimScratch(marker);
    closeSync(lease);
    await writeFileIn(directory, "abc/abc.dll", "");
    return directory;
  }

  it("removes an abandoned run and keeps one whose lease is held, without counting it", async () => {
    await abandon("abandoned");
    const live = await abandon("live");
    sharing.held.add(leaseOf(live));

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await readdir(area)).toEqual(["live", "live.lease"]);
  });

  it("marks the lease before it reports a run as retired, and recognizes the mark", async () => {
    const directory = await abandon("run");
    const claimed = await readFile(leaseOf(directory), "utf8");

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "retired", directory });
    const retired = await readFile(leaseOf(directory), "utf8");
    // The launcher and the job helper compare the whole lease with the run's name.
    expect(claimed.trim()).toBe("run");
    expect(retired.trim()).not.toBe("run");

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "retired", directory });
    expect(await readFile(leaseOf(directory), "utf8")).toBe(retired);
  });

  it("does not retire a run on a runtime that cannot open a lease exclusively", async () => {
    sharing.isEnforced = false;
    const directory = await abandon("run");

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "unverified" });
    expect(await readFile(leaseOf(directory), "utf8")).toBe("run\n");
  });

  it.each(["", "other\n", "run\nretired"])("does not verify a lease that says %j", async (text) => {
    const directory = await abandon("run");
    await writeFile(leaseOf(directory), text);

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
  });

  it("does not count a run that finished its own cleanup after it was listed", async () => {
    const directory = await abandon("run");
    await rm(directory, { recursive: true });
    await rm(leaseOf(directory));

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "active" });
  });

  it("removes the lease that an interrupted removal left", async () => {
    await rm(await abandon("run"), { recursive: true });

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await readdir(area)).toEqual([]);
  });

  it("neither retires nor removes anything once its time is over", async () => {
    const directory = await abandon("run");
    const expired = AbortSignal.abort(new Error("expired"));

    await expect(checkAndRetireScratch(directory, expired)).rejects.toThrow("expired");
    await expect(removeRetiredScratch(directory, expired)).rejects.toThrow("expired");

    expect(await readFile(leaseOf(directory), "utf8")).toBe("run\n");
    expect(existsSync(directory)).toBe(true);
  });

  it("lists an area that is a link instead of what it leads to", async () => {
    const outside = await makeTempDir();
    await mkdir(join(outside, "run"));
    await symlink(outside, area, "junction");

    const listed = [];
    for await (const entry of listScratchEntries(area, signal)) listed.push(entry);

    expect(listed).toEqual([{ path: area, kind: "link" }]);
  });

  it("counts an area that it cannot list", async () => {
    await writeFile(area, "");

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
  });
});
