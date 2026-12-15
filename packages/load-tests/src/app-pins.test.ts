import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const PINNED = ["@parity/product-sdk-host", "@parity/product-sdk-individuality", "@parity/product-sdk-nfts"];

type Manifest = { name: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
const manifest = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** Every installed app package, with the versions it declares. */
const appPackages = ["@jollity", "@individuality"].flatMap((scope) =>
  readdirSync(join(root, "node_modules", scope)).map((name) => manifest(join(root, "node_modules", scope, name))),
);

// The bots call the SDK the app's packages were built against: a pin that drifts from theirs
// loads two copies, or one the app doesn't run.
describe("product SDK pins", () => {
  const own = manifest(root).dependencies ?? {};

  it.each(PINNED)("pins %s to the version the app's packages declare", (sdk) => {
    const declared = appPackages.flatMap((app) => {
      const version = app.dependencies?.[sdk] ?? app.peerDependencies?.[sdk];
      return version === undefined ? [] : [`${app.name} ${version}`];
    });
    expect(declared, `no installed app package declares ${sdk}`).not.toEqual([]);
    expect(declared).toEqual(declared.map((entry) => `${entry.split(" ")[0]} ${own[sdk]}`));
  });
});
