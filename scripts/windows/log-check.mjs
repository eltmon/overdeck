/**
 * PAN-8335: the lines of a log or a page that name a path below `/proc`, which Windows does not
 * have. Node writes such a path with either separator, as in `C:\proc\meminfo`.
 */
export const procLines = (content) => content.split(/\r?\n/).filter((line) => /[\\/]proc[\\/]/.test(line));
