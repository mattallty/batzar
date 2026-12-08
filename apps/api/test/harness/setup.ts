import { afterAll, afterEach, beforeEach } from "vite-plus/test";
import { begin, end, finish, prepare } from "#harness-backend";

// Run before each test file (vite.config.ts): the storage the API starts with, Turnstile answered
// by the harness, and every test on a running clock.

await prepare();

afterAll(async () => {
  await finish();
});

beforeEach(() => {
  begin();
});

afterEach(() => {
  end();
});
