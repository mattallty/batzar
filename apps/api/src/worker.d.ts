// Types that `wrangler types` would generate, kept by hand while the Worker has no binding.
import type worker from "./index.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { default: typeof worker };
    }
  }
}
