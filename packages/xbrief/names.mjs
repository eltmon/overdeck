// Cheap checks a host can run before it loads the document model.
const NAMED = /(^|[./\\-])[xv]brief\.json$/i;
/** True when a file name alone says the file is an xBRIEF document. */
export const isXbriefName = (name) => NAMED.test(name);
/** False when neither the name nor the text can make the file an xBRIEF document. */
export const mayBeXbrief = (name, text) =>
  isXbriefName(name) || (/\.json$/i.test(name) && /"[xv]BRIEFInfo"/.test(text));
