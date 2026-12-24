// Object literals of settings: documented members, and what is none.
export const SETTINGS = {
  plain: 1,
  /** Minutes a session may sit idle. */
  sessionIdleMinutes: 30, // trailing, not the next one's
  retries: compute(3),
  limits: { burst: {
    /** How many at once. */
    size: 5,
    other: 'https://example.test',
  } },
  /** Holds a literal. */
  retry: {
    // Attempts before giving up.
    'attempts': 3,
  },
  /** A function is the object's own. */
  load() { return this.plain; },
  /** Not a name. */
  'en-US': 1,
  rows: [
    /** Not a member. */
    { inRow: 1 },
  ],
  /** Long, with a pair at the cut. */
  text: 'yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy😀 and more',
};
var wrapped = ({
  // In parentheses.
  inner: compute(1),
});
function local() {
  const INNER = {
    /** A local's. */
    field: 1,
  };
  return INNER;
}
