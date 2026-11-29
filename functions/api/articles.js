import { sanitizeRichHtml } from "../_shared/sanitize-rich-html.js";
import { findUnsupportedMarkdown } from "../_shared/markdown-safety.js";

const OWNER = "yanglp1987-a11y";
const REPO = "muyi-zhai";
const ARTICLE_PATH = "src/content/articles";

const MAX_BODY_SIZE = 110000;
const GITHUB_PAGE_SIZE = 100;
const GITHUB_MAX_PAGES = 10;

// GitHub 读写分支必须由当前环境显式配置。绝不回退到 main：
// 未配置、格式异常或与环境分支不一致时返回 null，由调用方安全失败。
function getWriteBranch(env) {
  const value = typeof env?.GITHUB_WRITE_BRANCH === "string"
    ? env.GITHUB_WRITE_BRANCH.trim()
    : "";
  if (!value) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(value) ||
      value.includes("..") || value.includes("//")) {
    return null;
  }
  // CF_PAGES_BRANCH 在 Pages 构建阶段注入；若运行时可用，必须与之匹配。
  const pagesBranch = env.CF_PAGES_BRANCH;
  if (typeof pagesBranch === "string" && pagesBranch.trim() &&
      pagesBranch.trim() !== value) {
    return null;
  }
  return value;
}

