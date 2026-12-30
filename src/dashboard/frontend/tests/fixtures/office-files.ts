/**
 * PAN-7817: the office files of the two specs that open them in a real browser, made here with
 * `jszip` so no binary file is in the repository, and the way to open one from the file tree.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import JSZip from 'jszip';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';

const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const SHEET_DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const SLIDES = 'http://schemas.openxmlformats.org/presentationml/2006/main';

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml';

/** The parts of a file by path: the XML and, for a part of its own content type, that type. */
type Parts = Record<string, { xml: string; type?: string }>;

const relationships = (targets: readonly { id: string; type: string; target: string }[]) =>
  `<Relationships xmlns="${PACKAGE}/relationships">${targets
    .map(({ id, type, target }) => `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"/>`)
    .join('')}</Relationships>`;

async function officeFile(root: string, parts: Parts): Promise<Buffer> {
  const zip = new JSZip();
  const overrides = Object.entries(parts)
    .flatMap(([name, { type }]) => (type ? [`<Override PartName="/${name}" ContentType="${type}+xml"/>`] : []))
    .join('');
  zip.file(
    '[Content_Types].xml',
    `${DECLARATION}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides}</Types>`,
  );
  zip.file('_rels/.rels', DECLARATION + relationships([{ id: 'rId1', type: 'officeDocument', target: root }]));
  for (const [name, { xml }] of Object.entries(parts)) zip.file(name, DECLARATION + xml);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// --- Word ---

const run = (text: string, properties = '') =>
  `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const paragraph = (content: string, properties = '') =>
  `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}${content}</w:p>`;

const WORD_STYLES = `<w:styles xmlns:w="${WORD}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${[
  ['Heading1', 'heading 1', 32],
  ['Heading2', 'heading 2', 26],
]
  .map(
    ([id, name, size], level) =>
      `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="${level}"/></w:pPr><w:rPr><w:rFonts w:ascii="Calibri Light" w:hAnsi="Calibri Light"/><w:color w:val="2F5496"/><w:sz w:val="${size}"/></w:rPr></w:style>`,
  )
  .join('')}</w:styles>`;

function wordFile(body: string, section = '', extra: readonly { id: string; type: string; target: string }[] = []) {
  return officeFile('word/document.xml', {
    'word/document.xml': {
      type: `${WORD_TYPE}.document.main`,
      xml: `<w:document xmlns:w="${WORD}" xmlns:r="${OFFICE}" xmlns:m="${MATH}"><w:body>${body}<w:sectPr>${section.includes('headerReference') ? section : ''}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${section.includes('headerReference') ? '' : section}</w:sectPr></w:body></w:document>`,
    },
    'word/styles.xml': { type: `${WORD_TYPE}.styles`, xml: WORD_STYLES },
    'word/_rels/document.xml.rels': {
      xml: relationships([{ id: 'rId1', type: 'styles', target: 'styles.xml' }, ...extra]),
    },
  });
}

const heading = (text: string, level = 1) => paragraph(run(text), `<w:pStyle w:val="Heading${level}"/>`);

const PROSE =
  'The quarterly report collects the figures of every region, compares them with the plan and names the reasons for each larger difference, so that a reader can follow the decision without the source tables.';

