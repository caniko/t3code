// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

const MAX_ANCESTOR_DEPTH = 64;
const MAX_GIT_META_BYTES = 4096;
const PORTAL_LINK_NAME = ".work";
const SCRATCH_LINK_NAME = "scratch";
const PROJECTS_SEGMENT = "projects";
const BY_PROJECT_SEGMENT = "by-project";
const WORKTREES_SEGMENT = "worktrees";
const BASE_CHECKOUT_CLASSES = [
  "owned",
  "forks",
  "upstream",
  "personal",
  "local",
  "incubator",
] as const;

export interface ResolveProjectPortalTmpdirOptions {
  readonly platform?: NodeJS.Platform;
  readonly hostTmpdir?: string | undefined;
}

function isParentTraversal(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${NodePath.sep}`);
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = NodePath.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== "." &&
    !isParentTraversal(relative) &&
    !NodePath.isAbsolute(relative)
  );
}

function isSameOrInside(root: string, candidate: string): boolean {
  return candidate === root || isStrictlyInside(root, candidate);
}

function normalizePosixKey(relativePath: string): string {
  return relativePath.split(NodePath.sep).join("/");
}

/**
 * Strip a per-project `/projects/...` suffix from a TMPDIR value back to the
 * host base temp root (e.g. `/data/scratch/tmp/projects/owned/canix` ->
 * `/data/scratch/tmp`).
 */
function stripPortalSuffix(resolvedTmp: string): string {
  const marker = `${NodePath.sep}${PROJECTS_SEGMENT}${NodePath.sep}`;
  const markerIndex = resolvedTmp.indexOf(marker);
  if (markerIndex !== -1) {
    return resolvedTmp.slice(0, markerIndex) || NodePath.sep;
  }
  if (NodePath.basename(resolvedTmp) === PROJECTS_SEGMENT) {
    return NodePath.dirname(resolvedTmp);
  }
  return resolvedTmp;
}

function resolveBaseHostTmpdir(
  baseEnv: Readonly<Record<string, string | undefined>>,
  hostTmpdir: string | undefined,
  allowedRoot?: string,
): string | undefined {
  const explicitBase = baseEnv.CANIX_BASE_TMPDIR?.trim();
  if (explicitBase && NodePath.isAbsolute(explicitBase)) {
    const resolvedExplicit = NodePath.resolve(explicitBase);
    if (allowedRoot === undefined || !isInsideScratchRoot(allowedRoot, resolvedExplicit)) {
      return resolvedExplicit;
    }
  }
  const rawTmp = hostTmpdir?.trim() || baseEnv.TMPDIR?.trim() || "/tmp";
  if (!NodePath.isAbsolute(rawTmp)) {
    return undefined;
  }
  const stripped = stripPortalSuffix(NodePath.resolve(rawTmp));
  let fallback: string;
  if (allowedRoot !== undefined && isInsideScratchRoot(allowedRoot, stripped)) {
    if (NodePath.basename(allowedRoot) === PROJECTS_SEGMENT) {
      fallback = NodePath.dirname(allowedRoot);
    } else {
      fallback = "/tmp";
    }
  } else {
    fallback = stripped;
  }
  if (allowedRoot !== undefined && isInsideScratchRoot(allowedRoot, fallback)) {
    return undefined;
  }
  return fallback;
}

function resolveAllowedScratchRoot(
  baseEnv: Readonly<Record<string, string | undefined>>,
  hostTmpdir: string | undefined,
): string | undefined {
  const override = baseEnv.CANIX_PORTAL_SCRATCH_ROOT?.trim();
  if (override && NodePath.isAbsolute(override)) {
    return NodePath.resolve(override);
  }
  const baseHostTmp = resolveBaseHostTmpdir(baseEnv, hostTmpdir);
  if (baseHostTmp === undefined) {
    return undefined;
  }
  return NodePath.join(baseHostTmp, PROJECTS_SEGMENT);
}

function readSmallRegularFile(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const flags =
      NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0);
    fd = NodeFS.openSync(filePath, flags);
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GIT_META_BYTES) {
      return undefined;
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = NodeFS.readSync(fd, buf, offset, stat.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function findCheckoutWorkLink(startDir: string):
  | {
      readonly checkoutRoot: string;
      readonly workLink: string;
    }
  | undefined {
  let current: string;
  try {
    current = NodeFS.realpathSync(NodePath.resolve(startDir));
  } catch {
    return undefined;
  }
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const candidate = NodePath.join(current, PORTAL_LINK_NAME);
    try {
      if (NodeFS.lstatSync(candidate).isSymbolicLink()) {
        return { checkoutRoot: current, workLink: candidate };
      }
    } catch {
      // Missing or inaccessible `.work` at this level.
    }
    // Never walk past a Git checkout root into an enclosing repository (e.g.
    // an unprovisioned checkout or worktree under `<flake>/projects/`).
    try {
      NodeFS.lstatSync(NodePath.join(current, ".git"));
      return undefined;
    } catch {
      // Not a Git checkout root yet; keep walking up.
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

/**
 * Resolve the primary checkout directory for a Git checkout or linked worktree.
 * Returns `undefined` when `checkoutRoot` is not a valid Git checkout.
 */
function resolveGitPrimaryCheckout(checkoutRoot: string): string | undefined {
  const gitEntry = NodePath.join(checkoutRoot, ".git");
  try {
    const canonicalCheckout = NodeFS.realpathSync(checkoutRoot);
    const stat = NodeFS.lstatSync(gitEntry);
    if (stat.isDirectory()) {
      return canonicalCheckout;
    }
    if (!stat.isFile()) {
      return undefined;
    }
    const content = readSmallRegularFile(gitEntry);
    if (content === undefined) {
      return undefined;
    }
    const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!firstLine.startsWith("gitdir:")) {
      return undefined;
    }
    const rawGitDir = firstLine.slice("gitdir:".length).trim();
    if (!rawGitDir) {
      return undefined;
    }
    const gitDir = NodeFS.realpathSync(NodePath.resolve(canonicalCheckout, rawGitDir));
    if (!NodeFS.statSync(gitDir).isDirectory()) {
      return undefined;
    }
    // Verify the linked worktree registration points back to this checkout so a
    // stale or forged `.git` pointer cannot claim another project's identity.
    const backPointer = readSmallRegularFile(NodePath.join(gitDir, "gitdir"))?.trim();
    if (!backPointer) {
      return undefined;
    }
    const resolvedBackPointer = NodePath.resolve(gitDir, backPointer);
    if (
      NodePath.basename(resolvedBackPointer) !== ".git" ||
      NodeFS.realpathSync(NodePath.dirname(resolvedBackPointer)) !== canonicalCheckout
    ) {
      return undefined;
    }
    // Linked worktree gitdir must be registered directly under `<primary>/.git/worktrees/<name>`
    // with a matching `commondir` and a `gitdir` back-pointer to this checkout.
    const commondirFile = NodePath.join(gitDir, "commondir");
    const commonRel = readSmallRegularFile(commondirFile)?.trim();
    if (!commonRel) {
      return undefined;
    }
    const commonGitDir = NodeFS.realpathSync(NodePath.resolve(gitDir, commonRel));
    if (
      !NodeFS.statSync(commonGitDir).isDirectory() ||
      NodePath.basename(commonGitDir) !== ".git" ||
      NodePath.dirname(gitDir) !== NodePath.join(commonGitDir, WORKTREES_SEGMENT)
    ) {
      return undefined;
    }
    return NodeFS.realpathSync(NodePath.dirname(commonGitDir));
  } catch {
    return undefined;
  }
}

/**
 * Mirror `canix workspace portal`'s `base_checkout` flat class lookup for
 * disposable clones under `projects/worktrees/<base>/<purpose>`.
 */
function resolveDisposableCloneBaseKey(projectsRoot: string, baseName: string): string | undefined {
  for (const cls of BASE_CHECKOUT_CLASSES) {
    const candidate = NodePath.join(projectsRoot, cls, baseName);
    try {
      if (!NodeFS.lstatSync(candidate).isDirectory()) {
        continue;
      }
      if (NodeFS.lstatSync(NodePath.join(candidate, ".git")).isDirectory()) {
        return `${cls}/${baseName}`;
      }
    } catch {
      // Missing or inaccessible candidate class; keep probing in priority order.
    }
  }
  return undefined;
}

/**
 * Derive the expected project portal key for `primaryDir` (mirroring
 * `canix workspace portal`'s ProjectTree coordinate mapping).
 */
function matchesCheckoutPortalKey(
  primaryDir: string,
  portalKey: string,
  workspaceRootEnv: string | undefined,
): boolean {
  const segments = portalKey.split("/").filter(Boolean);
  if (segments.length < 2) {
    return false;
  }

  let projectsRoot: string | undefined;
  if (workspaceRootEnv?.trim() && NodePath.isAbsolute(workspaceRootEnv.trim())) {
    try {
      projectsRoot = NodeFS.realpathSync(workspaceRootEnv.trim());
    } catch {
      projectsRoot = NodePath.resolve(workspaceRootEnv.trim());
    }
  } else {
    // Prefer an ancestor `projects/` container so nested repos that contain
    // their own `projects/` directory still match their ProjectTree key.
    const marker = `${NodePath.sep}${PROJECTS_SEGMENT}${NodePath.sep}`;
    const idx = primaryDir.lastIndexOf(marker);
    if (idx !== -1) {
      projectsRoot = NodePath.join(primaryDir.slice(0, idx) || NodePath.sep, PROJECTS_SEGMENT);
    } else {
      // Otherwise check if `primaryDir` is itself the flake checkout holding `projects/`.
      const childProjects = NodePath.join(primaryDir, PROJECTS_SEGMENT);
      try {
        if (NodeFS.statSync(childProjects).isDirectory()) {
          projectsRoot = NodeFS.realpathSync(childProjects);
        }
      } catch {
        // Not a ProjectTree checkout root.
      }
    }
  }

  if (projectsRoot === undefined) {
    return false;
  }

  // Case 1: flake checkout holding `projects/` -> `owned/<flake-name>`.
  if (NodePath.dirname(projectsRoot) === primaryDir) {
    return portalKey === `owned/${NodePath.basename(primaryDir)}`;
  }

  if (!isStrictlyInside(projectsRoot, primaryDir)) {
    return false;
  }
  const relKey = normalizePosixKey(NodePath.relative(projectsRoot, primaryDir));

  // Case 2: disposable clone under `projects/worktrees/<base>/<purpose>` ->
  // resolve the materialized primary checkout key in priority order, or fail
  // closed to host TMPDIR when no base checkout establishes the exact key.
  if (relKey.startsWith(`${WORKTREES_SEGMENT}/`)) {
    const parts = relKey.split("/");
    const baseName = parts[1];
    if (parts.length < 3 || !baseName) {
      return false;
    }
    const baseKey = resolveDisposableCloneBaseKey(projectsRoot, baseName);
    return baseKey !== undefined && portalKey === baseKey;
  }

  // Case 3: primary checkout under `projects/<class>/<repo>` -> exact key match.
  return relKey === portalKey;
}

/**
 * Extract the project portal key (`<class>/<repo>`) from a resolved portal
 * directory under `<ProjectState>/by-project/<key>`.
 */
function extractPortalKey(
  portalDir: string,
  workspaceStateEnv: string | undefined,
): string | undefined {
  if (workspaceStateEnv?.trim() && NodePath.isAbsolute(workspaceStateEnv.trim())) {
    let byProjectRoot: string;
    try {
      byProjectRoot = NodeFS.realpathSync(
        NodePath.join(workspaceStateEnv.trim(), BY_PROJECT_SEGMENT),
      );
    } catch {
      return undefined;
    }
    if (!isStrictlyInside(byProjectRoot, portalDir)) {
      return undefined;
    }
    return normalizePosixKey(NodePath.relative(byProjectRoot, portalDir));
  }

  const marker = `${NodePath.sep}${BY_PROJECT_SEGMENT}${NodePath.sep}`;
  const idx = portalDir.lastIndexOf(marker);
  if (idx === -1) {
    return undefined;
  }
  const key = normalizePosixKey(portalDir.slice(idx + marker.length));
  return key.split("/").filter(Boolean).length >= 2 ? key : undefined;
}

/**
 * Verify `canonicalRoot` and every component down to `target` already exist as
 * real user-owned directories (read-only; never creates directories at spawn).
 */
function verifyExistingProvisionedDir(canonicalRoot: string, target: string): boolean {
  const relative = NodePath.relative(canonicalRoot, target);
  if (!relative || isParentTraversal(relative) || NodePath.isAbsolute(relative)) {
    return false;
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    const rootStat = NodeFS.lstatSync(canonicalRoot);
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      (currentUid !== undefined && rootStat.uid !== currentUid)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  let current = canonicalRoot;
  let sawSegment = false;
  for (const segment of relative.split(NodePath.sep)) {
    if (!segment || segment === ".") continue;
    sawSegment = true;
    current = NodePath.join(current, segment);
    try {
      const stat = NodeFS.lstatSync(current);
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        (currentUid !== undefined && stat.uid !== currentUid)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return sawSegment;
}

/**
 * Read-only lookup of `cwd`'s provisioned `.work/scratch` portal directory.
 * Validates `.git` identity, portal/scratch key binding, and user-owned dirs.
 */
export function resolveProjectPortalTmpdir(
  cwd: string | null | undefined,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options?: ResolveProjectPortalTmpdirOptions,
): string | undefined {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  if (platform === "win32") {
    return undefined;
  }
  if (baseEnv.T3_DISABLE_PORTAL_TMPDIR === "1") {
    return undefined;
  }
  const trimmedCwd = cwd?.trim();
  if (!trimmedCwd || !NodePath.isAbsolute(trimmedCwd)) {
    return undefined;
  }

  const allowedRoot = resolveAllowedScratchRoot(baseEnv, options?.hostTmpdir);
  if (allowedRoot === undefined) {
    return undefined;
  }
  // Reject scratch root configurations with no safe host fallback outside the root
  // (e.g. `CANIX_PORTAL_SCRATCH_ROOT=/tmp` without an outside `CANIX_BASE_TMPDIR`).
  if (resolveBaseHostTmpdir(baseEnv, options?.hostTmpdir, allowedRoot) === undefined) {
    return undefined;
  }

  try {
    if (!NodeFS.statSync(trimmedCwd).isDirectory()) {
      return undefined;
    }

    const rootStat = NodeFS.lstatSync(allowedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return undefined;
    }
    const canonicalRoot = NodeFS.realpathSync(allowedRoot);

    const found = findCheckoutWorkLink(trimmedCwd);
    if (found === undefined) {
      return undefined;
    }

    const primaryCheckout = resolveGitPrimaryCheckout(found.checkoutRoot);
    if (primaryCheckout === undefined) {
      return undefined;
    }

    const portalDir = NodeFS.realpathSync(found.workLink);
    if (!NodeFS.statSync(portalDir).isDirectory()) {
      return undefined;
    }

    const portalKey = extractPortalKey(portalDir, baseEnv.WORKSPACE_STATE);
    if (portalKey === undefined) {
      return undefined;
    }

    if (!matchesCheckoutPortalKey(primaryCheckout, portalKey, baseEnv.WORKSPACE_ROOT)) {
      return undefined;
    }

    const scratchLink = NodePath.join(portalDir, SCRATCH_LINK_NAME);
    if (!NodeFS.lstatSync(scratchLink).isSymbolicLink()) {
      return undefined;
    }

    const rawScratchTarget = NodeFS.readlinkSync(scratchLink);
    const candidateTarget = NodePath.resolve(portalDir, rawScratchTarget);

    let expectedTarget: string;
    if (isStrictlyInside(canonicalRoot, candidateTarget)) {
      expectedTarget = candidateTarget;
    } else if (isStrictlyInside(allowedRoot, candidateTarget)) {
      expectedTarget = NodePath.join(
        canonicalRoot,
        NodePath.relative(allowedRoot, candidateTarget),
      );
    } else {
      return undefined;
    }

    // Bind scratch path key to the exact portal key so one checkout cannot point
    // at another project's scratch directory.
    const scratchKey = normalizePosixKey(NodePath.relative(canonicalRoot, expectedTarget));
    if (scratchKey !== portalKey) {
      return undefined;
    }

    if (!verifyExistingProvisionedDir(canonicalRoot, expectedTarget)) {
      return undefined;
    }

    // Verify the actual `scratch` symlink resolves cleanly via OS realpath(3)
    // (rejecting both missing components and existing symlinks before `..`
    // where lexical normalization diverges from kernel resolution).
    if (NodeFS.realpathSync.native(scratchLink) !== expectedTarget) {
      return undefined;
    }

    return expectedTarget;
  } catch {
    return undefined;
  }
}

export interface ApplyProjectPortalTmpdirOptions extends ResolveProjectPortalTmpdirOptions {
  /**
   * Optional explicit environment map (e.g. caller-supplied terminal or PTY
   * overrides). When it sets `TMPDIR`, the explicit override wins over portal
   * resolution. Do not pass a pre-merged `{ ...process.env, ... }` map here.
   */
  readonly explicitEnv?: Readonly<Record<string, string | undefined>> | undefined;
}

function canonicalizePathBestEffort(targetPath: string): string {
  const resolved = NodePath.resolve(targetPath);
  const missingSegments: Array<string> = [];
  let current = resolved;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    try {
      const real = NodeFS.realpathSync(current);
      return missingSegments.length === 0
        ? real
        : NodePath.join(real, ...missingSegments.reverse());
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingSegments.push(NodePath.basename(current));
      current = parent;
    }
  }
  return resolved;
}

function isInsideScratchRoot(allowedRoot: string, candidatePath: string): boolean {
  if (isSameOrInside(allowedRoot, candidatePath)) {
    return true;
  }
  return isSameOrInside(
    canonicalizePathBestEffort(allowedRoot),
    canonicalizePathBestEffort(candidatePath),
  );
}

/**
 * Scope `TMPDIR` to `cwd`'s provisioned portal scratch directory, preserving
 * explicit non-host overrides and resetting stale portal `TMPDIR` on exit.
 */
export function applyProjectPortalTmpdir<T extends Readonly<Record<string, string | undefined>>>(
  env: T,
  cwd: string | null | undefined,
  options?: ApplyProjectPortalTmpdirOptions,
): T {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  if (platform === "win32" || env.T3_DISABLE_PORTAL_TMPDIR === "1") {
    return env;
  }
  if (options?.explicitEnv?.TMPDIR?.trim()) {
    return env;
  }

  const hostTmpdir = options?.hostTmpdir ?? process.env.TMPDIR;
  const currentTmpdir = env.TMPDIR?.trim();
  const allowedRoot = resolveAllowedScratchRoot(env, hostTmpdir);
  const baseHostTmpdir = resolveBaseHostTmpdir(env, hostTmpdir, allowedRoot);
  if (allowedRoot === undefined || baseHostTmpdir === undefined) {
    return env;
  }

  let currentIsPortal = false;
  if (currentTmpdir && allowedRoot !== undefined) {
    const resolvedCurrent = NodePath.resolve(currentTmpdir);
    const resolvedHost = hostTmpdir?.trim() ? NodePath.resolve(hostTmpdir.trim()) : undefined;
    const isInheritedHostTmpdir =
      resolvedHost !== undefined &&
      (resolvedCurrent === resolvedHost ||
        (baseHostTmpdir !== undefined && resolvedCurrent === baseHostTmpdir));
    const isPortalParentTmpdir =
      NodePath.basename(allowedRoot) === PROJECTS_SEGMENT &&
      resolvedCurrent === NodePath.dirname(allowedRoot);
    currentIsPortal = isInsideScratchRoot(allowedRoot, resolvedCurrent);
    if (!isInheritedHostTmpdir && !isPortalParentTmpdir && !currentIsPortal) {
      return env;
    }
  }

  const portalTmpdir = resolveProjectPortalTmpdir(cwd, env, {
    platform,
    hostTmpdir,
  });

  let nextTmpdir: string | undefined = portalTmpdir;
  if (nextTmpdir === undefined && currentIsPortal && baseHostTmpdir !== undefined) {
    nextTmpdir = baseHostTmpdir;
  }

  if (nextTmpdir === undefined || env.TMPDIR === nextTmpdir) {
    return env;
  }

  const previousTmpdir = env.TMPDIR;
  return {
    ...env,
    TMPDIR: nextTmpdir,
    ...(previousTmpdir !== undefined && env.TMP === previousTmpdir ? { TMP: nextTmpdir } : {}),
    ...(previousTmpdir !== undefined && env.TEMP === previousTmpdir ? { TEMP: nextTmpdir } : {}),
  };
}
