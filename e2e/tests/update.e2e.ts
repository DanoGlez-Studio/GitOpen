// A new version of the app: it comes by itself, and what is left to the person is the
// restart. The updater is a stand-in (e2e/shim.js): what is checked is what the app asks of it.
import { Page } from "@playwright/test";
import { expect, start, test } from "./fixtures";

const calls = (page: Page) => page.evaluate(() => (window as any).gitopen.calls as string[]);
const publish = (page: Page) =>
  page.evaluate(() => ((window as any).gitopen.update = { rid: 7, currentVersion: "1.0.0", version: "9.9.9", date: null, body: "", rawJson: {} }));

async function lookForUpdates(page: Page) {
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Check for updates" }).click();
}

test("downloads a new version by itself, and installs it when asked", async ({ page }) => {
  await start(page);
  await publish(page);
  await lookForUpdates(page);

  const restart = page.getByRole("button", { name: "Restart to update" });
  await expect(restart).toBeVisible();
  expect(await calls(page)).toContain("plugin:updater|download");
  expect(await calls(page)).not.toContain("plugin:updater|install");

  // What it brings is still at hand.
  await page.getByRole("button", { name: "What's new in 9.9.9" }).click();
  expect(await page.evaluate(() => (window as any).gitopen.opened)).toEqual(["https://github.com/DanoGlez-Studio/GitOpen/releases/tag/v9.9.9"]);
  await page.keyboard.press("Escape");

  await restart.click();
  await expect.poll(() => calls(page)).toContain("plugin:process|restart");
  const done = await calls(page);
  expect(done.indexOf("plugin:updater|install")).toBeGreaterThan(done.indexOf("plugin:updater|download"));
});

test("only offers a new version to who chose not to get them", async ({ page }) => {
  await start(page, { "gitopen.autoUpdate": "false" });
  await publish(page);
  // Nothing was looked for on start.
  expect(await calls(page)).not.toContain("plugin:updater|check");
  await lookForUpdates(page);
  await page.keyboard.press("Escape");

  const offer = page.getByRole("button", { name: "Update to 9.9.9" });
  await expect(offer).toBeVisible();
  expect(await calls(page)).not.toContain("plugin:updater|download");
  await offer.click();
  await page.getByRole("menuitem", { name: "Download the update" }).click();
  await expect(page.getByRole("button", { name: "Restart to update" })).toBeVisible();
  expect(await calls(page)).not.toContain("plugin:updater|install");
});
