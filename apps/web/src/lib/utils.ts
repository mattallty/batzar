import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Joins class names, the later Tailwind classes winning over the earlier ones they conflict with. */
export function cn(...inputs: Array<ClassValue>): string {
  return twMerge(clsx(inputs));
}