function wordText() {
  const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`)
    .join('');
  const row = (cells: readonly string[], head = false) =>
    `<w:tr>${cells
      .map(
        (cell) =>
          `<w:tc><w:tcPr><w:tcW w:w="3120" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>' : ''}</w:tcPr>${paragraph(run(cell, head ? '<w:b/>' : ''))}</w:tc>`,
      )
      .join('')}</w:tr>`;
  const table = `<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/><w:tblBorders>${border}</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3120"/><w:gridCol w:w="3120"/><w:gridCol w:w="3120"/></w:tblGrid>${row(['Region', 'Plan', 'Result'], true)}${row(['North', '1,200', '1,340'])}${row(['South', '980', '915'])}</w:tbl>`;
  const m = (text: string) => `<m:r><m:t>${text}</m:t></m:r>`;
  const equation = `<m:oMathPara><m:oMath>${m('x=')}<m:f><m:num>${m('-b±')}<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e><m:sSup><m:e>${m('b')}</m:e><m:sup>${m('2')}</m:sup></m:sSup>${m('-4ac')}</m:e></m:rad></m:num><m:den>${m('2a')}</m:den></m:f></m:oMath></m:oMathPara>`;
  return wordFile(
    [
      heading('Quarterly report'),
      paragraph(run(PROSE)),
      heading('Regions', 2),
      table,
      heading('Formula', 2),
      paragraph(equation),
      paragraph(
        run('Text can be ') + run('bold', '<w:b/>') + run(', ') + run('italic', '<w:i/>') + run(' or ') +
          run('underlined', '<w:u w:val="single"/>') + run('.'),
      ),
    ].join(''),
  );
}

const asian = (text: string, font: string, language: string) =>
  paragraph(run(text, `<w:rFonts w:eastAsia="${font}" w:hint="eastAsia"/><w:lang w:eastAsia="${language}"/>`));

const wordAsian = () =>
  wordFile(
    [
      heading('Chinese, Japanese and Korean'),
      asian('简体中文：季度报告汇总了各地区的数据，并与计划进行比较。', 'SimSun', 'zh-CN'),
      asian('繁體中文：季度報告彙總了各地區的數據，並與計劃進行比較。', 'PMingLiU', 'zh-TW'),
      asian('日本語：四半期報告書は各地域の数値をまとめ、計画と比較します。', 'MS Mincho', 'ja-JP'),
      asian('한국어: 분기 보고서는 각 지역의 수치를 모아 계획과 비교합니다.', 'Malgun Gothic', 'ko-KR'),
    ].join(''),
  );

const wordScripts = () =>
  wordFile(
    [
      heading('Arabic, Hebrew, Thai and Hindi'),
      paragraph(
        run('يجمع التقرير الفصلي أرقام كل منطقة ويقارنها بالخطة.', '<w:rFonts w:cs="Arial"/><w:rtl/><w:lang w:bidi="ar-SA"/>'),
        '<w:bidi/>',
      ),
      paragraph(
        run('הדוח הרבעוני מרכז את נתוני כל אזור ומשווה אותם לתוכנית.', '<w:rFonts w:cs="Arial"/><w:rtl/><w:lang w:bidi="he-IL"/>'),
        '<w:bidi/>',
      ),
      paragraph(run('รายงานประจำไตรมาสรวบรวมตัวเลขของทุกภูมิภาคและเปรียบเทียบกับแผน', '<w:rFonts w:cs="Cordia New"/><w:lang w:bidi="th-TH"/>')),
      paragraph(run('त्रैमासिक रिपोर्ट हर क्षेत्र के आँकड़े जुटाती है और योजना से तुलना करती है।', '<w:rFonts w:cs="Mangal"/><w:lang w:bidi="hi-IN"/>')),
    ].join(''),
  );

/** The word that every line of the first or of the second column holds. */
export const COLUMN_WORDS = { first: 'alpha', second: 'omega' } as const;

/** Two justified columns of equal width with half an inch between them, on a letter page. */
function wordColumns() {
  const text = (word: string) => Array.from({ length: 60 }, (_, index) => (index % 2 ? word : `${word} of`)).join(' ');
  const justified = (word: string, before = '') => paragraph(before + run(text(word)), '<w:jc w:val="both"/>');
  return wordFile(
    [
      justified(COLUMN_WORDS.first),
      justified(COLUMN_WORDS.first),
      justified(COLUMN_WORDS.second, '<w:r><w:br w:type="column"/></w:r>'),
      justified(COLUMN_WORDS.second),
    ].join(''),
    '<w:cols w:num="2" w:space="720"/>',
  );
}

