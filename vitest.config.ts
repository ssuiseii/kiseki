import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const root = fileURLToPath(new URL("./", import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      { find: "@kiseki/engine", replacement: `${root}packages/engine/src/index.ts` },
      { find: "@kiseki/testkit", replacement: `${root}packages/testkit/src/index.ts` },
      { find: "@kiseki/alchemy", replacement: `${root}packages/providers/alchemy/src/index.ts` },
      { find: "@kiseki/ankr", replacement: `${root}packages/providers/ankr/src/index.ts` },
      { find: "@kiseki/blockscout", replacement: `${root}packages/providers/blockscout/src/index.ts` },
      { find: "@kiseki/bsctrace", replacement: `${root}packages/providers/bsctrace/src/index.ts` },
      { find: "@kiseki/chainnodes", replacement: `${root}packages/providers/chainnodes/src/index.ts` },
      { find: "@kiseki/drpc", replacement: `${root}packages/providers/drpc/src/index.ts` },
      { find: "@kiseki/generic", replacement: `${root}packages/providers/generic/src/index.ts` },
      { find: "@kiseki/infura", replacement: `${root}packages/providers/infura/src/index.ts` },
      { find: "@kiseki/nodeflare", replacement: `${root}packages/providers/nodeflare/src/index.ts` },
      { find: "@kiseki/tatum", replacement: `${root}packages/providers/tatum/src/index.ts` },
      { find: "@kiseki/validationcloud", replacement: `${root}packages/providers/validationcloud/src/index.ts` },
    ],
  },
  test: {
    include: ["apps/**/test/**/*.test.ts", "packages/**/test/**/*.test.ts"],
    environment: "node",
  },
})
