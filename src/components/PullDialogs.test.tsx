import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it } from "vitest";
import type { BranchInfo } from "../api";
import { requestFor } from "../forge";
import { setLanguage, t } from "../i18n";
import { CreatePullDialog } from "./PullDialogs";

beforeEach(() => setLanguage("en"));

const info = { remotes: ["origin"], remoteUrls: ["git@github.com:ada/engine.git"], remoteHeads: ["main"] };

function dialog(change: Partial<BranchInfo>) {
  const branch: BranchInfo = { name: "fix", target: "a", isHead: false, upstream: null, ahead: 0, behind: 0, ...change };
  const html = renderToStaticMarkup(
    <CreatePullDialog page={requestFor(info, branch.name, branch.upstream)!} branch={branch} title="Fix" targets={["main"]} onCreate={async () => true} onWeb={() => {}} onClose={() => {}} />,
  );
  const button = html.match(/<button type="submit"[^>]*>/)![0];
  return { html: html.replace(/&#x27;/g, "'"), enabled: !button.includes("disabled") };
}

it("can't propose a branch that the server doesn't have, unless it can be pushed", () => {
  const missing = dialog({});
  expect(missing.enabled).toBe(false);
  expect(missing.html).toContain(t("pulls.notPushed", { branch: "fix" }));

  const current = dialog({ isHead: true });
  expect(current.enabled).toBe(true);
  expect(current.html).toContain(t("pulls.willPushNew", { branch: "fix" }));

  const pushed = dialog({ upstream: "origin/fix", ahead: 2 });
  expect(pushed.enabled).toBe(true);
  expect(pushed.html).toContain(t("pulls.wontPush", { n: 2, branch: "fix" }));
});
