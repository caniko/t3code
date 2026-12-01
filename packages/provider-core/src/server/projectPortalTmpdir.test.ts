// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { applyProjectPortalTmpdir, resolveProjectPortalTmpdir } from "./projectPortalTmpdir.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePortalFixture(
  projectKey = "owned/example",
  options?: { readonly provisionScratch?: boolean },
) {
  const root = NodeFS.realpathSync(makeTempDir("t3-portal-tmpdir-"));
  const hostTmp = NodePath.join(root, "scratch-tmp");
  const projectsScratch = NodePath.join(hostTmp, "projects");
  const targetScratch = NodePath.join(projectsScratch, projectKey);
  const portal = NodePath.join(root, "ProjectState", "by-project", projectKey);
  const checkout = NodePath.join(root, "projects", projectKey);

  NodeFS.mkdirSync(projectsScratch, { recursive: true });
  if (options?.provisionScratch !== false) {
    NodeFS.mkdirSync(targetScratch, { recursive: true });
  }
  NodeFS.mkdirSync(portal, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });
  NodeFS.symlinkSync(targetScratch, NodePath.join(portal, "scratch"));
  NodeFS.symlinkSync(portal, NodePath.join(checkout, ".work"));

  return { root, hostTmp, projectsScratch, targetScratch, portal, checkout };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("resolveProjectPortalTmpdir", () => {
  it("resolves a provisioned portal scratch directory from a checkout or nested subdir", () => {
    const { hostTmp, targetScratch, checkout } = makePortalFixture("owned/phemus");
    const nested = NodePath.join(checkout, "crates", "core", "src");
    NodeFS.mkdirSync(nested, { recursive: true });

    const resolved = resolveProjectPortalTmpdir(
      nested,
      { TMPDIR: hostTmp },
      { hostTmpdir: hostTmp },
    );
    expect(resolved).toBe(targetScratch);
  });

  it("does not mkdir an unprovisioned scratch leaf at spawn time", () => {
    const { hostTmp, targetScratch, checkout } = makePortalFixture("owned/unprovisioned", {
      provisionScratch: false,
    });
    expect(NodeFS.existsSync(targetScratch)).toBe(false);

    const resolved = resolveProjectPortalTmpdir(
      checkout,
      { TMPDIR: hostTmp },
      { hostTmpdir: hostTmp },
    );
    expect(resolved).toBeUndefined();
    expect(NodeFS.existsSync(targetScratch)).toBe(false);
  });

  it("resolves linked worktrees via their primary checkout gitdir identity and rejects forged pointers", () => {
    const { root, hostTmp, targetScratch, portal, checkout } = makePortalFixture("owned/syndb");
    const wtGitDir = NodePath.join(checkout, ".git", "worktrees", "feat-x");
    const worktree = NodePath.join(root, "projects", "worktrees", "syndb", "feat-x");
    NodeFS.mkdirSync(wtGitDir, { recursive: true });
    NodeFS.mkdirSync(worktree, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(wtGitDir, "commondir"), "../..\n");
    NodeFS.writeFileSync(NodePath.join(wtGitDir, "gitdir"), `${NodePath.join(worktree, ".git")}\n`);
    NodeFS.writeFileSync(NodePath.join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);
    NodeFS.symlinkSync(portal, NodePath.join(worktree, ".work"));

    const resolved = resolveProjectPortalTmpdir(
      worktree,
      { TMPDIR: hostTmp },
      { hostTmpdir: hostTmp },
    );
    expect(resolved).toBe(targetScratch);

    // A second checkout pointing at the same worktree gitdir (without matching back-pointer) must be rejected.
    const impostor = NodePath.join(root, "projects", "worktrees", "syndb", "impostor");
    NodeFS.mkdirSync(impostor, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(impostor, ".git"), `gitdir: ${wtGitDir}\n`);
    NodeFS.symlinkSync(portal, NodePath.join(impostor, ".work"));
    expect(
      resolveProjectPortalTmpdir(impostor, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();

    // A forged gitdir OUTSIDE `<primary>/.git/worktrees/` with matching back-pointer and commondir must be rejected.
    const fakeGitDir = NodePath.join(root, "forged-gitdir");
    const forgedCheckout = NodePath.join(root, "projects", "worktrees", "syndb", "forged");
    NodeFS.mkdirSync(fakeGitDir, { recursive: true });
    NodeFS.mkdirSync(forgedCheckout, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(fakeGitDir, "gitdir"),
      `${NodePath.join(forgedCheckout, ".git")}\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(fakeGitDir, "commondir"),
      `${NodePath.join(checkout, ".git")}\n`,
    );
    NodeFS.writeFileSync(NodePath.join(forgedCheckout, ".git"), `gitdir: ${fakeGitDir}\n`);
    NodeFS.symlinkSync(portal, NodePath.join(forgedCheckout, ".work"));
    expect(
      resolveProjectPortalTmpdir(forgedCheckout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("resolves the flake checkout holding projects/ as owned/<flake>", () => {
    const root = NodeFS.realpathSync(makeTempDir("t3-portal-flake-"));
    const hostTmp = NodePath.join(root, "scratch-tmp");
    const targetScratch = NodePath.join(hostTmp, "projects", "owned", "canix");
    const portal = NodePath.join(root, "ProjectState", "by-project", "owned", "canix");
    const flakeCheckout = NodePath.join(root, "canix");
    NodeFS.mkdirSync(targetScratch, { recursive: true });
    NodeFS.mkdirSync(portal, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(flakeCheckout, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(flakeCheckout, "projects"), { recursive: true });
    NodeFS.symlinkSync(targetScratch, NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(portal, NodePath.join(flakeCheckout, ".work"));

    const resolved = resolveProjectPortalTmpdir(
      NodePath.join(flakeCheckout, "home"),
      { TMPDIR: hostTmp },
      { hostTmpdir: hostTmp },
    );
    expect(resolved).toBeUndefined();

    NodeFS.mkdirSync(NodePath.join(flakeCheckout, "home"), { recursive: true });
    expect(
      resolveProjectPortalTmpdir(
        NodePath.join(flakeCheckout, "home"),
        { TMPDIR: hostTmp },
        { hostTmpdir: hostTmp },
      ),
    ).toBe(targetScratch);
  });

  it("rejects a checkout whose .work points to another project's portal", () => {
    const { root, hostTmp, checkout } = makePortalFixture("owned/project-a");
    const otherPortal = NodePath.join(root, "ProjectState", "by-project", "owned", "project-b");
    const otherScratch = NodePath.join(hostTmp, "projects", "owned", "project-b");
    NodeFS.mkdirSync(otherPortal, { recursive: true });
    NodeFS.mkdirSync(otherScratch, { recursive: true });
    NodeFS.symlinkSync(otherScratch, NodePath.join(otherPortal, "scratch"));
    NodeFS.unlinkSync(NodePath.join(checkout, ".work"));
    NodeFS.symlinkSync(otherPortal, NodePath.join(checkout, ".work"));

    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("rejects a portal whose scratch link points to another project's scratch key", () => {
    const { hostTmp, portal, checkout } = makePortalFixture("owned/project-a");
    const otherScratch = NodePath.join(hostTmp, "projects", "owned", "project-b");
    NodeFS.mkdirSync(otherScratch, { recursive: true });
    NodeFS.unlinkSync(NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(otherScratch, NodePath.join(portal, "scratch"));

    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("re-scopes cleanly when inherited TMPDIR is already another project's portal scratch", () => {
    const { hostTmp, targetScratch, checkout } = makePortalFixture("owned/phemus");
    const otherPortalTmp = NodePath.join(hostTmp, "projects", "owned", "canix");
    NodeFS.mkdirSync(otherPortalTmp, { recursive: true });

    const resolved = resolveProjectPortalTmpdir(
      checkout,
      { TMPDIR: otherPortalTmp },
      { hostTmpdir: otherPortalTmp },
    );
    expect(resolved).toBe(targetScratch);
  });

  it("rejects scratch links pointing outside the host portal scratch root", () => {
    const { root, hostTmp, portal, checkout } = makePortalFixture("owned/escape");
    const outside = NodePath.join(root, "outside");
    NodeFS.mkdirSync(outside, { recursive: true });
    NodeFS.unlinkSync(NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(outside, NodePath.join(portal, "scratch"));

    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("rejects symlinked intermediate directories inside the scratch root", () => {
    const { root, hostTmp, projectsScratch, checkout } = makePortalFixture("owned/swapped", {
      provisionScratch: false,
    });
    const outside = NodePath.join(root, "outside-dir");
    NodeFS.mkdirSync(NodePath.join(outside, "swapped"), { recursive: true });
    NodeFS.symlinkSync(outside, NodePath.join(projectsScratch, "owned"));

    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("ignores real .work directories instead of portal symlinks", () => {
    const root = NodeFS.realpathSync(makeTempDir("t3-portal-real-work-"));
    const hostTmp = NodePath.join(root, "scratch-tmp");
    const checkout = NodePath.join(root, "projects", "owned", "fake");
    NodeFS.mkdirSync(NodePath.join(hostTmp, "projects", "owned", "fake"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(checkout, ".work"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(hostTmp, "projects", "owned", "fake"),
      NodePath.join(checkout, ".work", "scratch"),
    );

    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("respects T3_DISABLE_PORTAL_TMPDIR=1 and win32 opt-out", () => {
    const { hostTmp, checkout } = makePortalFixture("owned/disabled");
    expect(
      resolveProjectPortalTmpdir(
        checkout,
        { TMPDIR: hostTmp, T3_DISABLE_PORTAL_TMPDIR: "1" },
        { hostTmpdir: hostTmp },
      ),
    ).toBeUndefined();
    expect(
      resolveProjectPortalTmpdir(
        checkout,
        { TMPDIR: hostTmp },
        { hostTmpdir: hostTmp, platform: "win32" },
      ),
    ).toBeUndefined();
  });
});

describe("applyProjectPortalTmpdir", () => {
  it("replaces inherited host TMPDIR (including Kiro-style merged env) and keeps matching TMP/TEMP in sync", () => {
    const { hostTmp, targetScratch, checkout } = makePortalFixture("owned/canix");
    const result = applyProjectPortalTmpdir(
      { TMPDIR: hostTmp, TMP: hostTmp, TEMP: "/keep-different", PATH: "/usr/bin" },
      checkout,
      { hostTmpdir: hostTmp },
    );
    expect(result).toEqual({
      TMPDIR: targetScratch,
      TMP: targetScratch,
      TEMP: "/keep-different",
      PATH: "/usr/bin",
    });
  });

  it("resets TMPDIR back to base host TMPDIR when leaving a portal checkout into a non-portal dir", () => {
    const { root, hostTmp } = makePortalFixture("owned/project-a");
    const projectATmp = NodePath.join(hostTmp, "projects", "owned", "project-a");
    const plainDir = NodePath.join(root, "plain-no-portal");
    NodeFS.mkdirSync(plainDir, { recursive: true });

    const result = applyProjectPortalTmpdir(
      { TMPDIR: projectATmp, TMP: projectATmp, PATH: "/usr/bin" },
      plainDir,
      { hostTmpdir: hostTmp },
    );
    expect(result).toEqual({
      TMPDIR: hostTmp,
      TMP: hostTmp,
      PATH: "/usr/bin",
    });
  });

  it("preserves explicit non-host TMPDIR overrides (e.g. Antigravity unpack dir)", () => {
    const { root, hostTmp, checkout } = makePortalFixture("owned/canix");
    const customTmp = NodePath.join(root, "antigravity-unpack-tmp");
    const env = { TMPDIR: customTmp, PATH: "/usr/bin" };
    const result = applyProjectPortalTmpdir(env, checkout, { hostTmpdir: hostTmp });
    expect(result).toBe(env);
  });

  it("preserves explicitEnv.TMPDIR overrides", () => {
    const { hostTmp, checkout } = makePortalFixture("owned/canix");
    const env = { TMPDIR: hostTmp, PATH: "/usr/bin" };
    const result = applyProjectPortalTmpdir(env, checkout, {
      hostTmpdir: hostTmp,
      explicitEnv: { TMPDIR: hostTmp },
    });
    expect(result).toBe(env);
  });

  it("stops walking at an unprovisioned nested .git checkout instead of leaking into an enclosing repo portal", () => {
    const root = NodeFS.realpathSync(makeTempDir("t3-portal-nested-"));
    const hostTmp = NodePath.join(root, "scratch-tmp");
    const targetScratch = NodePath.join(hostTmp, "projects", "owned", "canix");
    const portal = NodePath.join(root, "ProjectState", "by-project", "owned", "canix");
    const flakeRoot = NodePath.join(root, "canix");
    const unprovisioned = NodePath.join(flakeRoot, "projects", "worktrees", "SynDB", "unlinked");

    NodeFS.mkdirSync(targetScratch, { recursive: true });
    NodeFS.mkdirSync(portal, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(flakeRoot, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(unprovisioned, "sub"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(unprovisioned, ".git"), "gitdir: /nonexistent\n");
    NodeFS.symlinkSync(targetScratch, NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(portal, NodePath.join(flakeRoot, ".work"));

    expect(
      resolveProjectPortalTmpdir(flakeRoot, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBe(targetScratch);
    expect(
      resolveProjectPortalTmpdir(
        NodePath.join(unprovisioned, "sub"),
        { TMPDIR: hostTmp },
        { hostTmpdir: hostTmp },
      ),
    ).toBeUndefined();

    // Symlinked cwd pointing into the unprovisioned nested checkout must also stop at `.git`.
    const cwdAlias = NodePath.join(flakeRoot, "alias-into-nested");
    NodeFS.symlinkSync(NodePath.join(unprovisioned, "sub"), cwdAlias);
    expect(
      resolveProjectPortalTmpdir(cwdAlias, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("matches disposable clones only to their exact base checkout class, not by basename alone", () => {
    const root = NodeFS.realpathSync(makeTempDir("t3-portal-clone-"));
    const hostTmp = NodePath.join(root, "scratch-tmp");
    const ownedScratch = NodePath.join(hostTmp, "projects", "owned", "alpha");
    const forksScratch = NodePath.join(hostTmp, "projects", "forks", "alpha");
    const ownedPortal = NodePath.join(root, "ProjectState", "by-project", "owned", "alpha");
    const forksPortal = NodePath.join(root, "ProjectState", "by-project", "forks", "alpha");
    const baseCheckout = NodePath.join(root, "projects", "owned", "alpha");
    const cloneCheckout = NodePath.join(root, "projects", "worktrees", "alpha", "exp");

    NodeFS.mkdirSync(ownedScratch, { recursive: true });
    NodeFS.mkdirSync(forksScratch, { recursive: true });
    NodeFS.mkdirSync(ownedPortal, { recursive: true });
    NodeFS.mkdirSync(forksPortal, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(cloneCheckout, ".git"), { recursive: true });
    NodeFS.symlinkSync(ownedScratch, NodePath.join(ownedPortal, "scratch"));
    NodeFS.symlinkSync(forksScratch, NodePath.join(forksPortal, "scratch"));
    NodeFS.symlinkSync(ownedPortal, NodePath.join(cloneCheckout, ".work"));

    // No materialized base checkout yet -> fails closed.
    expect(
      resolveProjectPortalTmpdir(cloneCheckout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();

    // Materialize `projects/owned/alpha/.git` -> exact key `owned/alpha` matches.
    NodeFS.mkdirSync(NodePath.join(baseCheckout, ".git"), { recursive: true });
    expect(
      resolveProjectPortalTmpdir(cloneCheckout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBe(ownedScratch);

    // Point `.work` to same-basename portal in another class (`forks/alpha`) -> rejected.
    NodeFS.unlinkSync(NodePath.join(cloneCheckout, ".work"));
    NodeFS.symlinkSync(forksPortal, NodePath.join(cloneCheckout, ".work"));
    expect(
      resolveProjectPortalTmpdir(cloneCheckout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("rejects oversized or symlinked git metadata files cleanly", () => {
    const { root, hostTmp, portal } = makePortalFixture("owned/meta");
    const wt = NodePath.join(root, "projects", "worktrees", "meta", "bad");
    NodeFS.mkdirSync(wt, { recursive: true });
    NodeFS.symlinkSync(portal, NodePath.join(wt, ".work"));
    NodeFS.writeFileSync(NodePath.join(wt, ".git"), `gitdir: ${"a".repeat(5000)}\n`);

    expect(
      resolveProjectPortalTmpdir(wt, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("rejects scratch symlinks whose lexical .. target diverges from OS realpath resolution", () => {
    const { root, hostTmp, projectsScratch, portal, checkout } =
      makePortalFixture("owned/dangling");

    // Case 1: missing intermediate component before `..`.
    const brokenTarget = `${projectsScratch}/nonexistent/../owned/dangling`;
    NodeFS.unlinkSync(NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(brokenTarget, NodePath.join(portal, "scratch"));
    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();

    // Case 2: existing symlink before `..` where BOTH lexical and kernel targets exist but differ.
    const decoyRoot = NodePath.join(root, "decoy-root");
    const decoySub = NodePath.join(decoyRoot, "sub");
    const decoyOwned = NodePath.join(decoyRoot, "owned", "dangling");
    NodeFS.mkdirSync(decoySub, { recursive: true });
    NodeFS.mkdirSync(decoyOwned, { recursive: true });
    NodeFS.symlinkSync(decoySub, NodePath.join(projectsScratch, "sym-to-decoy"));

    const divergentTarget = `${projectsScratch}/sym-to-decoy/../owned/dangling`;
    NodeFS.unlinkSync(NodePath.join(portal, "scratch"));
    NodeFS.symlinkSync(divergentTarget, NodePath.join(portal, "scratch"));
    expect(
      resolveProjectPortalTmpdir(checkout, { TMPDIR: hostTmp }, { hostTmpdir: hostTmp }),
    ).toBeUndefined();
  });

  it("resets inherited portal TMPDIR under a custom CANIX_PORTAL_SCRATCH_ROOT name instead of keeping the old project dir", () => {
    const root = NodeFS.realpathSync(makeTempDir("t3-portal-custom-root-"));
    const customVault = NodePath.join(root, "scratch-vault");
    const projectATmp = NodePath.join(customVault, "owned", "project-a");
    const plainDir = NodePath.join(root, "plain");
    const explicitHostBase = NodePath.join(root, "host-base");
    NodeFS.mkdirSync(projectATmp, { recursive: true });
    NodeFS.mkdirSync(plainDir, { recursive: true });
    NodeFS.mkdirSync(explicitHostBase, { recursive: true });

    // Without CANIX_BASE_TMPDIR, falls back to `/tmp` (never keeps `projectATmp`).
    const fallbackDefault = applyProjectPortalTmpdir(
      {
        TMPDIR: projectATmp,
        TMP: projectATmp,
        CANIX_PORTAL_SCRATCH_ROOT: customVault,
        PATH: "/usr/bin",
      },
      plainDir,
      { hostTmpdir: projectATmp },
    );
    expect(fallbackDefault.TMPDIR).toBe("/tmp");
    expect(fallbackDefault.TMP).toBe("/tmp");

    // With CANIX_BASE_TMPDIR, resets cleanly to CANIX_BASE_TMPDIR.
    const fallbackBase = applyProjectPortalTmpdir(
      {
        TMPDIR: projectATmp,
        CANIX_PORTAL_SCRATCH_ROOT: customVault,
        CANIX_BASE_TMPDIR: explicitHostBase,
        PATH: "/usr/bin",
      },
      plainDir,
      { hostTmpdir: projectATmp },
    );
    expect(fallbackBase.TMPDIR).toBe(explicitHostBase);

    // Reject a misconfigured `CANIX_PORTAL_SCRATCH_ROOT=/tmp` with no outside CANIX_BASE_TMPDIR,
    // including a sibling-prefixed `..host` path inside `/tmp`.
    const unsafeRootEnv = {
      TMPDIR: "/tmp/owned/project-a",
      CANIX_PORTAL_SCRATCH_ROOT: "/tmp",
      CANIX_BASE_TMPDIR: "/tmp/..host",
      PATH: "/usr/bin",
    };
    expect(
      applyProjectPortalTmpdir(unsafeRootEnv, plainDir, { hostTmpdir: "/tmp/owned/project-a" }),
    ).toBe(unsafeRootEnv);

    // Reset inherited portal TMPDIR even when a symlinked-ancestor scratch root has disappeared.
    const realParent = NodePath.join(root, "real-parent");
    const symParent = NodePath.join(root, "sym-parent");
    NodeFS.mkdirSync(realParent, { recursive: true });
    NodeFS.symlinkSync(realParent, symParent);
    const missingSymRoot = NodePath.join(symParent, "missing-projects");
    const staleCanonicalTmp = NodePath.join(realParent, "missing-projects", "owned", "project-a");
    const resetMissing = applyProjectPortalTmpdir(
      {
        TMPDIR: staleCanonicalTmp,
        CANIX_PORTAL_SCRATCH_ROOT: missingSymRoot,
        CANIX_BASE_TMPDIR: explicitHostBase,
        PATH: "/usr/bin",
      },
      plainDir,
      { hostTmpdir: explicitHostBase },
    );
    expect(resetMissing.TMPDIR).toBe(explicitHostBase);
  });
});
