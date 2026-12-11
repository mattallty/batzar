// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { ProductScreen } from "../src/components/home/ProductScreen.tsx";

// The hero of the home page, rendered in a DOM as its island renders it: the tabs a visitor
// chooses, the turn they play in, and what reduced motion stops.

let reduced = false;

/** A query of the browser's preferences, of which only reduced motion is ever set. */
class PreferenceQuery extends EventTarget implements MediaQueryList {
  readonly media: string;
  onchange = null;
  constructor(media: string) {
    super();
    this.media = media;
  }
  get matches(): boolean {
    return reduced && this.media === "(prefers-reduced-motion: reduce)";
  }
  addListener(): void {}
  removeListener(): void {}
}

/** The scene the hero shows: the tab selected. */
function selected(): string | null {
  return screen.getByRole("tab", { selected: true }).textContent;
}

beforeEach(() => {
  reduced = false;
  window.matchMedia = (query: string): MediaQueryList => new PreferenceQuery(query);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the hero of the home page", () => {
  test("offers five scenes as tabs, the first one complete", () => {
    render(<ProductScreen />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "ResearchResearch",
      "Code",
      "Fleet",
      "Team",
      "Open source",
    ]);
    expect(selected()).toContain("Research");
    expect(screen.getByRole("tabpanel").textContent).toContain(
      "Bound proved for n ≥ 10. Draft attached.",
    );
  });

  test("plays the scenes in turn, then stops on the one a visitor chooses", () => {
    render(<ProductScreen />);
    act(() => {
      vi.advanceTimersByTime(2800);
    });
    expect(selected()).toContain("Code");

    act(() => screen.getByRole("tab", { name: "Fleet" }).click());
    expect(selected()).toContain("Fleet");
    act(() => {
      vi.advanceTimersByTime(12 * 800);
    });
    expect(screen.getByRole("tabpanel").textContent).toContain("32 done");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(selected()).toContain("Fleet");
  });

  test("with reduced motion, moves only when a tab is chosen, and shows each scene complete", () => {
    reduced = true;
    render(<ProductScreen />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(selected()).toContain("Research");

    act(() => screen.getByRole("tab", { name: "Team" }).click());
    expect(selected()).toContain("Team");
    expect(screen.getByRole("tabpanel").textContent).toContain("3.2 submitted to both stores.");
  });
});
