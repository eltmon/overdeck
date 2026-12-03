/**
 * Command-line arguments of the Codex app-server host (PAN-5852 D-25: moved out
 * of app-server-host.ts to keep that file under the 1000-line ceiling).
 */
export interface HostArgs {
  resumeThreadId?: string;
  model?: string;
  effort?: string;
  developerInstructionFiles: string[];
  nativeEndpoint: boolean;
}

export function parseArgs(argv: string[]): HostArgs {
  const parsed: HostArgs = {
    developerInstructionFiles: [],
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
    else if (arg === '--effort') parsed.effort = argv[++index];
  }
  return parsed;
}
