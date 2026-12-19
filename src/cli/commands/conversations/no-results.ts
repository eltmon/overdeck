import chalk from 'chalk';

/** PAN-3771 D9: json → '[]' on stdout + reasons on stderr; ids → reasons on stderr; else dim reasons on stdout. */
export function printNoResults(
  format: string,
  lines: string[],
  io: { log: (line: string) => void; error: (line: string) => void } = { log: console.log, error: console.error },
): void {
  if (format === 'json') {
    io.log('[]');
    for (const line of lines) io.error(line);
    return;
  }
  if (format === 'ids') {
    for (const line of lines) io.error(line);
    return;
  }
  for (const line of lines) io.log(chalk.dim(line));
}
