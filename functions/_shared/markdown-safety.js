// 后台富文本编辑器只认识一小部分 Markdown（见 src/pages/admin.astro 里的
// markdownToHtml）。把旧文章读进编辑器再保存时，超出该范围的语法会被静默丢弃。
//
// 这里只做一件事：扫描「服务器上的原始 Markdown 正文」，找出无法安全往返的构造。
// 判断刻意保守——宁可拦住让人去改文件，也不猜用户是不是想删掉这段格式。
// 注意：只认原文，删掉标记不会放行；本模块也不尝试扩充转换器能力。

// 与 admin.astro 里 markdownToHtml 的图片规则完全一致的「安全形态」：
// ![alt](/images/articles/<uuid>.<ext>)，5 种扩展名且忽略大小写。
// 带标题、带查询串、外部域名或其它扩展名都无法被转换器还原。
const SAFE_IMAGE_PATTERN =
  /!\[([^\]]*)\]\((\/images\/articles\/[a-f0-9-]{36}\.(?:jpe?g|png|gif|webp))\)/i;

export function isSupportedImagePath(src) {
  if (typeof src !== "string") return false;
  const match = SAFE_IMAGE_PATTERN.exec(`![](${src})`);
  return Boolean(match) && match[2] === src;
}

const ANY_IMAGE_PATTERN = /!\[[^\]]*\]\([^)]*\)/g;
const LINK_PATTERN = /\[[^\]]*\]\([^)\s]*\)/;
// [文字](地址 "标题")：带标题的链接，转换器无法还原
const LINK_WITH_TITLE_PATTERN =
  /\[[^\]]*\]\(\s*[^)\s]+\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*\)/;
// 引用式链接的使用处：[文字][标识] 或 [文字][]
const REFERENCE_LINK_PATTERN = /\[[^\]]+\]\[[^\]]*\]/;
// 列表项及其缩进宽度（制表符按两格折算）
const LIST_ITEM_PATTERN = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;
// 任意位置的 HTML 标签，含 <br> 这类没有闭合标签的写法。
// 属性部分限定为 name / name=value 形态，避免把「a<b 且 c>d」当成标签。
const HTML_TAG_PATTERN =
  /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:[ \t]+[a-zA-Z_:][-a-zA-Z0-9_:.]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*[ \t]*\/?>/;
const MAX_FINDINGS = 20;

