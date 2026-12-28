import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 15000,
    // Tests stub SDK calls; keep env deterministic per test file run.
    env: {
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_REGION: "us-east-1",
      AWS_ACCOUNT_ID: "000000000000",
      TABLE_NAME: "test-table",
      BUCKET_NAME: "test-bucket",
      PROCESSOR_FUNCTION_NAME: "processor-fn",
      OCR_MODEL_ID: "test-model",
      EMBED_MODEL_ID: "embed-model",
      CHAT_MODEL_ID: "chat-model",
      TOOLS_FUNCTION_NAME: "tools-fn",
    },
  },
});
