/**
 * flows-store.js
 * 录制流程的本地文件存储：~/.browser-mcp/flows/<name>.json + <name>.gif
 *
 * JSON 结构由扩展侧生成，relay 只负责落盘与检索；GIF 为录制时抓帧的合成产物。
 * name 保留 Unicode 字母数字加下划线/连字符，其余字符替换为 _，防止路径逃逸。
 */

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 默认存储目录；测试可通过 setFlowsDir 注入临时目录 */
let flowsDir = path.join(os.homedir(), '.browser-mcp', 'flows');

/** 当前支持的流程 JSON 格式版本；扩展侧录制产物写入同一版本号 */
export const FLOW_VERSION = 1;

export function getFlowsDir() {
  return flowsDir;
}

/** 测试注入用：切换存储目录 */
export function setFlowsDir(dir) {
  flowsDir = dir;
}

/**
 * 文件名安全化：保留所有 Unicode 字母与数字（汉字/假名/谚文/拉丁重音字母等）
 * 加下划线与连字符，其余字符替换为 _，防止路径逃逸。
 * \p{L}\p{N} 天然不含 / \ : * ? " < > | 等文件系统危险字符，安全性不降级；
 * 只放行汉字的旧白名单会让日文「ログイン」这类纯假名流程名整体退化为兜底值
 * "flow"，导致不同流程静默互相覆盖同一文件。
 */
export function sanitizeName(name) {
  return String(name)
    .trim()
    .replace(/[^\p{L}\p{N}_-]/gu, '_')
    .replace(/^_+|_+$/g, '') || 'flow';
}

function jsonPath(name) {
  return path.join(flowsDir, `${sanitizeName(name)}.json`);
}

function gifPath(name) {
  return path.join(flowsDir, `${sanitizeName(name)}.gif`);
}

/**
 * 保存流程：写 JSON（含录制元信息）与可选的 GIF。
 * gifBuffer 为空（未开启 GIF 抓帧）时跳过 GIF 文件。
 * version 由 relay 强制写入（…json 在前、version 在后）：扩展侧传什么 version 都会被
 * 覆盖为当前 FLOW_VERSION。否则扩展侧一旦传错（如 version:99），会出现"保存成功但
 * loadFlow 拒绝读取"的死锁——version 是格式兼容判据，必须由写入方（relay）说了算。
 */
export async function saveFlow(name, json, gifBuffer, researchReport = null) {
  const safe = sanitizeName(name);
  await fsp.mkdir(flowsDir, { recursive: true });
  const payload = { ...json, ...(researchReport ? { researchReport } : {}), version: FLOW_VERSION };
  await fsp.writeFile(jsonPath(safe), JSON.stringify(payload, null, 2), 'utf8');
  const reportPath = researchReport ? path.join(flowsDir, `${safe}.report.md`) : null;
  if (reportPath) await fsp.writeFile(reportPath, researchReport.markdown, 'utf8');
  if (gifBuffer && gifBuffer.length > 0) {
    await fsp.writeFile(gifPath(safe), gifBuffer);
  }
  return {
    name: safe,
    jsonPath: jsonPath(safe),
    gifPath: gifBuffer && gifBuffer.length > 0 ? gifPath(safe) : null,
    reportPath,
  };
}

/**
 * 列出已保存的流程：[{ name, steps, gifSize, recordedAt }]，按名称排序。
 * steps 取自 JSON 里的 steps 数组长度；损坏的 JSON 文件跳过而非报错。
 */
export async function listFlows() {
  let entries;
  try {
    entries = await fsp.readdir(flowsDir);
  } catch {
    return []; // 目录不存在视为空
  }

  const flows = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const name = entry.slice(0, -5);
    try {
      const raw = await fsp.readFile(path.join(flowsDir, entry), 'utf8');
      const json = JSON.parse(raw);
      let gifSize = 0;
      try {
        gifSize = (await fsp.stat(gifPath(name))).size;
      } catch { /* 无 GIF 属正常（captureGif:false 或旧版本录制） */ }
      flows.push({
        name,
        steps: Array.isArray(json.steps) ? json.steps.length : 0,
        gifSize,
        recordedAt: json.recordedAt ?? null,
      });
    } catch { /* 损坏的 JSON 跳过 */ }
  }
  flows.sort((a, b) => a.name.localeCompare(b.name));
  return flows;
}

/**
 * 读取单个流程的完整 JSON；不存在时抛错。
 * version 是步骤 schema 变更时的兼容判据：高于当前支持版本的文件明确拒绝并说明原因，
 * 而不是等到回放时才在某个步骤上炸掉。缺省 version 视为 1（早期录制文件的兼容）。
 */
export async function loadFlow(name) {
  const raw = await fsp.readFile(jsonPath(name), 'utf8');
  const json = JSON.parse(raw);
  const version = json?.version ?? 1;
  if (typeof version !== 'number' || version > FLOW_VERSION) {
    throw Object.assign(
      new Error(`Flow "${sanitizeName(name)}" uses format version ${version}, this relay supports up to ${FLOW_VERSION}`),
      { code: 'FLOW_VERSION_UNSUPPORTED' },
    );
  }
  return json;
}

/**
 * 删除流程的 .json、.gif 与 .report.md。返回 true 表示确实删除了文件，false 表示流程不存在。
 * 不存在的流程不算错误——调用方据此给用户"未找到"而非"删除失败"的提示。
 */
export async function deleteFlow(name) {
  const safe = sanitizeName(name);
  try {
    await fsp.unlink(jsonPath(safe));
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  try {
    await fsp.unlink(gifPath(safe));
  } catch { /* 无 GIF 时静默（captureGif:false 或旧版本录制） */ }
  try {
    await fsp.unlink(path.join(flowsDir, `${safe}.report.md`));
  } catch { /* 无调研报告时静默（captureNetwork:false 或旧版本录制） */ }
  return true;
}

/**
 * 导出流程到指定目录：复制 .json（以及存在的 .gif）为 <name>.json / <name>.gif。
 * format 'json' 只导 JSON，'gif' 只导 GIF，缺省两者都导。
 */
export async function exportFlow(name, destDir, format) {
  if (!destDir) throw new Error('exportFlow requires a destination directory');
  if (typeof destDir !== 'string' || !path.isAbsolute(destDir)) {
    throw new Error('destDir must be an absolute path');
  }
  const safe = sanitizeName(name);
  await fsp.mkdir(destDir, { recursive: true });

  const exported = [];
  const wantJson = !format || format === 'json';
  const wantGif = !format || format === 'gif';

  if (wantJson) {
    const dest = path.join(destDir, `${safe}.json`);
    await fsp.copyFile(jsonPath(safe), dest);
    exported.push(dest);
    try {
      const reportDest = path.join(destDir, `${safe}.report.md`);
      await fsp.copyFile(path.join(flowsDir, `${safe}.report.md`), reportDest);
      exported.push(reportDest);
    } catch { /* 无调研报告时静默跳过 */ }
  }
  if (wantGif) {
    try {
      const dest = path.join(destDir, `${safe}.gif`);
      await fsp.copyFile(gifPath(safe), dest);
      exported.push(dest);
    } catch { /* 无 GIF 时静默跳过 */ }
  }
  return { name: safe, exported };
}
