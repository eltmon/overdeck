// Read or replace one Markdown file or xBRIEF plan by absolute path (PAN-3260, PAN-7058).
import { WS_METHODS, type ReadFileAtPathResult, type WriteFileAtPathResult } from '@overdeck/contracts';
import { getTransport, type PanRpcProtocolClient } from './wsTransport';

export function readFileAtPath(path: string): Promise<ReadFileAtPathResult> {
  return getTransport().request((client) => (client as PanRpcProtocolClient)[WS_METHODS.readFileAtPath]({ path }));
}

export function writeFileAtPath(path: string, content: string, expectedMtimeMs: number): Promise<WriteFileAtPathResult> {
  return getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.writeFileAtPath]({ path, content, expectedMtimeMs }),
  );
}
