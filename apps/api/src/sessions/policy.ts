/**
 * How long a Session stays open without a call (docs/spec.md, "Defaults to tune during the private
 * alpha"). The specification lets each Project tune it later; until then it is the same everywhere.
 */
export const sessionIdleTimeout = 30 * 60 * 1000;

/** The header that names the Session of a call. */
export const sessionHeader = "Batzar-Session";
