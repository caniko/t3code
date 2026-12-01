import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG, CLOUD_LINK_REVOKED } from "../cloud/config.ts";
import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { upsertServiceEnv, writeServiceEnv } from "./service.ts";
import { connectEnabled, planRoutes, statusCommand, upCommand } from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from T3 Connect and asks",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: true, lan: false }, ask: ["connect", "lan"] },
  },
  {
    label: "a build without T3 Connect never offers it",
    setup: { installed: false, connect: null, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: false }, ask: ["lan"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, lan: true },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: true }, ask: ["connect", "lan"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: Option.some(true) },
    expected: { routes: { connect: false, lan: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, lan: true },
    flags: { connect: none, lan: Option.some(false) },
    expected: { routes: { connect: true, lan: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: false,
    revoked: false,
    on: false,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
  {
    label: "no link",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: false,
  },
] as const)("T3 Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))("t3 up", (it) => {
  afterEach(() => vi.restoreAllMocks());

  it.effect.each([
    { json: false, locked: true, ownerId: "test-owner", secrets: "absent" },
    { json: false, locked: false, ownerId: undefined, secrets: "absent" },
    { json: true, locked: true, ownerId: "test-owner", secrets: "absent" },
    { json: true, locked: false, ownerId: "test-owner", secrets: "linked" },
    { json: true, locked: false, ownerId: undefined, secrets: "revoked" },
    { json: true, locked: false, ownerId: undefined, secrets: "absent" },
  ])(
    "reads managed status without writes or service calls (json=$json, locked=$locked, owner=$ownerId, secrets=$secrets)",
    ({ json, locked, ownerId, secrets }) =>
      Effect.gen(function* () {
        const backend = vi.spyOn(BootService, "layer");
        const spawn = vi.fn(() => Effect.die("unexpected process spawn"));
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "m3-managed-status-" });
        const statePath = `${baseDir}/userdata/server-runtime.json`;
        const state = yield* makePersistedServerRuntimeState({
          config: {
            host: undefined,
            devUrl: undefined,
            mtlsEnabled: false,
            privateNetworkOnly: false,
          },
          port: 4321,
        });
        expect(state.pid).toBe(process.pid);
        yield* fs.makeDirectory(`${baseDir}/userdata`);
        yield* writeServiceEnv(baseDir, { T3CODE_LAN: "true", T3CODE_HOST: "192.0.2.1" });
        if (locked) yield* holdServerOwnershipLock(statePath);
        yield* persistServerRuntimeState({
          path: statePath,
          state: { ...state, ...(ownerId === undefined ? {} : { ownerId }) },
        });
        const secretsDir = `${baseDir}/userdata/secrets`;
        if (secrets !== "absent") {
          yield* fs.makeDirectory(secretsDir);
          yield* fs.writeFileString(`${secretsDir}/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`, "{}");
          if (secrets === "revoked") {
            yield* fs.writeFileString(`${secretsDir}/${CLOUD_LINK_REVOKED}.bin`, "1");
          }
        }
        for (const dir of [
          baseDir,
          `${baseDir}/userdata`,
          ...(secrets === "absent" ? [] : [secretsDir]),
        ]) {
          yield* Effect.acquireRelease(fs.chmod(dir, 0o555), () =>
            fs.chmod(dir, 0o700).pipe(Effect.orDie),
          );
        }

        const env = { T3CODE_DESKTOP_DISABLE_LINUX_INTEGRATION: "1" };
        const args = ["--base-dir", baseDir, ...(json ? ["--json"] : [])];
        const unexpectedWrite = () => Effect.die("status attempted a filesystem write");
        const lines = yield* Command.runWith(statusCommand, { version: packageJson.version })(
          args,
        ).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeDirectory: unexpectedWrite,
            chmod: unexpectedWrite,
            writeFile: unexpectedWrite,
            writeFileString: unexpectedWrite,
            readFile: (path) =>
              !hasCloudPublicConfig && path.startsWith(`${secretsDir}/`)
                ? Effect.die("status looked up a secret without public cloud configuration")
                : fs.readFile(path),
          }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(spawn),
          ),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(backend).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        const output = lines.join("\n");
        const command = "systemctl --user status m3code.service";
        expect(output).toContain(command);
        expect(output).not.toContain("t3code.service");
        if (json) {
          expect(JSON.parse(output)).toEqual({
            service: {
              managedExternally: true,
              statusCommand: command,
              supported: null,
              installed: null,
              installedVersion: null,
              otherBaseDir: null,
            },
            connect: hasCloudPublicConfig
              ? { enabled: secrets === "linked", revoked: secrets === "revoked" }
              : null,
            lan: { enabled: true, inheritedDefault: false, hostOverride: "192.0.2.1" },
            runningServer: locked ? { pid: state.pid, origin: state.origin } : null,
          });
        } else if (locked) {
          expect(output).toContain(state.origin);
        } else {
          expect(output).toContain("No live M3 Code server");
        }
      }),
  );

  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "the local network opens",
      prints: ["Run `t3 pair --base-dir <baseDir>`."],
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a route turns off with no service to run",
      prints: ["Run `t3 --base-dir <baseDir>` to use M3 Code here."],
      installed: false,
      env: "T3CODE_LAN=true\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a stopped newer service starts as it is",
      installed: true,
      status: { current: false, installedVersion: "999.0.0", problems: ["service-stopped"] },
      env: "T3CODE_LAN=false\n",
      args: ["--yes"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `t3 up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a service for another home is refused without a restart",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/t3 home" },
      fails: true,
      answer: "y",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "another home's service supplies no local network default",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/t3 home" },
      reportStatus: true,
      json: {
        service: { otherBaseDir: "/srv/t3 home" },
        lan: { enabled: false, inheritedDefault: false },
      },
      env: "",
      args: ["--json"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status hints keep the caller's --base-dir",
      installed: true,
      reportStatus: true,
      prints: [
        "Turn it off: `t3 up --base-dir <baseDir> --no-lan`.",
        "Change access: `t3 up --base-dir <baseDir>`.",
      ],
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a host override gets no --no-lan hint it would ignore",
      installed: true,
      reportStatus: true,
      prints: ["overridden · T3CODE_HOST=0.0.0.0"],
      omits: "--no-lan",
      env: "T3CODE_HOST=0.0.0.0\n",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_HOST=0.0.0.0\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed(status),
            withStopped: (operation) => operation,
            restart: Effect.sync(() => restarts++).pipe(
              Effect.andThen(
                input.restartFails === true
                  ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
                  : Effect.succeed("restarted" as const),
              ),
            ),
            install: () =>
              status.otherBaseDir !== undefined
                ? Effect.fail(
                    new BootService.BootServiceOtherBaseDirError({
                      installedBaseDir: status.otherBaseDir,
                      baseDir,
                    }),
                  )
                : input.installFails === true
                  ? Effect.fail(
                      new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                    )
                  : Effect.sync(() => {
                      installs++;
                      return {
                        program: ["t3"],
                        baseDir,
                        unitPath: status.unitPath,
                        logPath: status.logPath,
                      };
                    }),
            uninstall: Effect.succeed(false),
          }),
        ),
      );

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.map(TestConsole.logLines, (lines) => ({ exit, lines: lines.map(String) })),
        ),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = ["# my settings", "T3CODE_PORT=4000", "export T3CODE_LAN=0", "T3CODE_LAN=1", ""];
  expect(upsertServiceEnv(before.join("\n"), { T3CODE_LAN: "true", T3CODE_HOST: undefined })).toBe(
    ["# my settings", "T3CODE_PORT=4000", "T3CODE_LAN=true", ""].join("\n"),
  );
  expect(upsertServiceEnv("", { T3CODE_LAN: "false" })).toBe("T3CODE_LAN=false\n");
  expect(
    upsertServiceEnv('T3CODE_LAN="a\nb"\nCUSTOM="x\nT3CODE_LAN=y"\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM="x\nT3CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('T3CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}T3CODE_LAN=true\n`, { T3CODE_LAN: "false" })).toBe(
    `${long}T3CODE_LAN=false\n`,
  );
});
