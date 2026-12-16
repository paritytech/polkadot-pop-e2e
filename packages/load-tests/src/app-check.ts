// Loads every app module and package export the harness uses (phone/app-exports.ts) from the
// checkout `app/prepare.sh` made, and fails listing each missing one. Run with Bun, as truapi-host
// runs the phones: `bun src/app-check.ts`.
import { appModule, appPackage } from "./phone/app.js";
import { APP_EXPORTS, APP_PACKAGE_EXPORTS, missingExports, type AppModulePath, type AppPackage } from "./phone/app-exports.js";
import { installBrowser } from "./phone/browser.js";

// The app reads its network at load, as its build does; the phones' hosts set it the same way.
process.env.NEXT_PUBLIC_NETWORK_NAME ??= "paseo";
installBrowser();

const failures: string[] = [];
async function check(label: string, load: () => Promise<Record<string, unknown>>, expected: readonly string[]): Promise<void> {
  try {
    const missing = missingExports(await load(), expected);
    if (missing.length > 0) failures.push(`${label}: no ${missing.join(", ")}`);
  } catch (error) {
    failures.push(`${label}: ${(error as Error).message}`);
  }
}
for (const [path, names] of Object.entries(APP_EXPORTS)) await check(path, () => appModule(path as AppModulePath), names);
for (const [name, names] of Object.entries(APP_PACKAGE_EXPORTS)) await check(name, () => appPackage(name as AppPackage), names);

const modules = Object.keys(APP_EXPORTS).length + Object.keys(APP_PACKAGE_EXPORTS).length;
if (failures.length > 0) {
  console.error(`The app checkout lacks what the harness loads:\n${failures.map((line) => `  ${line}`).join("\n")}`);
  process.exit(1);
}
console.log(`All ${modules} app modules and packages the harness loads export what it uses.`);
process.exit(0);
