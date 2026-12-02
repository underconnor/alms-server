import { load } from 'cheerio';
import { parseSaintTimetableForm, parseSaintTimetableUpdate, SchoolError, type SaintTimetable, type SchoolHttpClient } from '@alms/ssu-api';

const timetableUrl = 'https://ecc.ssu.ac.kr/sap/bc/webdynpro/SAP/ZCMW2102?sap-wd-stableids=X';
const period = 'ZCMW_PERIOD_RE.ID_D8FB9BECD84FD622F5EAED9E0BE35D27:VIW_MAIN.';
const main = 'ZCMW2102.ID_0001:VIW_MAIN.';
const noRegistration = '수강신청 자료가 없습니다.';

/** Only accept the school’s known no-registration screen, not a missing or broken grid. */
function emptySchoolTerm(xml: string): SaintTimetable | null {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const $ = load(xml, { xml: true });
  const roots = $.root().children(), content = $('updates > full-update > content-update');
  if (roots.length !== 1 || roots[0]?.tagName !== 'updates' || $('updates > full-update').length !== 1
    || $('delta-update').length || content.length !== 1 || content.children().length !== 0) return null;
  const html = load(content.text());
  if (html(`[id="${main}ROOTUIELEMENTCONTAINER"][ct="SC"]`).length !== 1
    || html(`[id="${main}TABLE_LAYOUT_DATA.1"][ct="GLC"]`).length !== 1
    || html(`[id="${main}TABLE"], [ct="ST"], tr[rt="2"], input[type="password"]`).length) return null;
  const selected = (key: string) => {
    const control = html(`[id="${period + key}"][ct="CB"]`);
    const values = Array.from((control.attr('lsdata') ?? '').matchAll(/(?:^|[,{])\s*4:\s*'([^']*)'/g));
    return control.length === 1 && values.length === 1 ? values[0]![1]! : '';
  };
  const year = selected('PERYR'), semester = selected('PERID');
  if (!/^20\d{2}$/.test(year) || !['090', '091', '092', '093'].includes(semester)) return null;
  const visibleMessage = html('div').toArray().some(element => {
    if (html(element).closest('script,style,noscript,template,[hidden],[aria-hidden="true"]').length) return false;
    const direct = element.children.filter(node => node.type === 'text').map(node => node.data).join(' ').replace(/\s+/g, ' ').trim();
    return direct.includes(noRegistration);
  });
  return visibleMessage ? { selectedYear: Number(year), selectedSemester: semester as SaintTimetable['selectedSemester'], entries: [] } : null;
}

export function parseTimetableResponse(body: string): SaintTimetable {
  try { return parseSaintTimetableUpdate(body); }
  catch (error) {
    if (!(error instanceof SchoolError) || error.code !== 'unexpected_response') throw error;
    const empty = emptySchoolTerm(body);
    if (!empty) throw error;
    return empty;
  }
}

// Same SDK form validation, cookie and read-only renderer protocol as SaintTimetableClient.
export async function readSaintTimetable(http: SchoolHttpClient): Promise<SaintTimetable> {
  const cookies = await http.jar.getCookies(timetableUrl);
  if (!cookies.some(cookie => cookie.key === 'MYSAPSSO2' && cookie.value)) throw new SchoolError('authentication_required');
  const initial = await http.get(timetableUrl);
  const response = await http.initializeSaintTimetable(parseSaintTimetableForm(initial.body));
  return parseTimetableResponse(response.body);
}
