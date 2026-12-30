// PAN-7817: what the real Excel engine draws from a workbook that `prepareOffice` bounded. The preview once rewrote
// workbooks for each of these; a new version of the engine that needs that again fails here.
import { initWasm, openWorkbook, type DisplayList } from '@betteroffice/xlsx';
import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';

import { prepareOffice } from '../officeArchive';

const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const CALIBRI = '<sz val="11"/><name val="Calibri"/>';

/** A workbook with the given worksheets, each the XML inside `<worksheet>`. Cell style 1 is `format` with `font`. */
async function workbook(sheets: readonly string[], style: { font?: string; format?: string } = {}) {
  const zip = new JSZip();
  const relationship = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"/>`;
  const relationships = (content: string) =>
    `<Relationships xmlns="${PACKAGE}/relationships">${content}</Relationships>`;
  zip.file(
    '[Content_Types].xml',
    `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>${sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index}.xml" ContentType="${TYPE}.worksheet+xml"/>`).join('')}</Types>`,
  );
  zip.file('_rels/.rels', relationships(relationship('rId1', 'officeDocument', 'xl/workbook.xml')));
  zip.file(
    'xl/_rels/workbook.xml.rels',
    relationships(
      relationship('styles', 'styles', 'styles.xml') +
        sheets.map((_, index) => relationship(`s${index}`, 'worksheet', `worksheets/sheet${index}.xml`)).join(''),
    ),
  );
  zip.file(
    'xl/workbook.xml',
    `<workbook ${MAIN} xmlns:r="${OFFICE}"><sheets>${sheets.map((_, index) => `<sheet name="S${index}" sheetId="${index + 1}" r:id="s${index}"/>`).join('')}</sheets></workbook>`,
  );
  zip.file(
    'xl/styles.xml',
    `<styleSheet ${MAIN}>${style.format ? `<numFmts count="1">${style.format}</numFmts>` : ''}<fonts count="2"><font>${CALIBRI}</font><font>${style.font ?? ''}${CALIBRI}</font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="${style.format ? 5 : 0}" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/></cellXfs></styleSheet>`,
  );
  sheets.forEach((sheet, index) =>
    zip.file(`xl/worksheets/sheet${index}.xml`, `<worksheet ${MAIN}>${sheet}</worksheet>`),
  );
  return prepareOffice(await zip.generateAsync({ type: 'arraybuffer' }), 'xlsx');
}

const open = async (...input: Parameters<typeof workbook>) =>
  openWorkbook(new Uint8Array((await workbook(...input)).bytes));

const data = (cell = '<v>12.5</v>') => `<sheetData><row r="1"><c r="A1" s="1">${cell}</c></row></sheetData>`;

const draw = (book: Awaited<ReturnType<typeof open>>): DisplayList['commands'] =>
  book.displayList({ x: 0, y: 0, width: 400, height: 200 }).commands;

const texts = (book: Awaited<ReturnType<typeof open>>) =>
  draw(book).filter((command) => command.op === 'text');

describe('the Excel engine without help of ours', () => {
  beforeAll(async () => {
    await initWasm();
  });

  it('hides the gridlines of the sheet that hides them, and of no other', async () => {
    const book = await open([
      `<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>${data()}`,
      data(),
    ]);
    const lines = () => draw(book).filter((command) => command.op === 'line').length;
    expect(lines()).toBe(0);
    book.setActiveSheet(1);
    expect(lines()).toBeGreaterThan(0);
  });

  it('gives columns the default width of their sheet, and a column with a width its own', async () => {
    const book = await open([
      `<sheetFormatPr defaultColWidth="20" defaultRowHeight="15"/><cols><col min="2" max="2" width="10" customWidth="1"/></cols>${data()}`,
    ]);
    expect(book.cellRect(0, 0, 0).w).toBe(140);
    expect(book.cellRect(0, 0, 1).w).toBe(70);
  });

  it('uses the number format a workbook defines under the id of a built-in one', async () => {
    const book = await open([data()], {
      format: '<numFmt numFmtId="5" formatCode="0.000&quot; five&quot;"/>',
    });
    expect(texts(book)).toMatchObject([{ text: '12.500 five' }]);
  });

  it('draws a double underline as double and a named single one as single', async () => {
    const double = await open([data()], { font: '<u val="double"/>' });
    expect(texts(double)).toMatchObject([{ underlineStyle: 'double' }]);
    const single = await open([data()], { font: '<u val="single"/>' });
    expect(texts(single)).toMatchObject([{ underline: true }]);
    expect(texts(single)).not.toMatchObject([{ underlineStyle: 'double' }]);
  });
});

it('says that a workbook with a cell past column 1024 is cut', async () => {
  const cells = '<c r="AMJ1"><v>1</v></c><c r="AMK1"><v>2</v></c>';
  expect((await workbook([`<sheetData><row r="1">${cells}</row></sheetData>`])).truncated).toBe(true);
  expect((await workbook([`<sheetData><row r="1">${cells.slice(0, cells.indexOf('</c>') + 4)}</row></sheetData>`])).truncated).toBe(false);
});
