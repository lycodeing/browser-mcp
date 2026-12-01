// 独立评审（REQUEST_CHANGES）修复项的回归测试：C1-C3、I2/I4/I7、M1/M6。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactText, buildContract, buildReplayPlan, createNetworkStore, formatList, formatDetail, safeUrl, buildResearchReport,
} from '../lib/network.js';

test('C1: 大段无分隔文本的脱敏在毫秒级完成，不再平方级回溯', () => {
  const letters = 'A'.repeat(80000);
  const unclosed = '"'.repeat(1) + 'x'.repeat(200000);
  const t0 = Date.now();
  redactText(letters);
  redactText(unclosed);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `redactText 耗时 ${elapsed}ms，应远低于 2s`);
});

test('C1: 锚定后的键值正则仍正确遮蔽秘密且保留普通值', () => {
  const out = redactText('userId=u&access_token=abc next=ok?password=pword');
  assert.ok(out.includes('userId=u'));
  assert.ok(out.includes('next=ok'));
  for (const secret of ['abc', 'pword']) assert.ok(!out.includes(secret));
});

test('C2: URL query 的票据/会话/验证码类键与 hash 中的 token 均被遮蔽', () => {
  const contract = buildContract({
    seq: 1, method: 'GET',
    url: 'https://x.test/cb?ticket=ST-abc&code=OAUTHCODE&sessionId=SID&verifyCode=112233&smsCode=445566&jwt=J&auth=A&signature=S#access_token=HASHTOKEN',
  }, {});
  for (const secret of ['ST-abc', 'OAUTHCODE', 'SID', '112233', '445566', 'HASHTOKEN']) {
    assert.ok(!contract.url.includes(secret), `URL 不应泄漏: ${secret}`);
  }
  assert.ok(contract.url.includes('x.test/cb'));
});

test('C2: 表单值内嵌的编码 JSON/键值秘密递归脱敏', () => {
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, {
    requestBody: 'payload=%7B%22password%22%3A%22SECRET%22%7D&data=token%3DNESTED&name=device',
  });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('SECRET'));
  assert.ok(!text.includes('NESTED'));
  assert.ok(text.includes('device'));
});

test('C2: multipart 正文中敏感字段的值段被遮蔽', () => {
  const body = '--BOUND\r\nContent-Disposition: form-data; name="password"\r\n\r\nMPBODYSECRET\r\n--BOUND\r\nContent-Disposition: form-data; name="device"\r\n\r\nphone-1\r\n--BOUND--';
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: body });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('MPBODYSECRET'));
  assert.ok(text.includes('phone-1'));
});

test('C2: 裸 JWT 与 Bearer 值按形态遮蔽，无引号键 JSON 与带空格等号也命中', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigvalue';
  const out = redactText(`failed: invalid token ${jwt} Authorization: Bearer abc.def.ghi {token: UNQUOTED} password = spaced`);
  assert.ok(!out.includes(jwt));
  assert.ok(!out.includes('abc.def.ghi'));
  assert.ok(!out.includes('UNQUOTED'));
  assert.ok(!out.includes('spaced'));
});

test('C3: 重放实际发送的头不含认证类头，dry-run 明示将携带的已脱敏头', () => {
  const entry = {
    method: 'POST', url: 'https://x.test/api',
    requestHeaders: { 'x-api-key': 'KEY', cftk: 'CSRF', 'set-cookie': 'a=b', 'content-type': 'application/json', accept: '*/*' },
  };
  const executed = buildReplayPlan({ entry, pageUrl: 'https://x.test/', dryRun: false, allowWrite: true });
  assert.equal(executed.headers['x-api-key'], undefined);
  assert.equal(executed.headers.cftk, undefined);
  assert.equal(executed.headers['set-cookie'], undefined);
  assert.equal(executed.headers.accept, '*/*');
  const preview = buildReplayPlan({ entry, pageUrl: 'https://x.test/' });
  assert.deepEqual(preview.maskedHeadersSent.sort(), ['cftk', 'set-cookie', 'x-api-key']);
});

