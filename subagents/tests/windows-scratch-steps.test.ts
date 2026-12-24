import { closeSync, existsSync } from "node:fs";
import { cp, link, lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimScratch, compilerScratchArea, leaseOf, removeScratch } from "../src/windows-scratch-lease.js";
import { checkAndRetireScratch, listScratchEntries, removeRetiredScratch } from "../src/windows-scratch-steps.js";
import { reclaimCompilerScratch } from "../src/windows-scratch.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const files = vi.hoisted(() => ({
  isExclusive: true,
  /** What somebody else holds. */
  held: new Set<string>(),
  beforeStep: undefined as ((step: string, path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const steps = ["lstat", "realpath", "opendir", "readdir", "unlink", "rmdir"] as const;
  const observed = steps.map((step) => [
    step,
    async (path: string, ...rest: unknown[]) => {
      await files.beforeStep?.(step, path);
      return (actual[step] as (path: string, ...rest: unknown[]) => Promise<unknown>)(path, ...rest);
    },
  ]);
  return {
    ...actual,
    ...Object.fromEntries(observed),
    open: async (path: string, flags: string | number) => {
      await files.beforeStep?.("open", path);
      if (files.held.has(path)) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return actual.open(path, files.isExclusive || typeof flags === "string" ? flags : flags & ~0x10000000);
    },
  };
});

const { signal } = new AbortController();
const RUN = "0b7c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3";
const LIVE_RUN = "1b7c1d2e-3f40-4a5b-9c6d-7e8f90a1b2c3";

