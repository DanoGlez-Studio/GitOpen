import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

/**
 * Which browser to use, as Playwright's `channel`: the Chromium it has already downloaded,
 * or the Chrome of this computer. Nothing is downloaded here. Another one can be chosen
 * with GITOPEN_E2E_BROWSER, such as "msedge".
 */
export const channel = process.env.GITOPEN_E2E_BROWSER || (existsSync(chromium.executablePath()) ? undefined : "chrome");