test('I2: finishedOnly 查询让已完成请求不被后续 pending 挤出窗口', () => {
  const store = createNetworkStore();
  store.onRequest({ requestId: 'done', request: { url: 'https://x.test/api/target', method: 'POST' } });
  store.onFinished({ requestId: 'done' });
  for (let i = 0; i < 150; i++) {
    store.onRequest({ requestId: `p${i}`, request: { url: 'https://x.test/api/target', method: 'POST' } });
  }
  const windowed = store.query({ urlPattern: '/api/target', limit: 100 });
  assert.ok(!windowed.items.some(e => e.requestId === 'done'));
  const finished = store.query({ urlPattern: '/api/target', limit: 100, finishedOnly: true });
  assert.equal(finished.items.length, 1);
  assert.equal(finished.items[0].requestId, 'done');
});

test('I4: overrides 不能借继承键注入原本不存在的字段', () => {
  for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'prototype']) {
    assert.throws(() => buildReplayPlan({
      entry: { method: 'POST', url: 'https://x.test/api', requestHeaders: { 'content-type': 'application/json' } },
      requestBody: '{"name":"a"}', pageUrl: 'https://x.test/', allowWrite: true, dryRun: false,
      overrides: { [key]: 'evil' },
    }), /not allowed|no field/);
  }
});

test('I4: 表单重复键 toString 不再因继承键产生失真结构', () => {
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, {
    requestBody: 'toString=a&toString=b',
  });
  assert.deepEqual(contract.request.params.toString, ['a', 'b']);
});

test('I7: 录制 note、failed.errorText 与 bodyError 输出前脱敏', () => {
  const contract = buildContract({
    seq: 1, method: 'GET', url: 'https://x.test/',
    failed: { errorText: 'net::ERR_FAILED token=FAILSECRET' },
  }, { responseBodyError: 'body gone password=ERRSECRET' });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('FAILSECRET'));
  assert.ok(!text.includes('ERRSECRET'));
});

test('M1: network_list/network_detail 的 URL 与新工具同口径脱敏', () => {
  const entry = {
    seq: 1, method: 'GET', url: 'https://x.test/a?password=LISTSECRET&ticket=T', type: 'XHR',
    status: 200, statusText: 'OK', requestHeaders: {}, responseHeaders: {},
  };
  const list = formatList([entry], { total: 1 });
  const detail = formatDetail(entry, {});
  assert.ok(!list.includes('LISTSECRET'));
  assert.ok(!detail.includes('LISTSECRET'));
  assert.ok(!list.includes('ticket=T'));
});

test('M6: 库级 buildReplayPlan 自行规范化布尔字符串，fail-safe 方向不变', () => {
  const entry = { method: 'POST', url: 'https://x.test/api' };
  assert.throws(() => buildReplayPlan({ entry, pageUrl: 'https://x.test/', dryRun: 'false' }), /allowWrite/);
  const plan = buildReplayPlan({ entry, pageUrl: 'https://x.test/', dryRun: 'false', allowWrite: 'true' });
  assert.equal(plan.dryRun, false);
  assert.equal(plan.allowWrite, true);
  const guarded = buildReplayPlan({ entry, pageUrl: 'https://x.test/', allowWrite: 'yes' });
  assert.equal(guarded.allowWrite, false);
});
test('N1: 引号 JSON 键路径的 code 与内嵌字符串中的 code 均被遮蔽', () => {
  assert.ok(!redactText('{"code":"OAUTHX"}').includes('OAUTHX'));
  const contract = buildContract({ seq: 1, method: 'GET', url: 'https://x.test/' }, {
    responseBody: '{"msg":"{\\"code\\":\\"NESTEDX\\"}"}',
  });
  assert.ok(!JSON.stringify(contract).includes('NESTEDX'));
  // 非法 JSON 退化文本路径同样命中
  assert.ok(!redactText('{"code":"TRAILX",}').includes('TRAILX'));
});

test('N3: 普通头值中的 Bearer/键值秘密按形态遮蔽', () => {
  const contract = buildContract({
    seq: 1, method: 'GET', url: 'https://x.test/',
    requestHeaders: { 'x-trace': 'Bearer abc.def.ghi', 'x-err': 'password=PSECRET', accept: '*/*' },
  }, {});
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('abc.def.ghi'));
  assert.ok(!text.includes('PSECRET'));
  assert.ok(text.includes('*/*'));
});

