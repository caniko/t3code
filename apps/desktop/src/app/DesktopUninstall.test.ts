import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import {
  collectDesktopUninstallCandidates,
  isSafeRemovalPath,
  make,
  resolveMacAppBundlePath,
} from "./DesktopUninstall.ts";

it.effect.each(["getPlan", "run"] as const)(
  "%s refuses a managed installation before inspecting or mutating it",
  (operation) =>
    Effect.gen(function* () {
      const pathAccess = vi.fn(() => Effect.die("unexpected filesystem access"));
      const spawn = vi.fn(() => Effect.die("unexpected process spawn"));
      const uninstall = yield* make.pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/m3code"),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: pathAccess,
            makeDirectory: pathAccess,
            writeFileString: pathAccess,
            remove: pathAccess,
          }),
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(spawn),
        ),
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(DesktopAppIdentity.DesktopAppIdentity, {
          resolveUserDataPath: Effect.die("unexpected app data inspection"),
        } as unknown as DesktopAppIdentity.DesktopAppIdentity["Service"]),
        Effect.provideService(DesktopCliCommand.DesktopCliCommand, {
          state: Effect.die("unexpected CLI inspection"),
          uninstall: Effect.die("unexpected CLI uninstall"),
        } as unknown as DesktopCliCommand.DesktopCliCommand["Service"]),
        Effect.provideService(DesktopBackendPool.DesktopBackendPool, {
          list: Effect.die("unexpected backend inspection"),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Effect.provideService(DesktopShutdown.DesktopShutdown, {
          request: Effect.die("unexpected shutdown"),
        } as unknown as DesktopShutdown.DesktopShutdown["Service"]),
        Effect.provideService(ElectronApp.ElectronApp, {
          quit: Effect.die("unexpected quit"),
        } as unknown as ElectronApp.ElectronApp["Service"]),
      );

      const error = yield* uninstall[operation].pipe(
        Effect.provide(DesktopConfig.layerTest({ T3CODE_DESKTOP_DISABLE_LINUX_INTEGRATION: "1" })),
        Effect.flip,
      );
      assert.equal(error._tag, "DesktopUninstallError");
      assert.include(error.message, "managed externally");
      assert.include(error.message, "T3CODE_DESKTOP_DISABLE_LINUX_INTEGRATION");
      assert.equal(pathAccess.mock.calls.length, 0);
      assert.equal(spawn.mock.calls.length, 0);
    }),
);

