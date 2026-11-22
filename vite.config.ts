// vite.config.ts
// @lovable.dev/vite-tanstack-config already includes tanstackStart, viteReact,
// tailwindcss, tsConfigPaths, componentTagger, VITE_* injection, @ path alias.
// Do NOT add those manually.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

// Recharts' own runtime dependencies. Only the lazily loaded report charts import them, so
// they belong in vendor-charts rather than a second chunk fetched alongside it.
const CHART_DEPENDENCIES = [
  "lodash",
  "react-smooth",
  "react-transition-group",
  "dom-helpers",
  "decimal.js-light",
  "fast-equals",
  "recharts-scale",
  "eventemitter3",
  "internmap",
  "tiny-invariant",
];

type ModuleInfoReader = {
  getModuleInfo: (id: string) => { importers: readonly string[] } | null;
};

function isChartDependency(moduleId: string) {
  return CHART_DEPENDENCIES.some((name) => moduleId.includes(`/node_modules/${name}/`));
}

/** react-is / prop-types are generic, so they join the chart chunk only when charts alone use them. */
function isChartOnlyHelper(moduleId: string, meta: ModuleInfoReader) {
  if (!/\/node_modules\/(react-is|prop-types)\//.test(moduleId)) return false;
  const importers = meta.getModuleInfo(moduleId)?.importers ?? [];
  return (
    importers.length > 0 &&
    importers.every((importer) => {
      const id = importer.replaceAll("\\", "/");
      return (
        id.includes("/node_modules/recharts/") ||
        // CommonJS interop wraps each package in virtual modules that import one another.
        id.includes("/node_modules/prop-types/") ||
        id.includes("/node_modules/react-is/") ||
        isChartDependency(id)
      );
    })
  );
}

function clientopsVendorChunk(id: string, meta: ModuleInfoReader) {
  const moduleId = id.replaceAll("\\", "/");
  if (
    moduleId.endsWith("/src/components/auth/login-auth-form.tsx") ||
    moduleId.includes("/node_modules/@neondatabase/auth/") ||
    moduleId.includes("/node_modules/@neondatabase/auth-ui/") ||
    moduleId.includes("/node_modules/@neondatabase/neon-js/dist/auth/") ||
    moduleId.includes("/node_modules/@daveyplate/better-auth-ui/") ||
    moduleId.includes("/node_modules/@better-auth/") ||
    moduleId.includes("/node_modules/better-auth/")
  ) {
    return "vendor-auth";
  }
  if (
    moduleId.endsWith("/src/components/reports/report-charts.tsx") ||
    moduleId.includes("/node_modules/recharts/") ||
    moduleId.includes("/node_modules/d3-") ||
    moduleId.includes("/node_modules/victory-vendor/") ||
    isChartDependency(moduleId) ||
    isChartOnlyHelper(moduleId, meta)
  ) {
    return "vendor-charts";
  }
  return undefined;
}

export default defineConfig({
  vite: {
    build: {
      manifest: true,
      rollupOptions: {
        output: {
          manualChunks: clientopsVendorChunk,
          onlyExplicitManualChunks: true,
        },
      },
    },
  },
  nitro: false,
  tanstackStart: {
    server: { preset: "vercel" },
  },
});
