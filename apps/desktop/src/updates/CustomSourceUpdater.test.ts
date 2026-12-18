import { assert, it } from "vite-plus/test";

import {
  customSourceBuildArch,
  customSourceBuildPlatform,
  newestCustomTag,
  parseCustomTagsFromLsRemote,
  parseDotEnvExample,
  renderCustomSourceInstallerScript,
  resolveCustomSourceUpdatePaths,
} from "./CustomSourceUpdater.ts";

it("parses custom tags from git ls-remote output", () => {
  const output = [
    "aaa refs/tags/v0.1.16-custom.1",
    "bbb refs/tags/v0.1.16-custom.2^{}",
    "ccc refs/tags/v0.1.17-custom.10",
    "ddd refs/tags/v0.1.17-nightly.20260101.1",
  ].join("\n");

  assert.deepEqual(parseCustomTagsFromLsRemote(output), [
    "v0.1.16-custom.1",
    "v0.1.16-custom.2",
    "v0.1.17-custom.10",
  ]);
});

it("orders numeric custom prerelease segments semantically", () => {
  assert.equal(newestCustomTag(["v0.1.17-custom.2", "v0.1.17-custom.10"]), "v0.1.17-custom.10");
  assert.equal(newestCustomTag(["v0.1.17-custom.10", "v0.1.18-custom.1"]), "v0.1.18-custom.1");
});

it("reads public source-build config from env example text", () => {
  assert.deepEqual(
    parseDotEnvExample(
      "# comment\nT3CODE_CLERK_PUBLISHABLE_KEY=pk_live_example\nnot-a-key=value\nT3CODE_RELAY_URL=https://relay.t3.codes\n",
    ),
    {
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_example",
      T3CODE_RELAY_URL: "https://relay.t3.codes",
    },
  );
});

it("builds for the host platform and architecture", () => {
  assert.equal(customSourceBuildPlatform("darwin"), "mac");
  assert.equal(customSourceBuildPlatform("linux"), "linux");
  assert.equal(customSourceBuildPlatform("win32"), null);
  assert.equal(customSourceBuildArch("x64"), "x64");
  assert.equal(customSourceBuildArch("arm64"), "arm64");
  assert.equal(customSourceBuildArch("ia32"), null);
});

it("uses one dedicated local source-update root", () => {
  assert.deepEqual(resolveCustomSourceUpdatePaths("/Users/alice"), {
    rootDir: "/Users/alice/t3code-custom-source",
    repoDir: "/Users/alice/t3code-custom-source/repo",
    buildsDir: "/Users/alice/t3code-custom-source/builds",
    logsDir: "/Users/alice/t3code-custom-source/logs",
  });
});

it("expands a tilde-prefixed configured source-update root", () => {
  assert.equal(
    resolveCustomSourceUpdatePaths("/Users/alice", "~/source-builds").rootDir,
    "/Users/alice/source-builds",
  );
});

it("keeps a rollback path in the macOS install helper", () => {
  const script = renderCustomSourceInstallerScript();
  assert.include(script, "t3-old");
  assert.include(script, "restored the previous app");
  assert.include(script, "/usr/bin/open");
});

it("re-signs the staged app before swapping when an identity is provided", () => {
  const script = renderCustomSourceInstallerScript();
  assert.include(script, 'signing_identity="${5:-}"');
  assert.include(script, "/usr/bin/codesign --force --deep --sign");
  assert.include(script, "keeping the previous app");
  assert.ok(
    script.indexOf("/usr/bin/codesign") < script.indexOf('mv "$current_app" "$backup_app"'),
    "codesign must run before the app swap",
  );
});