const wordMissingHeader = () =>
  wordFile(paragraph(run('The header of this file is missing.')), '<w:headerReference w:type="default" r:id="rId2"/>', [
    { id: 'rId2', type: 'header', target: 'header1.xml' },
  ]);

// --- Excel ---

/** A cell with text, or with a number, in the style of that index. */
const cell = (ref: string, value: string | number, style = 0) =>
  typeof value === 'number'
    ? `<c r="${ref}" s="${style}"><v>${value}</v></c>`
    : `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`;
const rows = (lines: readonly (readonly string[])[]) =>
  lines.map((cells, index) => `<row r="${index + 1}">${cells.join('')}</row>`).join('');

const PLAIN_FONT = '<font><sz val="11"/><name val="Calibri"/></font>';
const NO_FILLS = '<fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>';
const NO_BORDER = '<border><left/><right/><top/><bottom/><diagonal/></border>';

function styles(options: { fonts?: string; fills?: string; borders?: string; formats?: string; dxfs?: string } = {}) {
  return `<styleSheet xmlns="${SHEET}"><fonts>${options.fonts ?? PLAIN_FONT}</fonts><fills>${NO_FILLS}${options.fills ?? ''}</fills><borders>${NO_BORDER}${options.borders ?? ''}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${options.formats ?? ''}</cellXfs>${options.dxfs ? `<dxfs count="1">${options.dxfs}</dxfs>` : ''}</styleSheet>`;
}

