// An agent's time zone, as the roster gives it: an IANA name this runtime knows, never an offset or free text.

/** PURE: whether `zone` is an IANA time zone this runtime knows ("America/New_York", "UTC"). */
export function knownZone(zone: string | undefined): zone is string {
  if (!zone || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
