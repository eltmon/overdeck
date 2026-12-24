/** The sizes Docker prints, such as `1.234GB`. A leaf: it imports nothing. */
const DOCKER_SIZE_UNITS: Record<string, number> = {
  B: 1,
  kB: 1e3,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
};

/** Parse a `docker system df` size ('1.938GB') into bytes; NaN when unparsable. */
export function parseDockerSize(size: string): number {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)\s*$/.exec(size);
  if (!match) return Number.NaN;
  const unit = DOCKER_SIZE_UNITS[match[2]];
  if (unit === undefined) return Number.NaN;
  return Math.round(Number(match[1]) * unit);
}
