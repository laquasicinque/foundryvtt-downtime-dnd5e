import cleanPlugin from "vite-plugin-clean";
import { defineConfig, normalizePath, lazyPlugins } from "vite-plus";
import type { PluginOption } from "vite-plus";
import path from "path";
import { fileURLToPath } from "url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { viteStaticCopy } from "vite-plugin-static-copy";

// For convenience, you just need to modify the package ID below as it is used to fill in default proxy settings for
// the dev server.
const s_MODULE_ID = "downtime-dnd5e";
const s_PACKAGE_ID = "modules/" + s_MODULE_ID;
const s_ENTRY_JAVASCRIPT = "module.ts";

const s_COMPRESS = false; // Set to true to compress the module bundle.
const s_SOURCEMAPS = true; // Generate sourcemaps for the bundle (recommended).
const configDir = path.dirname(fileURLToPath(import.meta.url));

const PROXY_SOURCE_PORT = 30000;
const PROXY_TARGET_PORT = 29999;
// ATTENTION!
// You must change `base` and the `proxy` strings replacing `/modules/${s_MODULE_ID}/` with your
// module or system ID.

export default defineConfig({
    staged: {
        "*": "vp check --fix",
    },
    lint: {
        jsPlugins: [
            { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
        ],
        rules: {
            "vite-plus/prefer-vite-plus-imports": "error",
            // Foundry and dnd5e are reached only through src/foundry and src/dnd5e,
            // so supporting other versions means changing those folders alone.
            "no-restricted-globals": [
                "error",
                ...[
                    "game",
                    "CONFIG",
                    "CONST",
                    "foundry",
                    "dnd5e",
                    "ui",
                    "Hooks",
                    "ChatMessage",
                    "Roll",
                    "Macro",
                    "Item",
                    "Actor",
                    "TextEditor",
                    "canvas",
                    "fromUuid",
                    "fromUuidSync",
                ].map((name) => ({
                    name,
                    message:
                        "Use a wrapper from src/foundry or src/dnd5e (add one if needed).",
                })),
            ],
        },
        overrides: [
            {
                files: ["src/foundry/**", "src/dnd5e/**", "src/tests/**"],
                rules: { "no-restricted-globals": "off" },
            },
        ],
        options: { typeAware: true, typeCheck: true },
    },
    fmt: {
        printWidth: 80,
        tabWidth: 4,
        sortPackageJson: false,
        svelte: {},
        ignorePatterns: [
            "/dist",
            "/package-lock.json",
            "/.pnp.js",
            "/.yarn/",
            "/.vscode/",
            "/.idea",
            ".vite-cache/**",
            ".svelte-check/**",
            "**/*.md",
        ],
    },
    test: {
        // Relative to `root` (src/). Tests live in src/tests/, mirroring src/; shared helpers are in src/tests/helpers/.
        include: ["tests/**/*.test.ts"],
        environment: "node",
    },
    root: "src/", // Source location / esbuild root.
    base: `/${s_PACKAGE_ID}/`, // Base module path that 30001 / served dev directory.
    publicDir: false as const, // No public resources to copy.
    cacheDir: "../.vite-cache", // Relative from root directory.

    resolve: { conditions: ["import", "browser"] },

    // About server options:
    // - Set to `open` to boolean `false` to not open a browser window automatically. This is useful if you set up a
    // debugger instance in your IDE and launch it with the URL: 'http://localhost:30001/game'.
    //
    // - The top proxy entry redirects requests under the module path for `style.css` and following standard static
    // directories: `assets`, `lang`, and `packs` and will pull those resources from the main Foundry / 30000 server.
    // This is necessary to reference the dev resources as the root is `/src` and there is no public / static
    // resources served with this particular Vite configuration. Modify the proxy rule as necessary for your
    // static resources / project.
    server: {
        port: PROXY_TARGET_PORT,
        open: "/game",
        strictPort: true, // Prevents switching to a different port if 29999 is unavailable
        // open: false,
        watch: {
            usePolling: true, // Ensures file changes are detected
        },
        proxy: {
            // Serves static files from main Foundry server. Languages and templates
            // are left to Vite so they come from src/, not the installed release.
            [`^(/${s_PACKAGE_ID}/(images|fonts|assets|packs|styles|style.css))`]: `http://127.0.0.1:${PROXY_SOURCE_PORT}`,

            // All other paths besides package ID path are served from main Foundry server.
            [`^(?!/${s_PACKAGE_ID}/)`]: `http://127.0.0.1:${PROXY_SOURCE_PORT}`,

            // Enable socket.io from main Foundry server.
            "/socket.io": {
                target: `ws://127.0.0.1:${PROXY_SOURCE_PORT}`,
                ws: true,
            },
        },
    },

    build: {
        outDir: normalizePath(path.resolve(configDir, `./dist/${s_MODULE_ID}`)),
        emptyOutDir: false,
        sourcemap: s_SOURCEMAPS,
        minify: s_COMPRESS ? ("terser" as const) : false,
        target: ["es2022", "chrome100"],
        lib: {
            entry: path.resolve(configDir, "./src/" + s_ENTRY_JAVASCRIPT),
            formats: ["es" as const],
            fileName: "module",
        },
        rollupOptions: {
            external: ["pixi.js"], // Provided by Foundry
        },
    },

    plugins: lazyPlugins(() => [
        viteStaticCopy({
            targets: [
                {
                    src: normalizePath(
                        path.resolve(configDir, "./src/templates/*.hbs"),
                    ),
                    dest: normalizePath(
                        path.resolve(
                            configDir,
                            `./dist/${s_MODULE_ID}/templates`,
                        ),
                    ),
                },
                {
                    src: normalizePath(
                        path.resolve(configDir, "./src/languages/*.json"),
                    ),
                    dest: normalizePath(
                        path.resolve(
                            configDir,
                            `./dist/${s_MODULE_ID}/languages`,
                        ),
                    ),
                },
                {
                    src: normalizePath(
                        path.resolve(configDir, "./src/module.json"),
                    ),
                    dest: normalizePath(
                        path.resolve(configDir, `./dist/${s_MODULE_ID}/`),
                    ),
                },
            ],
        }) as PluginOption,
        svelte({
            configFile: path.resolve(configDir, "svelte.config.js"),
        }) as PluginOption,
        cleanPlugin() as unknown as PluginOption,
    ]),
});
