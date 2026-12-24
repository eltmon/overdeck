import { createRoot } from 'react-dom/client';
import { DocumentViewer } from './DocumentViewer.jsx';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';

async function start(host) {
  const response = await fetch('./document');
  if (!response.ok) throw Error('Cannot read the selected file.');
  const file = await response.json();
  const initial = parse(file.source);
  document.title = file.filename + ' · xBRIEF';
  async function save(doc) {
    const result = await fetch('./document', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': file.revision },
      body: JSON.stringify(doc, null, 2) + '\n',
    });
    if (!result.ok) throw Error(await result.text());
    file.revision = await result.text();
  }
  createRoot(host).render(
    <DocumentViewer
      initial={initial}
      filename={file.filename}
      readOnly={!file.editable}
      onSave={file.editable ? save : undefined}
      modeLabel={file.editable ? 'Editing · ' + file.filename : 'Read only · ' + file.filename}
    />,
  );
}
const host = document.getElementById('app');
host.dataset.theme = 'blueprint';
// The page follows the system's light or dark setting, also when it changes.
const system = matchMedia('(prefers-color-scheme: dark)');
const follow = () => host.classList.toggle('dark', system.matches);
follow();
system.addEventListener('change', follow);
start(host).catch((error) => {
  host.textContent = error.message;
});
