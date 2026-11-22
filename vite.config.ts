// vite.config.ts
// @lovable.dev/vite-tanstack-config already includes tanstackStart, viteReact,
// tailwindcss, tsConfigPaths, componentTagger, VITE_* injection, @ path alias.
// Do NOT add those manually.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

function clientopsVendorChunk(id: string) {
  const moduleId = id.replaceAll("\\", "/");
  if (
    moduleId.endsWith("/src/components/auth/login-auth-form.tsx") ||
    moduleId.endsWith("/src/components/auth/neon-auth-provider.tsx") ||
    moduleId.endsWith("/src/lib/auth/neon-auth.ts") ||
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
    moduleId.includes("/node_modules/victory-vendor/")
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
