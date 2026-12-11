import react from "@vitejs/plugin-react";
import { defineProject } from "vitest/config";

// The WIDGETS test project (step 17): the React widgets rendered in a
// simulated browser (happy-dom) with a fake host (widgets/test/fake-host.ts),
// because they run in the chat app's iframe, not in the Worker. Its own file,
// so it doesn't pick up the Workers runtime the other two projects use.
export default defineProject({
  plugins: [react()],
  test: {
    name: "widgets",
    root: import.meta.dirname,
    include: ["**/*.test.tsx"],
    exclude: ["dist/**", "node_modules/**"],
    environment: "happy-dom",
  },
});