function workbookFile(sheet: string, stylesheet: string, extra: Parts = {}) {
  return officeFile('xl/workbook.xml', {
    'xl/workbook.xml': {
      type: `${SHEET_TYPE}.sheet.main`,
      xml: `<workbook xmlns="${SHEET}" xmlns:r="${OFFICE}"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    'xl/_rels/workbook.xml.rels': {
      xml: relationships([
        { id: 'rId1', type: 'worksheet', target: 'worksheets/sheet1.xml' },
        { id: 'rId2', type: 'styles', target: 'styles.xml' },
      ]),
    },
    'xl/worksheets/sheet1.xml': {
      type: `${SHEET_TYPE}.worksheet`,
      xml: `<worksheet xmlns="${SHEET}" xmlns:r="${OFFICE}">${sheet}</worksheet>`,
    },
    'xl/styles.xml': { type: `${SHEET_TYPE}.styles`, xml: stylesheet },
    ...extra,
  });
}

function sheetStyles() {
  const thin = ['left', 'right', 'top', 'bottom'].map((side) => `<${side} style="thin"><color rgb="FF1F3864"/></${side}>`).join('');
  return workbookFile(
    `<sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews><cols><col min="1" max="1" width="24" customWidth="1"/><col min="2" max="3" width="14" customWidth="1"/></cols><sheetData>${rows([
      [cell('A1', 'Region', 1), cell('B1', 'Plan', 1), cell('C1', 'Result', 1)],
      [cell('A2', 'North', 2), cell('B2', 1200, 2), cell('C2', 1340, 2)],
      [cell('A3', 'South', 2), cell('B3', 980, 2), cell('C3', 915, 2)],
      [cell('A4', 'Total', 3), cell('B4', 2180, 3), cell('C4', 2255, 3)],
      [cell('A5', 'Single underline', 4)],
      [cell('A6', '简体中文 季度报告')],
      [cell('A7', '日本語 四半期報告書')],
      [cell('A8', '한국어 분기 보고서')],
    ])}</sheetData><conditionalFormatting sqref="C2:C3"><cfRule type="cellIs" dxfId="0" priority="1" operator="lessThan"><formula>1000</formula></cfRule></conditionalFormatting>`,
    styles({
      fonts: `${PLAIN_FONT}<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><u val="double"/><sz val="11"/><name val="Calibri"/></font><font><u val="single"/><sz val="11"/><name val="Calibri"/></font>`,
      fills:
        '<fill><patternFill patternType="solid"><fgColor rgb="FF2F5496"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/></patternFill></fill>',
      borders: `<border>${thin}<diagonal/></border>`,
      formats:
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="3" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
      dxfs: '<dxf><font><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>',
    }),
  );
}

function sheetChart() {
  const regions = ['North', 'South', 'East', 'West'];
  const results = [1340, 915, 1105, 760];
  const points = (values: readonly (string | number)[]) =>
    `<c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join('')}`;
  const axis = (kind: 'cat' | 'val', id: number, cross: number) =>
    `<c:${kind}Ax><c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${kind === 'cat' ? 'b' : 'l'}"/>${kind === 'val' ? '<c:majorGridlines/>' : ''}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cross}"/><c:crosses val="autoZero"/></c:${kind}Ax>`;
  const chart = `<c:chartSpace xmlns:c="${CHART}" xmlns:a="${DRAWING}" xmlns:r="${OFFICE}"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="1400"/><a:t>Result by region</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Report!$B$1</c:f><c:strCache>${points(['Result'])}</c:strCache></c:strRef></c:tx><c:spPr><a:solidFill><a:srgbClr val="2F5496"/></a:solidFill></c:spPr><c:cat><c:strRef><c:f>Report!$A$2:$A$5</c:f><c:strCache>${points(regions)}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Report!$B$2:$B$5</c:f><c:numCache><c:formatCode>General</c:formatCode>${points(results)}</c:numCache></c:numRef></c:val></c:ser><c:gapWidth val="80"/><c:axId val="101"/><c:axId val="102"/></c:barChart>${axis('cat', 101, 102)}${axis('val', 102, 101)}</c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
  const corner = (name: string, column: number, row: number) =>
    `<xdr:${name}><xdr:col>${column}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`;
  const drawing = `<xdr:wsDr xmlns:xdr="${SHEET_DRAWING}" xmlns:a="${DRAWING}"><xdr:twoCellAnchor>${corner('from', 0, 6)}${corner('to', 6, 22)}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${CHART}"><c:chart xmlns:c="${CHART}" xmlns:r="${OFFICE}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`;
  return workbookFile(
    `<sheetData>${rows([
      [cell('A1', 'Region'), cell('B1', 'Result')],
      ...regions.map((region, index) => [cell(`A${index + 2}`, region), cell(`B${index + 2}`, results[index]!)]),
    ])}</sheetData><drawing r:id="rId1"/>`,
    styles(),
    {
      'xl/worksheets/_rels/sheet1.xml.rels': {
        xml: relationships([{ id: 'rId1', type: 'drawing', target: '../drawings/drawing1.xml' }]),
      },
      'xl/drawings/drawing1.xml': { type: 'application/vnd.openxmlformats-officedocument.drawing', xml: drawing },
      'xl/drawings/_rels/drawing1.xml.rels': {
        xml: relationships([{ id: 'rId1', type: 'chart', target: '../charts/chart1.xml' }]),
      },
      'xl/charts/chart1.xml': { type: 'application/vnd.openxmlformats-officedocument.drawingml.chart', xml: chart },
    },
  );
}

/** The first font is the standard font of a workbook, and column widths count its digits. */
const sheetVerdana = () =>
  workbookFile(
    `<sheetData>${rows([1, 2, 3, 4].map((row) => ['A', 'B', 'C'].map((column) => cell(`${column}${row}`, `${column}${row}`))))}</sheetData>`,
    styles({ fonts: '<font><sz val="16"/><name val="Verdana"/></font>' }),
  );

// --- PowerPoint ---

function deck() {
  const box = (id: number, top: number, height: number, size: number, text: string, language: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="838200" y="${top}"/><a:ext cx="10515600" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:p><a:r><a:rPr lang="${language}" sz="${size}"><a:solidFill><a:srgbClr val="1F3864"/></a:solidFill><a:latin typeface="Calibri"/></a:rPr><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const slide = `<p:sld xmlns:p="${SLIDES}" xmlns:a="${DRAWING}" xmlns:r="${OFFICE}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${[
    box(2, 685800, 914400, 4400, 'Quarterly report', 'en-US'),
    box(3, 1905000, 685800, 2400, 'Every region against the plan', 'en-US'),
    box(4, 2819400, 685800, 2400, '简体中文 季度报告', 'zh-CN'),
    box(5, 3733800, 685800, 2400, '日本語 四半期報告書', 'ja-JP'),
    box(6, 4648200, 685800, 2400, '한국어 분기 보고서', 'ko-KR'),
  ].join('')}</p:spTree></p:cSld></p:sld>`;
  return officeFile('ppt/presentation.xml', {
    'ppt/presentation.xml': {
      type: `${SLIDE_TYPE}.presentation.main`,
      xml: `<p:presentation xmlns:p="${SLIDES}" xmlns:a="${DRAWING}" xmlns:r="${OFFICE}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    },
    'ppt/_rels/presentation.xml.rels': {
      xml: relationships([{ id: 'rId1', type: 'slide', target: 'slides/slide1.xml' }]),
    },
    'ppt/slides/slide1.xml': { type: `${SLIDE_TYPE}.slide`, xml: slide },
  });
}

const OFFICE_FILES = {
  'word-text.docx': wordText,
  'word-asian.docx': wordAsian,
  'word-scripts.docx': wordScripts,
  'word-columns.docx': wordColumns,
  'word-missing-header.docx': wordMissingHeader,
  'sheet-styles.xlsx': sheetStyles,
  'sheet-chart.xlsx': sheetChart,
  'sheet-verdana.xlsx': sheetVerdana,
  'deck.pptx': deck,
} as const;

export type OfficeFile = keyof typeof OFFICE_FILES;

// --- The dashboard that shows them ---

const DECK = 'uat';
const FOLDER = 'office';

/** An isolated dashboard with one project whose workspace `feature-uat-1` holds the files. */
export async function startOfficeDashboard(): Promise<IsolatedDashboard> {
  const home = mkdtempSync(path.join(tmpdir(), 'overdeck-e2e-home-'));
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'pan-7817-uat-repo-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'uat');
  git('config', 'user.email', 'uat@example.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, '.gitignore'), 'workspaces/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('worktree', 'add', '-q', '-b', 'feature/uat-1', 'workspaces/feature-uat-1');
  const folder = path.join(repo, 'workspaces', 'feature-uat-1', FOLDER);
  mkdirSync(folder);
  for (const [name, make] of Object.entries(OFFICE_FILES)) writeFileSync(path.join(folder, name), await make());
  writeFileSync(
    path.join(home, 'projects.yaml'),
    `projects:\n  ${DECK}:\n    name: ${DECK}\n    path: ${repo}\n    issue_prefix: UAT\n`,
  );
  const dashboard = await startIsolatedDashboard({ home });
  return {
    ...dashboard,
    stop: async (options) => {
      await dashboard.stop(options);
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

/** Opens a file from the tree of the Files tab, as a reader does, and gives it the whole width. */
export async function openOfficeFile(page: Page, dashboard: IsolatedDashboard, name: OfficeFile): Promise<void> {
  await page.addInitScript((deck) => {
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem(
      `pan-panes:${deck}`,
      JSON.stringify([
        { paneId: 'home', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        { paneId: 'files-uat', paneType: 'files', label: 'Files', createdAt: 2, explorerRootId: 'issue:UAT-1' },
      ]),
    );
    localStorage.setItem(`pan-active-pane:${deck}`, 'files-uat');
  }, DECK);
  await page.goto(`${dashboard.baseUrl}/command-deck/${DECK}`, { waitUntil: 'domcontentloaded' });
  const item = (text: string) => page.getByRole('treeitem').filter({ hasText: text }).first();
  await item(FOLDER).click();
  await item(name).dblclick();
  await page.getByRole('button', { name: 'Make this the only pane' }).last().click();
  // On a phone the panel closes by itself when a file opens.
  const hide = page.getByRole('button', { name: 'Hide panel' });
  if (await hide.isVisible()) await hide.click();
}
