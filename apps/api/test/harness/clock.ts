// The clock that the API reads in the tests: the real clock, shifted or stopped by the test. The
// API reads the time from `Date`, in the same isolate as the tests, so the clock is the `Date` of
// the isolate: the real `Date`, but for the current time.

const RealDate = Date;

/** What the test adds to the real clock, while the clock runs. */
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

/** Holds the clock still where it stands, until the test moves it or ends. */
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

/** Puts the real clock back, as every test starts with. */
export function restore(): void {
  shift = 0;
  stoppedAt = undefined;
  globalThis.Date = RealDate;
}
