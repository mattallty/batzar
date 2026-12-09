// The clock of the server: the time that the API, Better Auth and jose read, all three through
// `Date`. It is the real clock until something moves it, and only the test harness does
// (test/harness/README.md): then `Date` becomes the real `Date` but for the current time, in the
// process of the server. Nothing in the server moves it, so a deployed server runs on the real
// clock. In the Workers runtime the harness moves the `Date` of the isolate that the API runs in,
// through this same module.

const RealDate = Date;

/** What the tests added to the real clock, while the clock runs. */
let shift = 0;
/** Where the clock stands, while the test holds it still. */
let stoppedAt: number | undefined;

function current(): number {
  return stoppedAt ?? RealDate.now() + shift;
}

/** Whether `Date` has `property`, as a function or of its own. */
function isOfDate(property: string | symbol): property is keyof DateConstructor {
  return property in RealDate;
}

/**
 * `Date` with the current time of this clock: `Date.now()`, `new Date()` and `Date()` read it,
 * and everything else is the real `Date`, so that every date is a `Date` to whoever checks.
 */
const MovedDate = new Proxy(RealDate, {
  construct(target, args: Array<string | number | Date>, newTarget: DateConstructor): Date {
    return Reflect.construct<Array<string | number | Date>, Date>(
      target,
      args.length === 0 ? [current()] : args,
      newTarget,
    );
  },
  apply() {
    return new RealDate(current()).toString();
  },
  get(target, property) {
    if (property === "now") {
      return current;
    }
    return isOfDate(property) ? target[property] : undefined;
  },
});

function install(): void {
  globalThis.Date = MovedDate;
}

/** The time the API reads now, in milliseconds since the epoch. */
export function now(): number {
  return current();
}

/**
 * The time of the real clock, which nothing moves, in milliseconds since the epoch. Only the test
 * harness reads it, to tell where Cloudflare's rate limiters, which count on it, are.
 */
export function wallClock(): number {
  return RealDate.now();
}

/** Holds the clock still where it stands until the test ends: moving it keeps it still. */
export function stop(): void {
  stoppedAt = current();
  install();
}

/** Moves the clock `ms` forward: it keeps running from there, or stays still if it was stopped. */
export function shiftBy(ms: number): void {
  if (stoppedAt === undefined) {
    shift += ms;
  } else {
    stoppedAt += ms;
  }
  install();
}

/**
 * Lets a stopped clock run again from where it stands. The clock never goes back: what a test
 * left in storage is never ahead of the next test's time, as on a server.
 */
export function resume(): void {
  if (stoppedAt !== undefined) {
    shift = stoppedAt - RealDate.now();
    stoppedAt = undefined;
  }
}
