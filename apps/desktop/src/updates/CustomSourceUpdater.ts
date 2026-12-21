// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/effect-fn-opportunity -- The source updater inherently drives local process state, git, Vite+, and installer shells.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";
import { autoUpdater } from "electron-updater";
import {
  DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL,
  type DesktopCustomSourceUpdateConfig,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";

import {
  ElectronUpdater,
  make as electronUpdaterMake,
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
} from "../electron/ElectronUpdater.ts";

const CUSTOM_TAG_PATTERN = /^v\d+\.\d+\.\d+-custom\.\d+$/;
const INSTALLER_SCRIPT = `#!/bin/bash
set -euo pipefail
pid="$1"
current_app="$2"
source_app="$3"
log_file="$4"
signing_identity="\${5:-}"
exec >>"$log_file" 2>&1

for _ in $(seq 1 150); do
  if ! kill -0 "$pid" 2>/dev/null; then
    break
  fi
  sleep 0.2
done
if kill -0 "$pid" 2>/dev/null; then
  echo "Timed out waiting for the old app to exit."
  exit 1
fi

parent_dir="$(dirname "$current_app")"
app_name="$(basename "$current_app")"
next_app="$parent_dir/.$app_name.t3-new"
backup_app="$parent_dir/.$app_name.t3-old"
rm -rf "$next_app" "$backup_app"

/usr/bin/ditto "$source_app" "$next_app"
/usr/bin/xattr -dr com.apple.quarantine "$next_app" 2>/dev/null || true

if [ -n "$signing_identity" ]; then
  if ! /usr/bin/codesign --force --deep --sign "$signing_identity" --timestamp=none "$next_app"; then
    echo "codesign failed for $next_app; keeping the previous app."
    rm -rf "$next_app"
    exit 1
  fi
fi

mv "$current_app" "$backup_app"
if ! mv "$next_app" "$current_app"; then
  mv "$backup_app" "$current_app"
  echo "Could not move the new app into place; restored the previous app."
  exit 1
fi
rm -rf "$backup_app"
/usr/bin/open "$current_app"
`;

export interface CustomSourceUpdatePaths {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly buildsDir: string;
  readonly logsDir: string;
}

export function resolveCustomSourceUpdatePaths(
  homeDirectory: string,
  configuredRoot?: string | undefined,
): CustomSourceUpdatePaths {
  const trimmedRoot = configuredRoot?.trim();
  const rootInput = trimmedRoot || NodePath.join(homeDirectory, "t3code-custom-source");
  const expandedRoot =
    rootInput === "~"
      ? homeDirectory
      : rootInput.startsWith("~/")
        ? NodePath.join(homeDirectory, rootInput.slice(2))
        : rootInput;
  const rootDir = NodePath.resolve(expandedRoot);
  return {
    rootDir,
    repoDir: NodePath.join(rootDir, "repo"),
    buildsDir: NodePath.join(rootDir, "builds"),
    logsDir: NodePath.join(rootDir, "logs"),
  };
}

export function parseCustomTagsFromLsRemote(output: string): ReadonlyArray<string> {
  return [
    ...new Set(
      output
        .split(/\r?\n/u)
        .map((line) => line.trim().split(/\s+/u)[1] ?? "")
        .filter((ref) => ref.startsWith("refs/tags/"))
        .map((ref) => ref.slice("refs/tags/".length).replace(/\^\{\}$/u, ""))
        .filter((tag) => CUSTOM_TAG_PATTERN.test(tag)),
    ),
  ];
}

export function newestCustomTag(tags: ReadonlyArray<string>): string | null {
  let newest: string | null = null;
  for (const tag of tags) {
    if (newest === null || compareSemverVersions(tag.slice(1), newest.slice(1)) > 0) {
      newest = tag;
    }
  }
  return newest;
}

export function parseDotEnvExample(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/u)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/u);
    if (!match?.[1]) continue;
    values[match[1]] = (match[2] ?? "").trim();
  }
  return values;
}

export function renderCustomSourceInstallerScript(): string {
  return INSTALLER_SCRIPT;
}

