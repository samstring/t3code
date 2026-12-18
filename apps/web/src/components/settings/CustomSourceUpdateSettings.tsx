import {
  DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL,
  type DesktopCustomSourceUpdateConfig,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { APP_VERSION } from "../../branding";
import { isElectron } from "../../env";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const CUSTOM_VERSION_PATTERN = /^[^-+]+-custom\.\d+$/;

function readErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export function CustomSourceUpdateSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [config, setConfig] = useState<DesktopCustomSourceUpdateConfig | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the desktop main process's persisted update configuration once on mount
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.getCustomSourceUpdateConfig) return;
    let cancelled = false;
    void bridge
      .getCustomSourceUpdateConfig()
      .then((saved) => {
        if (!cancelled) setConfig(saved);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not load source update settings`,
            description: readErrorMessage(error, gt`The desktop settings could not be read.`),
          }),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [gt]);

  if (!isElectron || !CUSTOM_VERSION_PATTERN.test(APP_VERSION)) return null;
  if (typeof window !== "undefined" && !window.desktopBridge?.getCustomSourceUpdateConfig) {
    return null;
  }

  const commitConfig = (patch: Partial<DesktopCustomSourceUpdateConfig>) => {
    const bridge = window.desktopBridge;
    if (!bridge?.setCustomSourceUpdateConfig || config === null) return;
    const next = { ...config, ...patch };
    void bridge
      .setCustomSourceUpdateConfig(next)
      .then((saved) => setConfig(saved))
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save source update settings`,
            description: readErrorMessage(error, gt`The desktop settings could not be saved.`),
          }),
        );
      });
  };

  const commitDirectory = (value: string) => {
    const sourceDirectory = value.trim();
    commitConfig({ sourceDirectory: sourceDirectory.length > 0 ? sourceDirectory : null });
  };

  const commitRepositoryUrl = (value: string) => {
    const repositoryUrl = value.trim();
    if (repositoryUrl.length === 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Repository URL cannot be empty`,
          description: gt`Enter a Git repository URL or reset it to the default.`,
        }),
      );
      return;
    }
    commitConfig({ repositoryUrl });
  };

  const chooseDirectory = () => {
    const bridge = window.desktopBridge;
    if (!bridge || config === null) return;
    void bridge
      .pickFolder({ initialPath: config.sourceDirectory })
      .then((selected) => {
        if (selected !== null) commitDirectory(selected);
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not choose source directory`,
            description: readErrorMessage(error, gt`The folder picker failed.`),
          }),
        );
      });
  };

  return (
    <>
      <SettingsRow
        {...setting("custom-source-update-directory")}
        description={gt`Where custom update source checkouts and builds are stored. Leave empty to use ~/t3code-custom-source; T3CODE_SOURCE_UPDATE_DIR overrides this setting.`}
        control={
          <div className="flex w-72 max-w-full items-center gap-2">
            <DraftInput
              aria-label={gt`Source update directory`}
              autoCapitalize="none"
              disabled={config === null}
              font="mono"
              onCommit={commitDirectory}
              placeholder="~/t3code-custom-source"
              size="sm"
              spellCheck={false}
              value={config?.sourceDirectory ?? ""}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={config === null}
              onClick={chooseDirectory}
            >
              <T>Choose</T>
            </Button>
          </div>
        }
      />
      <SettingsRow
        {...setting("custom-source-update-repository")}
        description={gt`Git repository checked for v*-custom.* tags when building custom updates locally.`}
        resetAction={
          config !== null &&
          config.repositoryUrl !== DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                commitConfig({ repositoryUrl: DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL })
              }
            >
              <T>Reset</T>
            </Button>
          ) : null
        }
        control={
          <div className="w-72 max-w-full">
            <DraftInput
              aria-label={gt`Source update Git repository`}
              autoCapitalize="none"
              disabled={config === null}
              font="mono"
              onCommit={commitRepositoryUrl}
              placeholder={DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL}
              size="sm"
              spellCheck={false}
              value={config?.repositoryUrl ?? DEFAULT_CUSTOM_SOURCE_UPDATE_REPOSITORY_URL}
            />
          </div>
        }
      />
    </>
  );
}
