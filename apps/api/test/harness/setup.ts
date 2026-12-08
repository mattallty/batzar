import { afterEach, beforeEach } from "vite-plus/test";
import { begin, end, prepare } from "./workers/runtime.ts";

// Run before each test file (vite.config.ts): the storage the API starts with, Turnstile answered
// by the harness, and every test on a running clock.

await prepare();

beforeEach(() => {
  begin();
});

afterEach(() => {
  end();
});
