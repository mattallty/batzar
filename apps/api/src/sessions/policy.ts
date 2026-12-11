/**
 * How long a Session stays open without a call (docs/spec.md, "Defaults to tune during the private
 * alpha"). The specification lets each Project tune it later; until then it is the same everywhere.
 */
export const sessionIdleTimeout = 30 * 60 * 1000;

/** The header that names the Session of a call. */
export const sessionHeader = "Batzar-Session";

/**
 * How often a call records its Session's latest activity at most (ADR-0022): a call within a
 * minute of the recorded one writes nothing, which the 30 minutes of silence allow. The silence is
 * counted from the recorded activity, so a Session may expire up to a minute before 30 minutes
 * have passed since its latest call.
 */
export const activityGranularity = 60 * 1000;
