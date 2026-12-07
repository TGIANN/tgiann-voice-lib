import { defineConfig } from "tsdown";

// Bundles the whole voice capture module (opusscript included) into a single
// CJS file inside the actual resource, no node_modules needed at runtime.
export default defineConfig({
  entry: { recorder: "./src/index.ts" },
  outDir: "../server",
  platform: "node",
  format: "cjs",
  target: "node16",
  clean: false,
  minify: false,
  outputOptions: {
    // FiveM's Node runtime does not wrap scripts with the CJS module wrapper,
    // __dirname/__filename are undefined and opusscript's emscripten glue needs them
    banner: `globalThis.__dirname = GetResourcePath(GetCurrentResourceName()) + "/server"; globalThis.__filename = globalThis.__dirname + "/recorder.js";`,
  },
  outExtensions() {
    return { js: ".js" };
  },
  deps: {
    alwaysBundle: [/.*/], // opusscript (wasm inlined) ships inside the bundle, no node_modules at runtime
    onlyBundle: false,
  },
});
