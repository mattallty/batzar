import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** `false` while rendering on the server, `true` once hydrated in the browser. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

/**
 * The first React island. It renders on the server, then says so once it hydrates in the
 * browser, which proves the integration that the interactive parts of the site will use.
 */
export function IslandStatus() {
  const hydrated = useHydrated();
  return (
    <p data-island="status" data-hydrated={hydrated}>
      {hydrated ? "Interactive parts are live." : "Interactive parts are loading."}
    </p>
  );
}