test('N4: auth/pin 子串不再误杀 author/shipping/spinner 等高频业务参数', () => {
  const out = redactText('author=Tolkien&shipping=express&spinner=true&authorization=SECRET');
  assert.ok(out.includes('Tolkien'));
  assert.ok(out.includes('express'));
  assert.ok(out.includes('true'));
  assert.ok(!out.includes('SECRET'));
});

test('N5: multipart 单引号 name 与截断末段也遮蔽敏感值', () => {
  const body = "--B\r\nContent-Disposition: form-data; name='password'\r\n\r\nSQSECRET\r\n--B\r\nContent-Disposition: form-data; name=\"device\"\r\n\r\nphone-1";
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: body });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('SQSECRET'));
  assert.ok(text.includes('phone-1'));
});

test('N9: hash 中百分号编码的敏感键被解码后判定', () => {
  const contract = buildContract({ seq: 1, method: 'GET', url: 'https://x.test/cb#%74oken=ENCSECRET' }, {});
  assert.ok(!contract.url.includes('ENCSECRET'));
});

test('R1: camelCase 复合秘密键 pinCode/authCode 在文本、URL、JSON 路径均遮蔽', () => {
  assert.ok(!redactText('pinCode=SECRET123').includes('SECRET123'));
  assert.ok(!safeUrl('https://x.test/cb?authCode=SECRETAUTH').includes('SECRETAUTH'));
  const contract = buildContract({ seq: 1, method: 'GET', url: 'https://x.test/' }, {
    responseBody: '{"pinCode":"SECRET789"}',
  });
  assert.ok(!JSON.stringify(contract).includes('SECRET789'));
});

test('R2: 恶意 multipart 头堆叠正文在毫秒级完成，不卡死脱敏', () => {
  const malicious = '--B\r\n' + 'Content-Disposition: form-data; name="x"\r\n'.repeat(20000);
  const t0 = Date.now();
  buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: malicious });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `multipart 脱敏耗时 ${elapsed}ms，应远低于 2s`);
});

test('M1: 纯单引号 multipart 也进入分段遮蔽分支', () => {
  const body = "--B\r\nContent-Disposition: form-data; name='password'\r\n\r\nSQONLY\r\n--B--";
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: body });
  assert.ok(!JSON.stringify(contract).includes('SQONLY'));
});

test('M2: 非法 JSON 退化路径的转义嵌套 code 也遮蔽', () => {
  const out = redactText('{"msg":"{\\"code\\":\\"NX5\\"}",}');
  assert.ok(!out.includes('NX5'));
});

test('N-R2a: 敏感段塞 9+ 行任意头仍遮蔽值，超限不成为绕过', () => {
  const body = '--B\r\nContent-Disposition: form-data; name="password"\r\n'
    + 'X-J: 1\r\n'.repeat(9) + '\r\nNINEHEADERSECRET\r\n--B--';
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: body });
  assert.ok(!JSON.stringify(contract).includes('NINEHEADERSECRET'));
});

test('N-R2b: 真实文件上传段 name+filename 形态的敏感值被遮蔽', () => {
  const body = '--B\r\nContent-Disposition: form-data; name="password"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\nFILESECRET\r\n--B--';
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: body });
  assert.ok(!JSON.stringify(contract).includes('FILESECRET'));
});

test('N-R2 性能: 64 头上限内恶意堆叠仍毫秒级，正常多段不受影响', () => {
  const malicious = '--B\r\n' + 'Content-Disposition: form-data; name="x"\r\n'.repeat(20000);
  const t0 = Date.now();
  buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, { requestBody: malicious });
  assert.ok(Date.now() - t0 < 2000);
});

test('N-M-a: auth.*code 词边界化后 shoppingCode/authorCodeReview 不再误杀，authCode 仍遮蔽', () => {
  const out = redactText('shoppingCode=SHOP&authorCodeReview=REVIEW&authCode=SECRET');
  assert.ok(out.includes('SHOP'));
  assert.ok(out.includes('REVIEW'));
  assert.ok(!out.includes('SECRET'));
});

