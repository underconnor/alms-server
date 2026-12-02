import test from 'node:test';
import assert from 'node:assert/strict';
import { SchoolError, SchoolHttpClient } from '@alms/ssu-api';
import { parseTimetableResponse, readSaintTimetable } from '../src/saint-timetable.js';

const main = 'ZCMW2102.ID_0001:VIW_MAIN.';
const term = 'ZCMW_PERIOD_RE.ID_D8FB9BECD84FD622F5EAED9E0BE35D27:VIW_MAIN.';
const message = '수강신청 자료가 없습니다.';
const period = `<input id="${term}PERYR" ct="CB" lsdata="{4:'2026'}"><input id="${term}PERID" ct="CB" lsdata="{4:'093'}">`;
const context = `<div id="${main}ROOTUIELEMENTCONTAINER" ct="SC">${period}<div id="${main}TABLE_LAYOUT_DATA.1" ct="GLC"></div></div>`;
const document = (html: string) => `<updates><full-update><content-update><![CDATA[${html}]]></content-update></full-update></updates>`;
const sample = `${context}<div>안내: ${message}</div>`;

test('the school no-registration response returns its selected winter term without a fake schedule', () => {
  assert.deepEqual(parseTimetableResponse(document(sample)), { selectedYear: 2026, selectedSemester: '093', entries: [] });
});

test('a missing, malformed or ambiguous grid cannot be passed off as an empty timetable', () => {
  for (const html of [context, `${context}<p>${message}</p>`, `${context}<div hidden>${message}</div>`, `${context}<script>text='${message}'</script>`,
    `${sample}<table id="${main}TABLE"></table>`, `${sample}<table ct="ST"></table>`,
    `${sample}<input type="password">`, sample.replace('093', '999'), sample.replace(period, period + period)]) {
    assert.throws(() => parseTimetableResponse(document(html)), {code: 'unexpected_response'});
  }
  assert.throws(() => parseTimetableResponse(document(sample).replace('</updates>', '<delta-update/></updates>')), {code: 'unexpected_response'});
});

test('the empty response still comes from the SDK scoped read-only renderer and requires SAP cookies', async () => {
  const endpoint = 'https://ecc.ssu.ac.kr/sap/bc/webdynpro/SAP/ZCMW2102';
  const form = `<form id="sap.client.SsrClient.form" action="${endpoint}?sap-contextid=synthetic">
    <input id="sap-wd-secure-id" value="synthetic"><input id="sap-charset" value="utf-8">
    <input id="fesrAppName" value="ZCMW2102"><input id="fesrUseBeacon" value="false">
    <div id="WD01"></div><div id="WD02"></div><div id="_loadingPlaceholder_"></div></form>`;
  const calls: Array<[string, string]> = [];
  const client = new SchoolHttpClient(undefined, async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    assert.equal(url.origin + url.pathname, endpoint);
    calls.push([method, url.search]);
    return new Response(method === 'POST' ? document(sample) : form);
  });
  await assert.rejects(readSaintTimetable(client), error => error instanceof SchoolError && error.code === 'authentication_required');
  assert.deepEqual(calls, []);
  await client.jar.setCookie('MYSAPSSO2=synthetic; Secure; Path=/', endpoint);
  assert.equal((await readSaintTimetable(client)).selectedSemester, '093');
  assert.deepEqual(calls, [['GET', '?sap-wd-stableids=X'], ['POST', '?sap-contextid=synthetic']]);
});
