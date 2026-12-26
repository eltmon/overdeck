/** An XMLHttpRequest a test drives by hand (PAN-7160). Reset `instances` between tests. */
export class FakeUploadXhr {
  static instances: FakeUploadXhr[] = [];

  status = 0;
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  method = '';
  url = '';
  body: FormData | null = null;
  aborted = false;

  constructor() {
    FakeUploadXhr.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  send(body: FormData): void {
    this.body = body;
  }

  abort(): void {
    this.aborted = true;
  }

  progress(sent: number, total: number): void {
    this.upload.onprogress?.({ loaded: sent, total, lengthComputable: true } as ProgressEvent);
  }

  respond(status: number, text: string): void {
    if (this.aborted) return;
    this.status = status;
    this.responseText = text;
    this.onload?.();
  }

  fail(): void {
    if (!this.aborted) this.onerror?.();
  }
}