it.layer(NodeServices.layer)("DesktopUninstall path resolution", (it) => {
  it.effect("resolves the enclosing macOS .app bundle from an executable path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolveMacAppBundlePath(path, "/Applications/M3 Code (Beta).app/Contents/MacOS/M3 Code"),
        "/Applications/M3 Code (Beta).app",
      );
      assert.isNull(resolveMacAppBundlePath(path, "/usr/local/bin/node"));
    }),
  );

  it.effect(
    "refuses to mark root, home, or shared OS container directories as safe to remove",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/Users/alice";
        const appData = "/Users/alice/Library/Application Support";
        for (const unsafe of [
          "/",
          home,
          "/Applications",
          `${home}/Applications`,
          `${home}/Library`,
          appData,
          `${home}/Library/Caches`,
          `${home}/Library/Preferences`,
          `${home}/Library/LaunchAgents`,
          `${home}/.config`,
          `${home}/.cache`,
        ]) {
          assert.isFalse(
            isSafeRemovalPath({
              path,
              candidate: unsafe,
              homeDirectory: home,
              appDataDirectory: appData,
            }),
            `expected ${unsafe} to be rejected`,
          );
        }
        assert.isTrue(
          isSafeRemovalPath({
            path,
            candidate: `${home}/.m3`,
            homeDirectory: home,
            appDataDirectory: appData,
          }),
        );
        assert.isTrue(
          isSafeRemovalPath({
            path,
            candidate: "/Applications/M3 Code (Beta).app",
            homeDirectory: home,
            appDataDirectory: appData,
          }),
        );
      }),
  );

  it.effect(
    "collects macOS packaged bundle, baseDir, userData, caches, preferences, and launch agent",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/Users/alice";
        const appData = `${home}/Library/Application Support`;
        const result = collectDesktopUninstallCandidates({
          path,
          platform: "darwin",
          isPackaged: true,
          executablePath: "/Applications/M3 Code (Beta).app/Contents/MacOS/M3 Code",
          homeDirectory: home,
          appDataDirectory: appData,
          baseDir: `${home}/.m3`,
          userDataPath: `${appData}/t3code-v2`,
          linuxApplicationsDir: `${home}/.local/share/applications`,
          linuxDesktopEntryName: "com.m3code.m3code.desktop",
          appImagePath: Option.none(),
          env: {},
        });

        assert.equal(result.appBundlePath, "/Applications/M3 Code (Beta).app");
        assert.include(result.paths, "/Applications/M3 Code (Beta).app");
        assert.include(result.paths, `${home}/.m3`);
        assert.include(result.paths, `${appData}/t3code-v2`);
        assert.include(result.paths, `${home}/Library/Caches/com.m3code.m3code`);
        assert.include(result.paths, `${home}/Library/Preferences/com.m3code.m3code.plist`);
        assert.include(
          result.paths,
          `${home}/Library/Saved Application State/com.m3code.m3code.savedState`,
        );
        assert.include(
          result.paths,
          `${home}/Library/LaunchAgents/com.m3code.m3code.service.plist`,
        );
      }),
  );

  it.effect("never includes an app bundle in development mode", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = "/Users/alice";
      const appData = `${home}/Library/Application Support`;
      const result = collectDesktopUninstallCandidates({
        path,
        platform: "darwin",
        isPackaged: false,
        executablePath:
          "/repo/apps/desktop/.electron-runtime/M3 Code (Dev).app/Contents/MacOS/Electron",
        homeDirectory: home,
        appDataDirectory: appData,
        baseDir: `${home}/.m3`,
        userDataPath: `${appData}/t3code-dev`,
        linuxApplicationsDir: `${home}/.local/share/applications`,
        linuxDesktopEntryName: "com.m3code.m3code.desktop",
        appImagePath: Option.none(),
        env: {},
      });

      assert.isNull(result.appBundlePath);
      assert.notInclude(result.paths, "/repo/apps/desktop/.electron-runtime/M3 Code (Dev).app");
    }),
  );

  it.effect(
    "collects Linux AppImage, caches, desktop entries, GNOME extension, and systemd unit",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = "/home/alice";
        const appData = `${home}/.config`;
        const result = collectDesktopUninstallCandidates({
          path,
          platform: "linux",
          isPackaged: true,
          executablePath: "/tmp/.mount_m3code/m3code",
          homeDirectory: home,
          appDataDirectory: appData,
          baseDir: `${home}/.m3`,
          userDataPath: `${appData}/t3code-v2`,
          linuxApplicationsDir: `${home}/.local/share/applications`,
          linuxDesktopEntryName: "com.m3code.m3code.desktop",
          appImagePath: Option.some(`${home}/Applications/M3Code.AppImage`),
          env: {},
        });

        assert.equal(result.appBundlePath, `${home}/Applications/M3Code.AppImage`);
        assert.include(result.paths, `${home}/Applications/M3Code.AppImage`);
        assert.include(result.paths, `${home}/.m3`);
        assert.include(result.paths, `${home}/.cache/m3code`);
        assert.include(result.paths, `${home}/.config/systemd/user/m3code.service`);
        assert.include(result.paths, `${home}/.local/share/applications/com.m3code.m3code.desktop`);
        assert.include(
          result.paths,
          `${home}/.local/share/gnome-shell/extensions/snap-shot@t3.codes`,
        );
      }),
  );

  it.effect("silently filters out unsafe baseDir equal to homeDirectory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "m3-uninstall-safe-" });
      const result = collectDesktopUninstallCandidates({
        path,
        platform: "linux",
        isPackaged: false,
        executablePath: "/usr/bin/node",
        homeDirectory: home,
        appDataDirectory: path.join(home, ".config"),
        baseDir: home,
        userDataPath: path.join(home, ".config", "t3code-v2"),
        linuxApplicationsDir: path.join(home, ".local", "share", "applications"),
        linuxDesktopEntryName: "com.m3code.m3code.desktop",
        appImagePath: Option.none(),
        env: {},
      });
      assert.notInclude(result.paths, path.resolve(home));
    }),
  );
});