function invalidBranchResponse() {
  return json({ success: false, message: "服务器分支配置异常" }, 503);
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function validOrigin(request) {
  const origin = request.headers.get("Origin");

  if (!origin && request.method === "GET") return true;
  if (!origin) return false;

  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function getAdminSession(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(
    /(?:^|;\s*)muyi_session=([a-f0-9]{64})(?:;|$)/
  );

  if (!match || !env.AUTH_CODES || !env.ADMIN_EMAIL) {
    return false;
  }

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(match[1])
  );

  const hash = Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  const email = await env.AUTH_CODES.get(`session:${hash}`);

  return email === env.ADMIN_EMAIL.trim().toLowerCase();
}

async function authorize(request, env) {
  if (!validOrigin(request)) return false;
  return await getAdminSession(request, env);
}

function isJsonRequest(request) {
  const contentType = request.headers.get("Content-Type") || "";

  return /^application\/json(?:\s*;|$)/i.test(contentType.trim());
}

// 流式读取请求体，超过限制立即停止读取
async function readBody(request) {
  const contentLength = request.headers.get("Content-Length");

  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) return null;
    if (Number(contentLength) > MAX_BODY_SIZE) return null;
  }

  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks = [];
  let totalSize = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      totalSize += value.byteLength;

      if (totalSize > MAX_BODY_SIZE) {
        await reader.cancel();
        return null;
      }

      chunks.push(value);
    }

    const bytes = new Uint8Array(totalSize);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const text = new TextDecoder("utf-8", {
      fatal: true
    }).decode(bytes);

    const body = JSON.parse(text);

    return body &&
      typeof body === "object" &&
      !Array.isArray(body)
      ? body
      : null;

  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function githubRequest(env, branch, path, options = {}) {
  if (!env.GITHUB_TOKEN) {
    throw new Error("GitHub token not configured");
  }

  const method = (options.method || "GET").toUpperCase();
  const url = new URL(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`);
  // 所有读取都必须显式指定分支，避免落到仓库默认分支 main。
  if (method === "GET" && branch) url.searchParams.set("ref", branch);

  return await fetch(
    url.toString(),
    {
      ...options,
      headers: {
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "muyi-zhai-admin",
        "Content-Type": "application/json",
        ...options.headers
      }
    }
  );
}

function validSlug(slug) {
  return typeof slug === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

function safeText(value, maxLength) {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength;
}

function validDate(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function validArticle(article) {
  return article &&
    validSlug(article.slug) &&
    safeText(article.title, 120) &&
    safeText(article.description, 300) &&
    safeText(article.category, 50) &&
    validDate(article.pubDate) &&
    typeof article.content === "string" &&
    article.content.trim().length > 0 &&
    article.content.length <= 100000;
}

function createMarkdown(article) {
  const safe = value => JSON.stringify(value);
  const format = article.contentFormat === "html" ? "html" : "markdown";
  return `---
title: ${safe(article.title.trim())}
description: ${safe(article.description.trim())}
pubDate: ${safe(article.pubDate)}
category: ${safe(article.category.trim())}
contentFormat: ${safe(format)}
draft: false
---

${article.content.trim()}
`;
}

// ---------------------------------------------------------------------------
// 旧文章编辑保护：frontmatter 的拆分、比对与合并全部基于绝对字符偏移。
// 目标只有一个——正文没改过时，正文和换行格式一个字节都不动。
// ---------------------------------------------------------------------------

const BODY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const KNOWN_FIELDS = ["title", "description", "pubDate", "category"];

function bodyStateMismatch() {
  return json(
    {
      success: false,
      code: "E_BODY_STATE_MISMATCH",
      message: "正文状态已变化，请重新打开文章后再保存"
    },
    400
  );
}

// 客户端声明的正文状态自洽，但与服务器上的原文对不上（例如格式不同）。
function stateMismatch() {
  return json(
    {
      success: false,
      code: "E_STATE_MISMATCH",
      message: "提交的正文格式与服务器上的原文不一致，请重新打开文章后再保存"
    },
    400
  );
}

// 按行切分并记录绝对区间；textEnd 不含行尾换行符，end 含。
function splitLines(text, from = 0) {
  const lines = [];
  let offset = from;

  while (offset <= text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline === -1 ? text.length : newline + 1;
    let textEnd = newline === -1 ? text.length : newline;

    if (newline !== -1 && textEnd > offset && text[textEnd - 1] === "\r") {
      textEnd -= 1;
    }

    lines.push({ start: offset, textEnd, end });

    if (newline === -1) break;
    offset = end;
  }

  return lines;
}

// 切成「头部 + frontmatter + 正文」三段。允许 BOM 和开分隔线之前的空行；
// 一行 --- 只在第 0 列才算分隔线，所以正文里的 --- 不会被当成闭合行。
function splitArticleFile(text) {
  if (typeof text !== "string" || !text) return null;

  const bomLength = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lines = splitLines(text, bomLength);

  let openIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = text.slice(lines[i].start, lines[i].textEnd);

    if (!line.trim()) continue;
    if (/^---[ \t]*$/.test(line)) openIndex = i;

    // 第一行非空内容必须是分隔线，否则不是可识别的文章文件。
    break;
  }

  if (openIndex === -1) return null;

  let closeIndex = -1;

  for (let i = openIndex + 1; i < lines.length; i++) {
    const line = text.slice(lines[i].start, lines[i].textEnd);

    if (/^---[ \t]*$/.test(line)) {
      closeIndex = i;
      break;
    }
  }

  if (closeIndex === -1) return null;

  const openLine = lines[openIndex];
  const closeLine = lines[closeIndex];
  const fmStart = openLine.end;
  const fmEnd = closeLine.start;

  return {
    bomLength,
    fmStart,
    fmEnd,
    bodyStart: closeLine.end,
    frontmatter: text.slice(fmStart, fmEnd),
    body: text.slice(closeLine.end),
    eol: text.slice(openLine.end - 2, openLine.end) === "\r\n" ? "\r\n" : "\n"
  };
}

// 只认第 0 列开始的 key:，注释、缩进行和空行都不算字段起点。
// 字段范围会吞掉后续的缩进行（块标量、缩进列表），但不含结尾空行，
// 这样替换时不会顺手删掉用户的分隔空行。
function readFrontmatterBlocks(frontmatter) {
  const blocks = new Map();
  const lines = splitLines(frontmatter);

  for (let i = 0; i < lines.length; i++) {
    const line = frontmatter.slice(lines[i].start, lines[i].textEnd);
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/);

    if (!match) continue;

    const key = match[1];
    if (blocks.has(key)) continue;

    let end = lines[i].end;

    for (let j = i + 1; j < lines.length; j++) {
      const next = frontmatter.slice(lines[j].start, lines[j].textEnd);

      if (!next.trim()) continue;          // 空行跳过，不算块结束
      if (/^[ \t]/.test(next)) {
        end = lines[j].end;
        continue;
      }

      break;
    }

    blocks.set(key, { start: lines[i].start, end, value: match[2] });
  }

  return blocks;
}

// 把「标量值 + 行尾注释」拆开。
// YAML 里 # 只有位于行首或紧跟空白、且不在引号内部时才起注释；
// 引号也只有在「标量的第一个有效字符」位置才把内容包起来——
// 未加引号的普通标量里出现的引号没有特殊含义（Bob's story、C"语言）。
function splitScalarComment(raw) {
  const text = String(raw ?? "");
  let i = 0;

  // 跳过前导空白，定位第一个有效字符
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;

  const opener = text[i];
  const asComment = index => ({
    value: text.slice(0, index).trim(),
    comment: text.slice(index).replace(/[ \t]+$/, "")
  });

  // 只有第一个有效字符是引号时才进入引号状态
  if (opener === '"' || opener === "'") {
    const quote = opener;

    for (i += 1; i < text.length; i++) {
      const ch = text[i];

      // 双引号里 \\ 与 \" 都是转义，跳过下一个字符
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }

      if (ch !== quote) continue;

      // 单引号里 '' 表示一个字面量单引号
      if (quote === "'" && text[i + 1] === "'") {
        i += 1;
        continue;
      }

      // 引号闭合，之后按普通文本继续找注释
      i += 1;
      break;
    }
  }

  for (; i < text.length; i++) {
    if (text[i] === "#" && (i === 0 || /[ \t]/.test(text[i - 1]))) {
      return asComment(i);
    }
  }

  return { value: text.trim(), comment: "" };
}

function normalizeScalar(raw) {
  // 行尾注释不参与取值，否则「值没变」会被误判成「值变了」
  const value = splitScalarComment(raw).value;

  if (!value) return "";

  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      // 引号不完整，按裸值处理
    }
  }

  if (/^'(?:[^']|'')*'$/.test(value)) {
    return value.slice(1, -1).replace(/''/g, "'");
  }

  return value;
}

function readArticleFormat(frontmatter) {
  const block = readFrontmatterBlocks(frontmatter).get("contentFormat");

  return block && normalizeScalar(block.value) === "html" ? "html" : "markdown";
}

function incomingFieldValue(article, field) {
  if (field === "pubDate") return String(article.pubDate || "").trim();

  return String(article[field] || "").trim();
}

// 只比已知的四个字段；未知字段、注释、缩进列表一律不参与比对。
function diffKnownFields(frontmatter, article) {
  const blocks = readFrontmatterBlocks(frontmatter);
  const changes = [];

  for (const field of KNOWN_FIELDS) {
    const incoming = incomingFieldValue(article, field);
    const block = blocks.get(field);

    if (!block || normalizeScalar(block.value) !== incoming) {
      changes.push({ key: field, value: incoming });
    }
  }

  return changes;
}

// 自底向上替换，保证前面的偏移量仍然有效；缺失字段追加到块末尾。
// 被替换的已知字段会保留原有的行尾注释（注释取自该字段首行）。
function spliceFrontmatter(frontmatter, changes, eol) {
  const blocks = readFrontmatterBlocks(frontmatter);
  const edits = [];
  const missing = [];

  for (const change of changes) {
    const block = blocks.get(change.key);
    const comment = block ? splitScalarComment(block.value).comment : "";
    let serialized = `${change.key}: ${JSON.stringify(change.value)}`;

    if (comment) serialized += ` ${comment}`;

    if (block) {
      edits.push({ start: block.start, end: block.end, text: serialized + eol });
    } else {
      missing.push(serialized);
    }
  }

  let result = frontmatter;

  edits.sort((a, b) => b.start - a.start);

  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }

  if (missing.length) {
    const needsEol = result.length > 0 && !/(?:\r\n|\n)$/.test(result);
    result += (needsEol ? eol : "") + missing.join(eol) + eol;
  }

  return result;
}

// B3 只替换 bodyStart 之后的字节；闭合分隔线和文件末尾空行按原样保留。
// 末尾换行数量必须与原文完全一致：原文没有尾换行时也不能凭空加一个。
function replacedBody(originalBody, content, eol) {
  const tail = originalBody.match(/(?:\r\n|\n)+$/);
  const trailingCount = tail
    ? tail[0].split(/\r\n|\n/).length - 1
    : 0;

  return eol + content.trim() + eol.repeat(trailingCount);
}

function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";

  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

function decodeBase64(base64) {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(
    binary,
    character => character.charCodeAt(0)
  );

  // ignoreBOM 默认是 false，会把 BOM 吃掉；这里必须保留原始字节，
  // 否则带 BOM 的文章保存一次就会丢掉开头那个字符。
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// 读取已发布文章列表，支持最多 1000 个目录条目
async function getArticleList(env, branch) {
  const articles = [];

  for (let page = 1; page <= GITHUB_MAX_PAGES; page++) {
    const query = `?per_page=${GITHUB_PAGE_SIZE}&page=${page}`;

    const response = await githubRequest(
      env,
      branch,
      `${ARTICLE_PATH}${query}`
    );

    if (!response.ok) {
      return {
        success: false,
        status: response.status
      };
    }

    const files = await response.json();

    if (!Array.isArray(files)) {
      return {
        success: false,
        status: 502
      };
    }

    const pageArticles = files
      .filter(file =>
        file.type === "file" &&
        typeof file.name === "string" &&
        file.name.endsWith(".md")
      )
      .map(file => ({
        slug: file.name.replace(/\.md$/, ""),
        name: file.name,
        path: file.path,
        sha: file.sha
      }));

    articles.push(...pageArticles);

    if (files.length < GITHUB_PAGE_SIZE) {
      return {
        success: true,
        articles
      };
    }
  }

  // 第 10 页仍然满载，说明可能超过 Contents API 的目录读取上限
  return {
    success: false,
    status: 413
  };
}

// 读取已发布文章列表，或读取某一篇文章的完整 Markdown
export async function onRequestGet({ request, env }) {
  try {
    if (!(await authorize(request, env))) {
      return json(
        { success: false, message: "请先登录" },
        401
      );
    }

    const branch = getWriteBranch(env);
    if (!branch) return invalidBranchResponse();

    const url = new URL(request.url);
    const slug = url.searchParams.get("slug");

    if (slug !== null) {
      if (!validSlug(slug)) {
        return json(
          { success: false, message: "文章标识不正确" },
          400
        );
      }

      const path = `${ARTICLE_PATH}/${slug}.md`;
      const response = await githubRequest(env, branch, path);

      if (response.status === 404) {
        return json(
          { success: false, message: "文章不存在" },
          404
        );
      }

      if (!response.ok) {
        return json(
          { success: false, message: "读取文章失败" },
          502
        );
      }

      const file = await response.json();

      return json({
        success: true,
        article: {
          slug,
          path: file.path,
          sha: file.sha,
          markdown: decodeBase64(file.content || "")
        }
      });
    }

    const result = await getArticleList(env, branch);

    if (!result.success) {
      return json(
        {
          success: false,
          message: result.status === 413
            ? "文章数量超过当前接口支持的范围"
            : "读取文章列表失败"
        },
        result.status === 413 ? 413 : 502
      );
    }

    return json({
      success: true,
      articles: result.articles
    });

  } catch {
    return json(
      { success: false, message: "服务器暂时无法处理请求" },
      500
    );
  }
}

// 新建或修改已发布文章
export async function onRequestPost({ request, env }) {
  let stage = "authorize";
  try {
    if (!(await authorize(request, env))) {
      return json(
        { success: false, message: "请先登录" },
        401
      );
    }

    const branch = getWriteBranch(env);
    if (!branch) return invalidBranchResponse();

    stage = "validate-content-type";
    if (!isJsonRequest(request)) {
      return json(
        { success: false, message: "请求格式不正确" },
        400
      );
    }

    stage = "read-request-body";
    const article = await readBody(request);

    if (!article || !validArticle(article)) {
      return json(
        { success: false, message: "文章信息不完整或格式不正确" },
        400
      );
    }
    if (article.contentFormat !== undefined && !["markdown", "html"].includes(article.contentFormat)) {
      return json({ success: false, message: "正文格式不正确" }, 400);
    }
    if (article.contentFormat === "html") {
      article.content = sanitizeRichHtml(article.content);
      if (!article.content) return json({ success: false, message: "正文内容不符合安全格式" }, 400);
    }

    if (
      article.action !== "create" &&
      article.action !== "update"
    ) {
      return json(
        { success: false, message: "操作类型不正确" },
        400
      );
    }

    // 新建文章没有原文，缺字段等价于「正文是新写的」，按 false 处理即可。
    // 字段存在但不是布尔值属于客户端状态异常，不能和「字段缺失」混为一谈。
    const hasBodyState = Object.prototype.hasOwnProperty.call(
      article,
      "bodyUnchanged"
    );
    const bodyUnchanged = hasBodyState ? article.bodyUnchanged : false;

    if (hasBodyState && typeof bodyUnchanged !== "boolean") {
      return bodyStateMismatch();
    }

    // 修改已有文章必须显式声明正文状态。缺字段不再默认 false 静默走 B3：
    // 客户端状态一旦丢失（例如编辑上下文被重置），那会把整篇原文的
    // Markdown 正文替换成编辑器 HTML，且没有任何提示。
    if (article.action === "update" && !hasBodyState) {
      return json(
        {
          success: false,
          code: "E_BODY_STATE_REQUIRED",
          message: "修改已有文章必须声明正文是否变化（bodyUnchanged）"
        },
        400
      );
    }

    // 「正文没改」只有在存在原文时才成立：新建文章没有原文可保留。
    // 放在任何 GitHub 请求之前，避免先查重再拒绝。
    if (bodyUnchanged === true && article.action !== "update") {
      return json(
        {
          success: false,
          code: "E_NO_ORIGINAL",
          message: "新建文章没有可保留的原文，不能声明正文未变化"
        },
        400
      );
    }

    // 正文被改过时，必须由编辑器以 HTML 形式提交。只有 html 是唯一合法值：
    // 缺失会被默认当成 markdown，和显式 markdown 一样会绕过格式保护，一律拒绝。
    if (
      article.action === "update" &&
      bodyUnchanged === false &&
      article.contentFormat !== "html"
    ) {
      return json(
        {
          success: false,
          code: "E_MARKDOWN_DIRTY",
          message: "正文已修改，必须以编辑器生成的 HTML 形式提交"
        },
        400
      );
    }

    // 只有声称正文没改时才核对哈希，且必须两个都是 64 位小写十六进制并相等。
    // 校验放在任何 GitHub 请求之前：状态不一致时不会产生任何读写。
    if (bodyUnchanged === true) {
      const openedBodyHash = article.openedBodyHash;
      const currentBodyHash = article.currentBodyHash;

      if (
        typeof openedBodyHash !== "string" ||
        typeof currentBodyHash !== "string" ||
        !BODY_HASH_PATTERN.test(openedBodyHash) ||
        !BODY_HASH_PATTERN.test(currentBodyHash) ||
        openedBodyHash !== currentBodyHash
      ) {
        return bodyStateMismatch();
      }
    }

    const path = `${ARTICLE_PATH}/${article.slug}.md`;

    // 创建时检查文章是否已经存在
    if (article.action === "create") {
      stage = "github-check-existing";
      const existing = await githubRequest(env, branch, path);
      if (!existing.ok && existing.status !== 404) {
        console.error("[articles-api] GitHub existence check failed", {
          status: existing.status
        });
      }

      if (existing.ok) {
        return json(
          {
            success: false,
            message: "这篇文章已经存在，请更换文章标识"
          },
          409
        );
      }

      if (existing.status !== 404) {
        return json(
          {
            success: false,
            message: "检查文章是否存在失败"
          },
          502
        );
      }
    }

    let sha;
    let originalText = null;

    // 修改时取得原文件 SHA 与原文（只认服务器上的版本）
    if (article.action === "update") {
      stage = "github-read-existing";
      const existing = await githubRequest(env, branch, path);

      if (existing.status === 404) {
        return json(
          { success: false, message: "文章不存在，无法修改" },
          404
        );
      }

      if (!existing.ok) {
        console.error("[articles-api] GitHub read existing failed", {
          status: existing.status
        });
        return json(
          { success: false, message: "读取原文章失败" },
          502
        );
      }

      const existingData = await existing.json();
      sha = existingData.sha;

      if (typeof sha !== "string" || !sha) {
        return json(
          { success: false, message: "原文章版本信息不正确" },
          502
        );
      }

      originalText = decodeBase64(existingData.content || "");
    }

    let markdown;

    if (article.action === "create") {
      markdown = createMarkdown(article);
    } else {
      stage = "merge-article";
      const file = splitArticleFile(originalText);

      if (!file) {
        return json(
          {
            success: false,
            code: "E_ARTICLE_FORMAT",
            message: "这篇文章的格式无法自动合并，请直接在仓库中修改该 Markdown 文件"
          },
          422
        );
      }

      const serverFormat = readArticleFormat(file.frontmatter);
      const changes = diffKnownFields(file.frontmatter, article);
      let newBody = file.body;

      if (bodyUnchanged) {
        // B1 / B2：正文没动过，只允许改元数据。声明「正文未变」时，
        // 客户端给出的格式必须和服务器上的原文一致，否则视为状态异常。
        const incomingFormat = article.contentFormat === "html"
          ? "html"
          : "markdown";

        if (incomingFormat !== serverFormat) return stateMismatch();

        // B1：元数据也没变，不产生任何提交。
        if (changes.length === 0) {
          return json({
            success: true,
            unchanged: true,
            message: "文章没有任何变化，未产生新的提交"
          });
        }
      } else {
        // B3：正文被改过。先确认原文里没有转换器认不出的语法，
        // 否则静默替换会把这些内容整段丢掉。
        if (serverFormat === "markdown") {
          const findings = findUnsupportedMarkdown(file.body);

          if (findings.length > 0) {
            const preview = findings
              .slice(0, 3)
              .map(item => `第 ${item.line} 行 ${item.kind}`)
              .join("、");

            return json(
              {
                success: false,
                code: "E_UNSAFE_MARKDOWN",
                message: `原文有编辑器无法保留的 Markdown 语法（${preview}），为避免丢格式已阻止保存。请在仓库中直接修改这篇文章。`,
                findings
              },
              422
            );
          }
        }

        const nextFormat = article.contentFormat === "html" ? "html" : "markdown";

        if (nextFormat !== serverFormat) {
          changes.push({ key: "contentFormat", value: nextFormat });
        }

        newBody = replacedBody(file.body, article.content, file.eol);
      }

      // 只拼三段：frontmatter 之前原样、frontmatter 局部替换、闭合分隔线之后原样。
      markdown = originalText.slice(0, file.fmStart) +
        spliceFrontmatter(file.frontmatter, changes, file.eol) +
        originalText.slice(file.fmEnd, file.bodyStart) +
        newBody;
    }

    const encodedContent = encodeBase64(markdown);

    stage = "github-write-article";
    const response = await githubRequest(env, branch, path, {
      method: "PUT",
      body: JSON.stringify({
        message: article.action === "create"
          ? `新增文章：${article.title.trim()}`
          : `修改文章：${article.title.trim()}`,
        content: encodedContent,
        branch,
        ...(sha ? { sha } : {})
      })
    });

    if (!response.ok) {
      console.error("[articles-api] GitHub write failed", {
        status: response.status
      });
    }

    if (response.status === 409 || response.status === 422) {
      return json(
        {
          success: false,
          message: "文章版本或文件状态已发生变化，请刷新后重试"
        },
        409
      );
    }

    if (!response.ok) {
      return json(
        { success: false, message: "保存文章到 GitHub 失败" },
        502
      );
    }

    return json({
      success: true,
      message: "文章已提交，网站将自动更新"
    });

  } catch (error) {
    console.error("[articles-api] POST failed", {
      stage,
      errorName: error instanceof Error ? error.name : "UnknownError"
    });
    return json(
      { success: false, message: "服务器暂时无法处理请求" },
      500
    );
  }
}

// 删除已发布文章
export async function onRequestDelete({ request, env }) {
  try {
    if (!(await authorize(request, env))) {
      return json(
        { success: false, message: "请先登录" },
        401
      );
    }

    const branch = getWriteBranch(env);
    if (!branch) return invalidBranchResponse();

    if (!isJsonRequest(request)) {
      return json(
        { success: false, message: "请求格式不正确" },
        400
      );
    }

    const body = await readBody(request);

    if (!body || !validSlug(body.slug)) {
      return json(
        { success: false, message: "文章标识不正确" },
        400
      );
    }

    const path = `${ARTICLE_PATH}/${body.slug}.md`;
    const existing = await githubRequest(env, branch, path);

    if (existing.status === 404) {
      return json(
        { success: false, message: "文章不存在" },
        404
      );
    }

    if (!existing.ok) {
      return json(
        { success: false, message: "读取文章信息失败" },
        502
      );
    }

    const file = await existing.json();

    if (typeof file.sha !== "string" || !file.sha) {
      return json(
        { success: false, message: "文章版本信息不正确" },
        502
      );
    }

    const response = await githubRequest(env, branch, path, {
      method: "DELETE",
      body: JSON.stringify({
        message: `删除文章：${body.slug}`,
        sha: file.sha,
        branch
      })
    });

    if (response.status === 409 || response.status === 422) {
      return json(
        {
          success: false,
          message: "文章状态已发生变化，请刷新后重试"
        },
        409
      );
    }

    if (!response.ok) {
      return json(
        { success: false, message: "删除文章失败" },
        502
      );
    }

    return json({
      success: true,
      message: "文章已删除，网站将自动更新"
    });

  } catch {
    return json(
      { success: false, message: "服务器暂时无法处理请求" },
      500
    );
  }
}