describe("steps of the compiler scratch recovery", () => {
  let area: string;

  beforeEach(async () => {
    vi.stubEnv("LOCALAPPDATA", await makeTempDir());
    area = compilerScratchArea();
    files.isExclusive = true;
    files.held.clear();
    files.beforeStep = undefined;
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
    await abandon(RUN);
    const live = await abandon(LIVE_RUN);
    files.held.add(leaseOf(live));

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await readdir(area)).toEqual([LIVE_RUN]);
  });

  it("marks the lease before it reports a run as retired, and recognizes the mark", async () => {
    const directory = await abandon(RUN);
    const claimed = await readFile(leaseOf(directory), "utf8");

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "retired", directory });
    const retired = await readFile(leaseOf(directory), "utf8");
    // The launcher and the job helper compare the whole lease with the run's name.
    expect(claimed.trim()).toBe(RUN);
    expect(retired.trim()).not.toBe(RUN);

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "retired", directory });
    expect(await readFile(leaseOf(directory), "utf8")).toBe(retired);
  });

  it("does not retire a run on a runtime that cannot open a lease exclusively", async () => {
    files.isExclusive = false;
    const directory = await abandon(RUN);

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "unverified" });
    expect(await readFile(leaseOf(directory), "utf8")).toBe(`${RUN}\n`);
  });

  it.each(["", "other\n", `${RUN}\nretired`])("does not verify a lease that says %j", async (text) => {
    const directory = await abandon(RUN);
    await writeFile(leaseOf(directory), text);

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
  });

  it("does not count a run that finished its own cleanup after it was listed", async () => {
    const directory = await abandon(RUN);
    await rm(directory, { recursive: true });

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "active" });
  });

  it("finishes a removal that was interrupted when only the lease was left", async () => {
    await rm(join(await abandon(RUN), "abc"), { recursive: true });

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await readdir(area)).toEqual([]);
  });

  /** Moves the lease out of the directory and puts a link to it, or a second name of it, in its place. */
  async function leadLeaseOutside(directory: string, how: typeof link | typeof symlink) {
    const outside = join(await makeTempDir(), "outside.txt");
    await rename(leaseOf(directory), outside);
    await how(outside, leaseOf(directory));
    return outside;
  }

  it.each([
    { kind: "symbolic link", how: symlink },
    { kind: "hard link", how: link },
  ])("neither trusts nor writes to a lease that is a $kind", async ({ how }) => {
    const directory = await abandon(RUN);
    const outside = await leadLeaseOutside(directory, how);

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(await readFile(outside, "utf8")).toBe(`${RUN}\n`);
    expect(await readdir(area)).toEqual([RUN]);
    expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
  });

  it("does not write to a file that a link leads to since the lease was looked at", async () => {
    const directory = await abandon(RUN);
    let outside!: string;
    files.beforeStep = async (step, path) => {
      if (step !== "open" || path !== leaseOf(directory)) return;
      files.beforeStep = undefined;
      outside = join(await makeTempDir(), "outside.txt");
      await writeFile(outside, `${RUN}\n`);
      await rm(leaseOf(directory));
      await symlink(outside, leaseOf(directory));
    };

    expect(await checkAndRetireScratch(directory, signal)).toEqual({ state: "unverified" });
    expect(await readFile(outside, "utf8")).toBe(`${RUN}\n`);
  });

  it("does not remove a retired run whose lease was replaced by a link", async () => {
    const directory = await abandon(RUN);
    await checkAndRetireScratch(directory, signal);
    const outside = await leadLeaseOutside(directory, symlink);
    const text = await readFile(outside, "utf8");
    files.beforeStep = vi.fn(async () => {});

    await expect(removeRetiredScratch(directory, signal)).rejects.toThrow("unverified");
    expect(files.beforeStep).not.toHaveBeenCalledWith("open", leaseOf(directory));
    expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
    expect((await lstat(leaseOf(directory))).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, "utf8")).toBe(text);
  });

  it("does not remove a link that replaced the directory of a retired run", async () => {
    const directory = await abandon(RUN);
    await checkAndRetireScratch(directory, signal);
    const outside = join(await makeTempDir(), "outside");
    await rename(directory, outside);
    await symlink(outside, directory, "junction");

    await expect(removeRetiredScratch(directory, signal)).rejects.toThrow("unverified");
    expect((await lstat(directory)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "abc/abc.dll"))).toBe(true);
  });

  it("confirms the removal of a retired run that another recovery removed first", async () => {
    const directory = await abandon(RUN);
    await checkAndRetireScratch(directory, signal);
    await removeRetiredScratch(directory, signal);

    await expect(removeRetiredScratch(directory, signal)).resolves.toBeUndefined();
  });

  it("spares a folder that took the place of a lease", async () => {
    const directory = await abandon(RUN);
    await rm(leaseOf(directory));
    const file = await writeFileIn(leaseOf(directory), "data.txt", "keep");

    await expect(removeScratch(directory, () => {})).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("keep");
  });

  // The last two differ from a run's name only in the version and the variant of the UUID.
  it.each(["notes", RUN.toUpperCase(), RUN.replace("-4", "-1"), RUN.replace("-8", "-c")])(
    "keeps a folder with a matching lease but a name that no run gets: %s",
    async (name) => {
      const directory = await abandon(name);

      expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
      expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
    },
  );

  type Interfere = <T>(run: () => Promise<T>, act: () => Promise<void>) => Promise<T>;

  /** Repeats `attempt`, which acts before the first file operation of its run, then before the second one, until none is left. */
  async function atEveryStep(attempt: (interfere: Interfere) => Promise<void>) {
    for (let target = 1, step = 0; step === target - 1; target++) {
      step = 0;
      await attempt(async (run, act) => {
        files.beforeStep = async () => {
          if (step < target && ++step === target) await act();
        };
        try {
          return await run();
        } finally {
          files.beforeStep = undefined;
        }
      });
    }
  }

  /** Whether the directory could be moved: Windows refuses to move one that something holds in place. */
  const moveAway = async (directory: string) =>
    rename(directory, join(await makeTempDir(), "moved")).then(
      () => true,
      () => false,
    );

  const replacements = {
    "a folder with data": async (path: string) => void (await writeFileIn(path, "data.txt", "keep")),
    "an empty folder": (path: string) => mkdir(path),
    "a link": async (path: string) => symlink(await makeTempDir(), path, "junction"),
  };

  it.each(Object.keys(replacements) as (keyof typeof replacements)[])(
    "never removes %s that takes the place of a retired run, whenever that happens",
    async (kind) => {
      const outcomes = new Set<string>();
      await atEveryStep(async (interfere) => {
        const directory = await abandon(RUN);
        await checkAndRetireScratch(directory, signal);
        const replaced = { ino: undefined as bigint | undefined };

        const isRemoved = await interfere(
          () =>
            removeRetiredScratch(directory, signal).then(
              () => true,
              () => false,
            ),
          async () => {
            const isMoved = await moveAway(directory);
            outcomes.add(isMoved ? "replaced" : "held in place");
            if (!isMoved) return;
            await replacements[kind](directory);
            replaced.ino = (await lstat(directory, { bigint: true })).ino;
          },
        );

        expect(isRemoved).toBe(replaced.ino === undefined);
        const left = await lstat(directory, { bigint: true }).catch(() => undefined);
        expect(left?.ino).toBe(replaced.ino);
        if (replaced.ino === undefined) return;
        if (kind === "a folder with data") expect(await readdir(directory)).toEqual(["data.txt"]);
        await rm(directory, { recursive: true });
      });
      expect([...outcomes].toSorted()).toEqual(["held in place", "replaced"]);
    },
  );

  const contentOf = async (directory: string) => {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    return Promise.all(paths.toSorted().map(async (path) => [path, await readFile(path, "utf8")]));
  };

  const recover = () => reclaimCompilerScratch();
  const remove = (directory: string) => removeRetiredScratch(directory, signal).catch(() => {});

  it.each([
    { what: "the area", during: "a recovery", run: recover, pathIn: () => area },
    { what: "the area", during: "a removal", run: remove, pathIn: () => area },
    { what: "a directory of the run", during: "a removal", run: remove, pathIn: (run: string) => join(run, "abc") },
  ])(
    "never changes what a link leads to that takes the place of $what during $during, whenever that happens",
    { timeout: 30_000 },
    async ({ run, pathIn }) => {
      const outcomes = new Set<string>();
      await atEveryStep(async (interfere) => {
        const directory = await abandon(RUN);
        await checkAndRetireScratch(directory, signal);
        const path = pathIn(directory);
        const copy = join(await makeTempDir(), "copy");
        await cp(path, copy, { recursive: true });
        const content = await contentOf(copy);
        let isMoved = false;

        await interfere<unknown>(
          () => run(directory),
          async () => {
            isMoved = await moveAway(path);
            outcomes.add(isMoved ? "replaced" : "held in place");
            if (isMoved) await symlink(copy, path, "junction");
          },
        );

        expect(await contentOf(copy)).toEqual(content);
        if (!isMoved) expect(await readdir(area)).toEqual([]);
        await rm(area, { recursive: true });
      });
      expect([...outcomes].toSorted()).toEqual(["held in place", "replaced"]);
    },
  );

  it("neither retires nor removes anything once its time is over", async () => {
    const directory = await abandon(RUN);
    const expired = AbortSignal.abort(new Error("expired"));

    await expect(checkAndRetireScratch(directory, expired)).rejects.toThrow("expired");
    await expect(removeRetiredScratch(directory, expired)).rejects.toThrow("expired");

    expect(await readFile(leaseOf(directory), "utf8")).toBe(`${RUN}\n`);
    expect(existsSync(directory)).toBe(true);
  });

  it.each([
    { what: "the area", pathIn: () => area },
    { what: "a directory of the run", pathIn: (run: string) => join(run, "abc") },
  ])("starts nothing more when its time ends while it looks at $what", async ({ pathIn }) => {
    const directory = await abandon(RUN);
    await checkAndRetireScratch(directory, signal);
    const expiry = new AbortController();
    const late: string[] = [];
    files.beforeStep = async (step, path) => {
      if (expiry.signal.aborted) late.push(step);
      if (step === "lstat" && path === pathIn(directory)) expiry.abort(new Error("expired"));
    };

    await expect(removeRetiredScratch(directory, expiry.signal)).rejects.toThrow("expired");

    expect(late).toEqual([]);
    expect(existsSync(join(directory, "abc/abc.dll"))).toBe(true);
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