function executableExists(directory: string, name: string): boolean {
  try {
    NodeFS.accessSync(NodePath.join(directory, name), NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name: string, pathValue: string | undefined): string | null {
  for (const directory of (pathValue ?? "").split(NodePath.delimiter)) {
    if (directory && executableExists(directory, name)) return NodePath.join(directory, name);
  }
  return null;
}

function latestNvmNodeBin(homeDirectory: string): string | null {
  const versionsDir = NodePath.join(homeDirectory, ".nvm", "versions", "node");
  try {
    const versions = NodeFS.readdirSync(versionsDir)
      .filter((entry) => /^v\d+\.\d+\.\d+$/u.test(entry))
      .sort((left, right) => compareSemverVersions(left.slice(1), right.slice(1)));
    const latest = versions.at(-1);
    return latest ? NodePath.join(versionsDir, latest, "bin") : null;
  } catch {
    return null;
  }
}

function buildProcessEnv(homeDirectory: string): NodeJS.ProcessEnv {
  const nvmBin = latestNvmNodeBin(homeDirectory);
  const pathParts = [
    NodePath.join(homeDirectory, ".local", "share", "vite-plus", "bin"),
    NodePath.join(homeDirectory, ".vite-plus", "bin"),
    NodePath.join(homeDirectory, ".cargo", "bin"),
    ...(nvmBin ? [nvmBin] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    process.env.PATH ?? "",
  ];
  return {
    ...process.env,
    PATH: pathParts.filter(Boolean).join(NodePath.delimiter),
  };
}

function ensureCommand(command: string, env: NodeJS.ProcessEnv, installHint: string): void {
  if (findExecutable(command, env.PATH) !== null) return;
  throw new Error(`Missing ${command}. ${installHint}`);
}

function runProcess(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly logPath: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const log = NodeFS.createWriteStream(input.logPath, { flags: "a" });
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let outputTail = "";
    const append = (chunk: Buffer) => {
      log.write(chunk);
      outputTail = `${outputTail}${chunk.toString("utf8")}`.slice(-12_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => {
      log.end();
      reject(error);
    });
    child.once("close", (status, signal) => {
      log.end();
      if (status === 0) {
        resolve(outputTail);
        return;
      }
      const detail = outputTail.trim().slice(-2_000);
      reject(
        new Error(
          `${input.command} ${input.args.join(" ")} exited with ${status === null ? `signal ${signal}` : `code ${status}`}.${detail ? `\n${detail}` : ""}`,
        ),
      );
    });
  });
}

function ensureDirectory(path: string): void {
  NodeFS.mkdirSync(path, { recursive: true });
}

function findMacAppBundle(directory: string, depth = 0): string | null {
  if (depth > 4) return null;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith(".app")) {
      return NodePath.join(directory, entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.endsWith(".app")) continue;
    const found = findMacAppBundle(NodePath.join(directory, entry.name), depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function currentAppBundlePath(): string | null {
  const match = process.execPath.match(/^(.+?\.app)\/Contents\//u);
  return match?.[1] ?? null;
}

type LinuxPackageKind = "appimage" | "deb";

type BuiltUpdateArtifact =
  | { readonly kind: "mac-app"; readonly path: string }
  | { readonly kind: LinuxPackageKind; readonly path: string };

export function customSourceBuildPlatform(platform: NodeJS.Platform): "mac" | "linux" | null {
  if (platform === "darwin") return "mac";
  if (platform === "linux") return "linux";
  return null;
}

export function customSourceBuildArch(architecture: string): "x64" | "arm64" | null {
  return architecture === "x64" || architecture === "arm64" ? architecture : null;
}

function findFileWithExtension(directory: string, extension: string, depth = 0): string | null {
  if (depth > 3) return null;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  } catch {
    return null;
  }
  const lowerExtension = extension.toLowerCase();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(lowerExtension)) {
      return NodePath.join(directory, entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findFileWithExtension(NodePath.join(directory, entry.name), extension, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function currentLinuxPackageKind(): LinuxPackageKind | null {
  if (process.env.APPIMAGE) return "appimage";
  const resourcesPath = (process as NodeJS.Process & { readonly resourcesPath?: string })
    .resourcesPath;
  if (!resourcesPath) return null;
  try {
    return NodeFS.readFileSync(NodePath.join(resourcesPath, "package-type"), "utf8").trim() ===
      "deb"
      ? "deb"
      : null;
  } catch {
    return null;
  }
}

function customSourceCodesignIdentity(paths: CustomSourceUpdatePaths): string | null {
  const fromEnv = process.env.T3CODE_LOCAL_CODESIGN_IDENTITY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = NodeFS.readFileSync(
      NodePath.join(paths.rootDir, "codesign-identity"),
      "utf8",
    ).trim();
    return fromFile || null;
  } catch {
    return null;
  }
}

/** A private source-build updater for the custom fork. It intentionally speaks the electron-updater event protocol so the existing update UI and state machine stay unchanged. */
const make = Effect.gen(function* () {
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const events = new NodeEvents.EventEmitter();
  const homeDirectory = NodeOS.homedir();
  const env = buildProcessEnv(homeDirectory);
  const currentVersion = Electron.app.getVersion();
  const gitInstallHint =
    hostPlatform === "darwin"
      ? "Install Xcode Command Line Tools with `xcode-select --install`."
      : "Install git with your system package manager.";
  let channel: string | null = "custom";
  let allowDowngradeValue = false;
  let pendingTag: string | null = null;
  let builtArtifact: BuiltUpdateArtifact | null = null;
  let configuredSourceDirectory: string | null = null;
  let configuredRepositoryUrl = DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL;

  const currentPaths = () => {
    const environmentRoot = process.env.T3CODE_SOURCE_UPDATE_DIR?.trim();
    return resolveCustomSourceUpdatePaths(
      homeDirectory,
      environmentRoot || configuredSourceDirectory || undefined,
    );
  };

  const emitProgress = (percent: number) => {
    events.emit("download-progress", { percent });
  };

  const checkForUpdates = () =>
    Effect.tryPromise({
      try: async () => {
        events.emit("checking-for-update");
        ensureCommand("git", env, gitInstallHint);
        const paths = currentPaths();
        const repositoryUrl = configuredRepositoryUrl;
        ensureDirectory(paths.logsDir);
        const output = await runProcess({
          command: "git",
          args: ["ls-remote", "--tags", repositoryUrl, "refs/tags/v*-custom.*"],
          env,
          logPath: NodePath.join(paths.logsDir, "check.log"),
        });
        const newestTag = newestCustomTag(parseCustomTagsFromLsRemote(output));
        if (newestTag !== null && compareSemverVersions(newestTag.slice(1), currentVersion) > 0) {
          pendingTag = newestTag;
          events.emit("update-available", {
            version: newestTag.slice(1),
            releaseName: `T3 Code(Custom) ${newestTag.slice(1)}`,
            releaseNotes: [],
          });
        } else {
          pendingTag = null;
          events.emit("update-not-available");
        }
      },
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    }).pipe(
      Effect.catch((error) => {
        events.emit("error", error.cause);
        return Effect.fail(error);
      }),
    );

  const prepareRepository = async (
    tag: string,
    logPath: string,
    paths: CustomSourceUpdatePaths,
    repositoryUrl: string,
  ) => {
    ensureDirectory(paths.rootDir);
    ensureDirectory(paths.logsDir);
    if (!NodeFS.existsSync(NodePath.join(paths.repoDir, ".git"))) {
      if (NodeFS.existsSync(paths.repoDir) && NodeFS.readdirSync(paths.repoDir).length > 0) {
        throw new Error(
          `${paths.repoDir} exists but is not a git checkout. Move it aside or choose another source update directory.`,
        );
      }
      await runProcess({
        command: "git",
        args: [
          "clone",
          "--depth",
          "1",
          "--filter=blob:none",
          "--no-checkout",
          "--branch",
          tag,
          repositoryUrl,
          paths.repoDir,
        ],
        env,
        logPath,
      });
      // Vendored reference repositories are documentation for maintainers, not build inputs.
      // Excluding them keeps the first source update much smaller on slow networks.
      await runProcess({
        command: "git",
        args: ["-C", paths.repoDir, "sparse-checkout", "init", "--no-cone"],
        env,
        logPath,
      });
      await runProcess({
        command: "git",
        args: ["-C", paths.repoDir, "sparse-checkout", "set", "/*", "!/.repos/"],
        env,
        logPath,
      });
    } else {
      await runProcess({
        command: "git",
        args: ["-C", paths.repoDir, "remote", "set-url", "origin", repositoryUrl],
        env,
        logPath,
      });
      await runProcess({
        command: "git",
        args: [
          "-C",
          paths.repoDir,
          "fetch",
          "--depth",
          "1",
          "--filter=blob:none",
          "origin",
          "tag",
          tag,
        ],
        env,
        logPath,
      });
    }
    await runProcess({
      command: "git",
      args: ["-C", paths.repoDir, "checkout", "--detach", tag],
      env,
      logPath,
    });
    await runProcess({
      command: "git",
      args: ["-C", paths.repoDir, "reset", "--hard", tag],
      env,
      logPath,
    });
    await runProcess({
      command: "git",
      args: [
        "-C",
        paths.repoDir,
        "clean",
        "-fdx",
        "-e",
        "node_modules",
        "-e",
        "release",
        "-e",
        ".env",
      ],
      env,
      logPath,
    });
  };

  const downloadUpdate = Effect.tryPromise({
    try: async () => {
      if (pendingTag === null) {
        throw new Error("No custom source update is available.");
      }
      const tag = pendingTag;
      const version = tag.slice(1);
      const paths = currentPaths();
      const repositoryUrl = configuredRepositoryUrl;
      ensureDirectory(paths.logsDir);
      const logPath = NodePath.join(paths.logsDir, `${version}-build.log`);
      NodeFS.writeFileSync(logPath, `Building ${tag} locally.\n`);

      emitProgress(2);
      ensureCommand("git", env, gitInstallHint);
      ensureCommand("vp", env, "Install Vite+ from https://viteplus.dev/guide/.");
      ensureCommand("cargo", env, "Install Rust from https://rustup.rs.");

      emitProgress(7);
      await prepareRepository(tag, logPath, paths, repositoryUrl);

      emitProgress(22);
      const envExamplePath = NodePath.join(paths.repoDir, ".env.example");
      const publicConfig = NodeFS.existsSync(envExamplePath)
        ? parseDotEnvExample(NodeFS.readFileSync(envExamplePath, "utf8"))
        : {};
      const outputDir = NodePath.join(paths.buildsDir, version);
      const buildPlatform = customSourceBuildPlatform(hostPlatform);
      const buildArch = customSourceBuildArch(hostArchitecture);
      if (buildPlatform === null) {
        throw new Error(`Custom source updates are not supported on ${hostPlatform}.`);
      }
      if (buildArch === null) {
        throw new Error(
          `Custom source updates do not support the ${hostArchitecture} architecture.`,
        );
      }
      const buildEnv: NodeJS.ProcessEnv = {
        ...env,
        ...publicConfig,
        T3CODE_TELEMETRY_CHANNEL: "dev",
        T3CODE_DESKTOP_PLATFORM: buildPlatform,
        T3CODE_DESKTOP_TARGET: buildPlatform === "linux" ? "AppImage" : "dir",
        T3CODE_DESKTOP_ARCH: buildArch,
        T3CODE_DESKTOP_VERSION: version,
        T3CODE_DESKTOP_OUTPUT_DIR: outputDir,
        T3CODE_DESKTOP_UPDATE_REPOSITORY: "samstring/t3code",
      };

      await runProcess({
        command: "vp",
        args: [
          "install",
          "--filter=t3...",
          "--filter=@t3tools/web...",
          "--filter=@t3tools/desktop...",
          "--filter=@t3tools/scripts...",
        ],
        cwd: paths.repoDir,
        env: buildEnv,
        logPath,
      });

      emitProgress(48);
      await runProcess({
        command: "vp",
        args: ["run", "dist:desktop:artifact"],
        cwd: paths.repoDir,
        env: buildEnv,
        logPath,
      });

      emitProgress(96);
      let artifact: BuiltUpdateArtifact;
      if (buildPlatform === "mac") {
        const appPath = findMacAppBundle(outputDir);
        if (appPath === null) {
          throw new Error(`The build finished but no .app bundle was found in ${outputDir}.`);
        }
        artifact = { kind: "mac-app", path: appPath };
      } else {
        const packageKind = currentLinuxPackageKind();
        if (packageKind === null) {
          throw new Error(
            "Custom source updates on Linux require the app to run as an AppImage or a .deb package.",
          );
        }
        const artifactPath = findFileWithExtension(
          outputDir,
          packageKind === "appimage" ? ".AppImage" : ".deb",
        );
        if (artifactPath === null) {
          throw new Error(
            `The build finished but no ${packageKind === "appimage" ? "AppImage" : ".deb package"} was found in ${outputDir}.`,
          );
        }
        artifact = { kind: packageKind, path: artifactPath };
      }
      builtArtifact = artifact;
      emitProgress(100);
      events.emit("update-downloaded", {
        version,
        releaseName: `T3 Code(Custom) ${version}`,
        releaseNotes: [],
        downloadedFile: artifact.path,
      });
    },
    catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
  }).pipe(
    Effect.catch((error) => {
      events.emit("error", error.cause);
      return Effect.fail(error);
    }),
  );

  const quitAndInstall = Effect.fn("CustomSourceUpdater.quitAndInstall")(function* (options: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }) {
    const makeError = (cause: unknown) =>
      new ElectronUpdaterQuitAndInstallError({
        channel,
        isSilent: options.isSilent,
        isForceRunAfter: options.isForceRunAfter,
        cause,
      });

    if (hostPlatform === "linux") {
      const prepareLinuxInstall = Effect.try({
        try: () => {
          if (builtArtifact === null || !NodeFS.existsSync(builtArtifact.path)) {
            throw new Error(
              "The locally built update is missing. Build it again before installing.",
            );
          }
          if (builtArtifact.kind === "mac-app") {
            throw new Error("The locally built update is a macOS app, not a Linux package.");
          }
          const packageKind = currentLinuxPackageKind();
          if (packageKind === null) {
            throw new Error(
              "Custom source updates on Linux require the app to run as an AppImage or a .deb package.",
            );
          }
          if (packageKind !== builtArtifact.kind) {
            throw new Error(
              `The locally built ${builtArtifact.kind} update does not match the running ${packageKind} installation.`,
            );
          }
          autoUpdater.channel = channel;
          Object.assign(autoUpdater, {
            downloadedUpdateHelper: {
              file: builtArtifact.path,
              downloadedFileInfo: { isAdminRightsRequired: false },
            },
          });
        },
        catch: makeError,
      });
      return yield* prepareLinuxInstall.pipe(
        Effect.andThen(electronUpdaterMake.quitAndInstall(options)),
      );
    }

    return yield* Effect.try({
      try: () => {
        if (builtArtifact === null || !NodeFS.existsSync(builtArtifact.path)) {
          throw new Error("The locally built update is missing. Build it again before installing.");
        }
        if (builtArtifact.kind !== "mac-app") {
          throw new Error("The locally built update is a Linux package, not a macOS app.");
        }
        const currentApp = currentAppBundlePath();
        if (currentApp === null) {
          throw new Error("The running executable is not inside a macOS .app bundle.");
        }
        const parentDirectory = NodePath.dirname(currentApp);
        NodeFS.accessSync(parentDirectory, NodeFS.constants.W_OK);
        const paths = currentPaths();
        ensureDirectory(paths.logsDir);
        const scriptPath = NodePath.join(paths.logsDir, "install-custom-update.sh");
        const installLogPath = NodePath.join(paths.logsDir, "install-custom-update.log");
        NodeFS.writeFileSync(scriptPath, renderCustomSourceInstallerScript(), { mode: 0o700 });
        const signingIdentity = customSourceCodesignIdentity(paths);
        const child = NodeChildProcess.spawn(
          "/bin/bash",
          [
            scriptPath,
            String(process.pid),
            currentApp,
            builtArtifact.path,
            installLogPath,
            signingIdentity ?? "",
          ],
          { detached: true, stdio: "ignore" },
        );
        child.unref();
        // DesktopLifecycle treats this as an updater-owned quit and destroys windows inline.
        Electron.autoUpdater.emit("before-quit-for-update");
        Electron.app.quit();
      },
      catch: makeError,
    });
  });

  return ElectronUpdater.of({
    setFeedURL: () => Effect.void,
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: (nextChannel) =>
      Effect.sync(() => {
        channel = nextChannel;
      }),
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngradeValue),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngradeValue = value;
      }),
    setFullChangelog: () => Effect.void,
    setDisableDifferentialDownload: () => Effect.void,
    setCustomSourceUpdateConfig: (config: DesktopCustomSourceUpdateConfig) =>
      Effect.sync(() => {
        const sourceDirectory = config.sourceDirectory?.trim();
        const repositoryUrl = config.repositoryUrl.trim();
        configuredSourceDirectory = sourceDirectory || null;
        configuredRepositoryUrl = repositoryUrl || DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL;
      }),
    checkForUpdates,
    downloadUpdate,
    prepareInstall: Effect.void,
    quitAndInstall: (options) => quitAndInstall(options),
    on: Effect.fn("CustomSourceUpdater.on")(function (eventName, listener) {
      const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
      return Effect.acquireRelease(
        Effect.sync(() => {
          events.on(eventName, untypedListener);
        }),
        () =>
          Effect.sync(() => {
            events.removeListener(eventName, untypedListener);
          }),
      ).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(ElectronUpdater, make);
