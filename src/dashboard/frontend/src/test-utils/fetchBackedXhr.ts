/**
 * The XMLHttpRequest every frontend test gets (PAN-7160): it sends through
 * `globalThis.fetch`, so a test that stubs `fetch` also answers uploads, and
 * the "unexpected network request" guard in test-setup.ts sees them. Tests that
 * drive progress by hand use `FakeUploadXhr`.
 */
export class FetchBackedXhr {
  status = 0;
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  private method = 'GET';
  private url = '';
  private readonly controller = new AbortController();

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  send(body?: BodyInit | null): void {
    const { signal } = this.controller;
    void globalThis.fetch(this.url, { method: this.method, body, signal }).then(async (response) => {
      const text = await response.text();
      if (signal.aborted) return;
      this.status = response.status;
      this.responseText = text;
      this.onload?.();
    }).catch(() => {
      if (!signal.aborted) this.onerror?.();
    });
  }

  abort(): void {
    this.controller.abort();
  }
}