test('N-R2c: 普通字符串值内嵌 multipart（服务端回显）也按段遮蔽', () => {
  const echoed = '------WebKitFormBoundaryX\r\nContent-Disposition: form-data; name="password"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\nECHOSECRET\r\n------WebKitFormBoundaryX\r\nContent-Disposition: form-data; name="device"\r\n\r\nphone-1\r\n------WebKitFormBoundaryX--';
  const contract = buildContract({ seq: 1, method: 'POST', url: 'https://x.test/' }, {
    responseBody: JSON.stringify({ received: echoed }),
  });
  const text = JSON.stringify(contract);
  assert.ok(!text.includes('ECHOSECRET'));
  assert.ok(text.includes('phone-1'));
});

test('N-R5a: JSON 包装与同行前缀的内嵌 multipart 经 redactText 也遮蔽', () => {
  const mp = '--B\r\nContent-Disposition: form-data; name="password"\r\n\r\nPREFIXSECRET\r\n--B--';
  assert.ok(!redactText(JSON.stringify({ received: mp })).includes('PREFIXSECRET'));
  assert.ok(!redactText('received: ' + mp).includes('PREFIXSECRET'));
  assert.ok(!redactText('echo=' + mp).includes('PREFIXSECRET'));
});

test('N-R5b: one-time-code 在 URL/kv 路径与 SECRET_FIELD 同口径遮蔽', () => {
  assert.ok(!redactText('one-time-code=OTPLEAK').includes('OTPLEAK'));
  assert.ok(!safeUrl('https://x.test/cb?one-time-code=OTPURL').includes('OTPURL'));
});

test('N-R6a: 同行前缀+单段 multipart+闭合行尾随空格仍遮蔽', () => {
  const mp = '--B\r\nContent-Disposition: form-data; name="password"\r\n\r\nTAILSECRET\r\n--B--';
  for (const wrapped of ['received: ' + mp + ' ', 'echo=' + mp + '\t', ' ' + mp + ' ', '\uFEFF' + mp + '.']) {
    assert.ok(!redactText(wrapped).includes('TAILSECRET'), `形态泄漏: ${JSON.stringify(wrapped.slice(0, 20))}`);
  }
});

test('N-R6b: 双层 JSON 包装经 redactText 与报告 note 同口径遮蔽', () => {
  const mp = '--B\r\nContent-Disposition: form-data; name="password"\r\n\r\nDOUBLESECRET\r\n--B--';
  const outer = JSON.stringify({ msg: JSON.stringify({ received: mp }) });
  assert.ok(!redactText(outer).includes('DOUBLESECRET'));
  const report = buildResearchReport({
    recordedAt: '2026-11-30T00:00:00.000Z',
    steps: [{ tool: 'click', note: outer, ts: 1000 }],
    requests: [],
  });
  assert.ok(!report.markdown.includes('DOUBLESECRET'));
});

test('N-R7a: 同行前缀+单段+闭合行尾随字母/逗号/HTML 标签仍遮蔽', () => {
  const mp = '--B\r\nContent-Disposition: form-data; name="password"\r\n\r\nSUFFIXSECRET\r\n--B--';
  for (const wrapped of ['echo=' + mp + ';done', 'log: ' + mp + ', next', '<pre>received: ' + mp + '</pre>', mp + '&next=1']) {
    assert.ok(!redactText(wrapped).includes('SUFFIXSECRET'), `形态泄漏: ${JSON.stringify(wrapped.slice(0, 15))}`);
  }
});

test('N-R8a: 真实 WebKit/Firefox boundary 单段+同行前缀±尾随均遮蔽', () => {
  for (const wb of ['----WebKitFormBoundary7MA4YWxkTrZu0gW', '---------------------------1234567890']) {
    const mp = `${wb}\r\nContent-Disposition: form-data; name="password"\r\n\r\nWEBKITSECRET\r\n${wb}--`;
    for (const wrapped of ['echo=' + mp, 'echo=' + mp + ' ', 'echo=' + mp + ';done', '<pre>' + mp + '</pre>']) {
      assert.ok(!redactText(wrapped).includes('WEBKITSECRET'), `boundary ${wb.slice(0, 10)} 形态泄漏`);
    }
  }
});

test('N-R8b: 含内部 -- 的 boundary 值内噪声不操纵候选择优', () => {
  const adv = '--a--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nx--ax--ax--ax--ax--aNEWLEAK\r\n--a--b--';
  assert.ok(!redactText(adv).includes('NEWLEAK'));
});