// 返回不可安全转换的语法位置；空数组表示可以安全地整段替换正文。
export function findUnsupportedMarkdown(body) {
  if (typeof body !== "string" || !body.trim()) return [];

  const findings = [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  // 上一个列表项的缩进宽度；普通续行段落不会清空它（见文末说明）。
  let previousListIndent = -1;
  // 上一行是否是列表项（空行会重置），用于识别列表项内的懒续行。
  let afterListItem = false;
  // 空行之后还没出现过内容：等到看见第一行内容再决定是否终止列表上下文。
  let pendingParagraph = false;

  const resetList = () => {
    previousListIndent = -1;
    afterListItem = false;
  };

  const add = (index, kind, text) => {
    if (findings.length >= MAX_FINDINGS) return;
    findings.push({
      line: index + 1,
      kind,
      sample: text.trim().slice(0, 80)
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      afterListItem = false;
      pendingParagraph = true;
      continue;
    }

    const listMatch = line.match(LIST_ITEM_PATTERN);
    const listIndent = listMatch
      ? listMatch[1].replace(/\t/g, "  ").length
      : -1;

    // 空行之后的第一行：只有「未缩进的普通段落」才终止之前的列表上下文，
    // 否则更早的列表缩进会让后面的独立列表被误判成嵌套。
    // 空行后直接跟着列表项（含缩进的子项）时保留上下文，
    // 由空行分隔的嵌套列表仍然要算嵌套。
    if (pendingParagraph) {
      pendingParagraph = false;
      if (listIndent < 0 && !/^[ \t]/.test(line)) resetList();
    }

    // 围栏代码块
    if (/^(?:```|~~~)/.test(trimmed)) {
      resetList();
      add(i, "code-fence", trimmed);
      continue;
    }

    // 原生 HTML（编辑器会把它当普通文字转义）：行首标签、行内任意标签
    // 都算，包括 <br> 这类没有闭合标签的写法。
    if (/^<[a-zA-Z!/?]/.test(trimmed) || HTML_TAG_PATTERN.test(line)) {
      resetList();
      add(i, "raw-html", trimmed);
      continue;
    }

    // 脚注
    if (/^\[\^[^\]]+\]/.test(trimmed)) {
      resetList();
      add(i, "footnote", trimmed);
      continue;
    }

    // 引用式链接定义
    if (/^\[[^\]]+\]:\s*\S/.test(trimmed)) {
      resetList();
      add(i, "reference-definition", trimmed);
      continue;
    }

    // 引用式链接的使用处（定义之外的 [文字][标识]，编辑器只会渲染成纯文字）
    if (REFERENCE_LINK_PATTERN.test(trimmed)) {
      resetList();
      add(i, "reference-link", trimmed);
      continue;
    }

    // 表格
    if (/^\s*\|.*\|\s*$/.test(line) ||
        /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) {
      resetList();
      add(i, "table", trimmed);
      continue;
    }

    // 四级及以上标题（含七个及以上井号，编辑器都不认识）
    if (/^#{4,}\s+/.test(trimmed)) {
      resetList();
      add(i, "heading-level", trimmed);
      continue;
    }

    // 分隔线（正文里出现 --- 会被当成普通段落）
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      resetList();
      add(i, "horizontal-rule", trimmed);
      continue;
    }

    // Setext 标题下划线
    if (/^(?:=+|-+)$/.test(trimmed) && i > 0 && lines[i - 1].trim()) {
      resetList();
      add(i, "setext-heading", trimmed);
      continue;
    }

    // 嵌套列表：缩进比上一个列表项更深的列表项会被编辑器拍平成同级。
    // 必须放在缩进代码块之前，四个空格的子项同样算嵌套列表。
    if (listMatch && previousListIndent >= 0 && listIndent > previousListIndent) {
      previousListIndent = listIndent;
      afterListItem = true;
      add(i, "nested-list", trimmed);
      continue;
    }

    // 任务列表
    if (/^[-*+]\s+\[[ xX]\]\s+/.test(trimmed)) {
      resetList();
      add(i, "task-list", trimmed);
      continue;
    }

    // 缩进代码块：四个空格或一个制表符
    if (/^(?: {4,}|\t)[ \t]*\S/.test(line)) {
      resetList();
      add(i, "indented-code", trimmed);
      continue;
    }

    // 行内代码
    if (/`[^`]+`/.test(line)) {
      resetList();
      add(i, "inline-code", trimmed);
      continue;
    }

    // 图片：只有上传接口产出的路径、且是 ![alt](path) 的干净形态才能被还原
    let rest = line;
    for (const match of line.matchAll(ANY_IMAGE_PATTERN)) {
      if (!SAFE_IMAGE_PATTERN.test(match[0])) {
        add(i, "image-unmapped", match[0]);
      }
      rest = rest.split(match[0]).join("");
    }

    // 带标题的普通链接（图片语法已在上一步剔除）
    if (LINK_WITH_TITLE_PATTERN.test(rest)) {
      resetList();
      add(i, "link-with-title", trimmed);
      continue;
    }

    // 普通链接
    if (LINK_PATTERN.test(rest)) {
      resetList();
      add(i, "link", trimmed);
      continue;
    }

    // 嵌套引用
    if (/^>\s*>/.test(trimmed)) {
      resetList();
      add(i, "nested-blockquote", trimmed);
      continue;
    }

    // 走到这里只剩普通文字行。
    // 1) 紧跟在列表项之后（中间没有空行）的普通文字是列表项的懒续行，
    //    转换器会把它渲染到列表之外，属于结构丢失，直接拦截。
    // 2) 普通段落不终结列表上下文：Markdown 允许列表项后接说明文字，
    //    之后更深缩进的列表项仍然属于嵌套列表。
    if (listIndent < 0) {
      if (afterListItem) add(i, "list-continuation", trimmed);
      continue;
    }

    previousListIndent = listIndent;
    afterListItem = true;
  }

  return findings;
}
