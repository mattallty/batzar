// The components set CSS variables in `style`, such as `--sidebar-width`.
declare module "react" {
  interface CSSProperties {
    [variable: `--${string}`]: string | number | undefined;
  }
}

export {};
