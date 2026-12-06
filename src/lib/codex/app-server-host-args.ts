/**
 * Command-line arguments of the Codex app-server host (PAN-5852 D-25: moved out
 * of app-server-host.ts to keep that file under the 1000-line ceiling), and the
 * developer instructions they name.
 */
import { readFile } from 'node:fs/promises';

export interface HostArgs {
  resumeThreadId?: string;
  model?: string;
  effort?: string;
  developerInstructionFiles: string[];
  /** PAN-6211: instruction files that may be missing (the per-launch "Skills you can load" file). */
  optionalDeveloperInstructionFiles: string[];
  nativeEndpoint: boolean;
}

export function parseArgs(argv: string[]): HostArgs {
  const parsed: HostArgs = {
    developerInstructionFiles: [],
    optionalDeveloperInstructionFiles: [],
    nativeEndpoint: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--native-endpoint') parsed.nativeEndpoint = true;
    else if (arg === '--resume') parsed.resumeThreadId = argv[++index];
    else if (arg === '--model') parsed.model = argv[++index];
    else if (arg === '--developer-instructions-file') {
      const file = argv[++index];
      if (file) parsed.developerInstructionFiles.push(file);
    }
    else if (arg === '--optional-developer-instructions-file') {
      const file = argv[++index];
      if (file) parsed.optionalDeveloperInstructionFiles.push(file);
    }
    else if (arg === '--effort') parsed.effort = argv[++index];
  }
  return parsed;
}

/**
 * The developer instructions: required files (a read error rejects), then optional files (any read
 * error reads as empty, PAN-6211 NFR-4); blank contents are dropped and the rest joined.
 */
export async function readDeveloperInstructions(
  args: Pick<HostArgs, 'developerInstructionFiles' | 'optionalDeveloperInstructionFiles'>,
): Promise<string> {
  const [required, optional] = await Promise.all([
    Promise.all(args.developerInstructionFiles.map((file) => readFile(file, 'utf-8'))),
    Promise.all(args.optionalDeveloperInstructionFiles.map((file) => readFile(file, 'utf-8').catch(() => ''))),
  ]);
  return [...required, ...optional].filter((content) => content.trim()).join('\n\n---\n\n');
}
