/** The page of `pan-7164-upload-connections.spec.ts`: the real poll pause and the real upload, without the app. */
import { uploadAttachmentOnce } from '../../src/lib/attachmentUpload.js';
import { installPollPause } from '../../src/lib/pollPause.js';

installPollPause();

const page = {
  /** One round of polls; the caller decides whether to wait for the answers. */
  poll: (tab: number, count: number) => Promise.all(Array.from({ length: count }, (_, i) => fetch(`/api/poll/${tab}/${i}`))).then(() => {}),
  upload: () => uploadAttachmentOnce('conv-a', new File([new Uint8Array(200_000)], 'shot.png', { type: 'image/png' }), 'image', {
    signal: new AbortController().signal, onProgress: () => {},
  }),
};
export type UploadPage = typeof page;
Object.assign(window, { uploadPage: page });
