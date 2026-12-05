// The Vite features the tests use to read files inside the Workers runtime.
declare module "*?raw" {
  const content: string;
  export default content;
}

interface ImportMeta {
  glob<T>(
    pattern: string,
    options: { query: "?raw"; import: "default"; eager: true },
  ): Record<string, T>;
}
