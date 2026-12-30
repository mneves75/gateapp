import { resolve } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../vitest.config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const mutant = JSON.parse(process.env.APPSGATE_MUTANT ?? "null");

/** Applies one mutation while Vite loads the module. The file on disk is never written. */
const mutantPlugin = {
  name: "appsgate-mutant",
  enforce: "pre",
  transform(code, id) {
    if (!mutant || id.split("?")[0] !== resolve(ROOT, mutant.file)) return null;
    if (code.split(mutant.target).length !== 2) {
      throw new Error(`Mutation anchor must occur exactly once in ${mutant.file}`);
    }
    return { code: code.replace(mutant.target, () => mutant.replacement), map: null };
  },
};

export default mergeConfig(
  baseConfig,
  defineConfig({
    root: ROOT,
    plugins: [mutantPlugin],
    // Cached transforms are not keyed by the mutant, so a cache hit would silently test the original.
    test: { fsModuleCache: false },
  }),
);
