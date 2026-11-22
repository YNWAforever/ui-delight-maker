import { config } from "zod";

// Route schemas are initialized as the browser loads the route tree. Disable Zod's
// dynamic parser generation before that happens so its eval probe respects the CSP.
if (typeof window !== "undefined") {
  config({ jitless: true });
}
