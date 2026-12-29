const ZipWriter = require('./zipWriter');

function xml(value) {
  return String(value === null || value === undefined ? '' : value)
    // Strip characters that are invalid in XML 1.0 (e.g. from pasted/binary
    // text): left in, they'd corrupt the workbook file outright.
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colRef(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sheetXml(rows) {
  const data = rows.map((row, r) => {
    const cells = row.map((value, c) => {
      if (value === null || value === undefined || value === '') return '';
      const style = r === 0 ? ' s="1"' : '';
      return `<c r="${colRef(c)}${r + 1}"${style} t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join('');
    return `<row r="${r + 1}">${cells}</row>`;
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + `<cols><col min="1" max="2" width="10" customWidth="1"/><col min="3" max="3" width="44" customWidth="1"/><col min="4" max="6" width="16" customWidth="1"/><col min="7" max="32" width="24" customWidth="1"/></cols>`
    + `<sheetData>${data}</sheetData></worksheet>`;
}

const CONTENT_TYPES_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';

const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<fonts count="2">'
  + '<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>'
  + '<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>'
  + '</fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="2">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
  + '</Relationships>';

const REL_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

class XlsxWriter {
  constructor() {
    this.sheets = [];
  }

  addSheet(name, rows) {
    let sheetName = String(name || 'Sheet').replace(/[\\/?*\[\]:]/g, '_').slice(0, 31) || 'Sheet';
    let unique = sheetName;
    let n = 2;
    while (this.sheets.some(s => s.name.toLowerCase() === unique.toLowerCase())) {
      const suffix = ` (${n++})`;
      unique = sheetName.slice(0, 31 - suffix.length) + suffix;
    }
    this.sheets.push({ name: unique, rows });
  }

  toBuffer() {
    const zip = new ZipWriter();
    let contentTypes = CONTENT_TYPES_HEAD;
    let workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
      + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>';
    let rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';

    this.sheets.forEach((sheet, i) => {
      const num = i + 1;
      workbook += `<sheet name="${xml(sheet.name)}" sheetId="${num}" r:id="rId${num}"/>`;
      rels += `<Relationship Id="rId${num}" Type="${REL_BASE}worksheet" Target="worksheets/sheet${num}.xml"/>`;
      contentTypes += `<Override PartName="/xl/worksheets/sheet${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
      zip.addFile(`xl/worksheets/sheet${num}.xml`, Buffer.from(sheetXml(sheet.rows), 'utf8'));
    });

    const styleRelId = this.sheets.length + 1;
    workbook += '</sheets></workbook>';
    rels += `<Relationship Id="rId${styleRelId}" Type="${REL_BASE}styles" Target="styles.xml"/>`;
    contentTypes += '</Types>';
    rels += '</Relationships>';

    zip.addFile('[Content_Types].xml', Buffer.from(contentTypes, 'utf8'));
    zip.addFile('_rels/.rels', Buffer.from(ROOT_RELS, 'utf8'));
    zip.addFile('xl/workbook.xml', Buffer.from(workbook, 'utf8'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(rels, 'utf8'));
    zip.addFile('xl/styles.xml', Buffer.from(STYLES, 'utf8'));
    return zip.toBuffer();
  }
}

module.exports = XlsxWriter;
