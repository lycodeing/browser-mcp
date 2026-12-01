import { buildContract, buildResearchReport } from '../lib/network.js';

const MAX_REPORT_REQUESTS = 100;
// 慢 CDP 下单条正文回收可能数百毫秒；并发受限地取，避免 100 条串行拖垮 record_stop。
const BODY_CONCURRENCY = 8;

export async function createNetworkReport({ store, getBodies, steps, recordedAt, waitForIdle }) {
  await waitForIdle();
  const all = store.query({ limit: 1000 }).items;
  const omitted = Math.max(0, all.length - MAX_REPORT_REQUESTS);
  const entries = all.slice(-MAX_REPORT_REQUESTS);
  const requests = new Array(entries.length);
  let cursor = 0;
  async function worker() {
    while (cursor < entries.length) {
      const index = cursor++;
      const entry = entries[index];
      const bodies = await getBodies(entry);
      requests[index] = { ...entry, contract: buildContract(entry, bodies) };
    }
  }
  await Promise.all(Array.from({ length: Math.min(BODY_CONCURRENCY, entries.length) }, worker));
  const report = buildResearchReport({ recordedAt, steps, requests });
  if (omitted) report.markdown += `\n\n报告仅包含最新 ${MAX_REPORT_REQUESTS} requests；另省略 ${omitted} 个较早请求。`;
  return report;
}
