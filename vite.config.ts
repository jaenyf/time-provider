import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    ignorePatterns: [
      "dist/**",
      "**/CHANGELOG.md",
      "**/.vitepress/cache/**",
      "packages/*/deno.json",
    ],
  },
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
    ignorePatterns: ["dist/**", "**/.vitepress/cache/**", "**/ts-floor/**"],
  },
  run: {
    cache: true,
    tasks: {
      check: {
        command: "vp check && vp run -r check",
        cache: { input: [{ auto: true }, "!coverage/**"] },
      },
      mutation: {
        command:
          "fallow mutation packages/core/src packages/addon-animation-frame/src packages/addon-compat/src packages/addon-cron/src packages/addon-eta/src packages/addon-idle/src packages/plugin-dayjs/src packages/plugin-luxon/src packages/plugin-moment/src packages/plugin-moment-timezone/src packages/plugin-native/src packages/plugin-temporal/src --format json -o reports/mutation/fallow.json",
        cache: false,
      },
    },
  },
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    reporters: ["default", "junit"],
    outputFile: "test-report.junit.xml",
    include: ["packages/**/*.test.ts"],
    passWithNoTests: false,
    coverage: {
      provider: "v8",
      reporter: ["json", "text", "lcov"],
      clean: true,
      reportsDirectory: "coverage",
      exclude: ["index.ts", "**/test-shared/**", "**/test-e2e/**", "**/dist/**", "polyfills.ts"],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
});
