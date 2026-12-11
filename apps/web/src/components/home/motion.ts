import { useSyncExternalStore } from "react";

/**
 * Whether the browser matches `query`, kept up to date. The server, which cannot know, renders
 * `serverValue`; the island re-renders with the browser's answer once it hydrates.
 */
export function useMediaQuery(query: string, serverValue: boolean): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => matchMedia(query).matches,
    () => serverValue,
  );
}

/**
 * Whether the islands may move on their own: not on the server, which renders every illustration
 * still and complete, and not when the visitor asks for reduced motion.
 */
export function useMotion(): boolean {
  return !useMediaQuery("(prefers-reduced-motion: reduce)", true);
}
