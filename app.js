"use strict";

const $ = (selector) => document.querySelector(selector);
const screens = { start: $("#startScreen"), reader: $("#readerScreen"), settings: $("#settingsScreen") };
const frame = $("#bookFrame");
const storageKeys = { settings: "localEpubReader.settings.v1", positions: "localEpubReader.positions.v1" };
const defaultSettings = { fontSize: 18, pageMargin: 20, letterSpacing: 0.04, pageDirection: "ltr" };

let settings = loadJson(storageKeys.settings, defaultSettings);
let book = null;
let currentSpineIndex = 0;
let currentPage = 0;
let totalPages = 1;
let resizeTimer = 0;

function loadJson(key, fallback) {
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) || "{}") }; }
  catch { return { ...fallback }; }
}

function showScreen(name) {
  Object.entries(screens).forEach(([key, element]) => { element.hidden = key !== name; });
}

function normalizePath(path) {
  const output = [];
  decodeURIComponent(path.replace(/^\/+/, "")).split("/").forEach((part) => {
    if (!part || part === ".") return;
    if (part === "..") output.pop(); else output.push(part);
  });
  return output.join("/");
}

function dirname(path) { return path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : ""; }
function resolvePath(base, relative) {
  if (/^(data:|blob:|https?:|mailto:|tel:|#)/i.test(relative)) return relative;
  const clean = relative.split("#")[0].split("?")[0];
  return normalizePath(dirname(base) + clean);
}

function bytesToText(bytes) { return new TextDecoder("utf-8").decode(bytes); }
function readU16(view, offset) { return view.getUint16(offset, true); }
function readU32(view, offset) { return view.getUint32(offset, true); }

async function inflateRaw(bytes) {
  if (!("DecompressionStream" in window)) throw new Error("このSafariはEPUBの展開機能に対応していません。最新版へ更新してください。");
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (readU32(view, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("有効なEPUB（ZIP）ではありません。");
  const count = readU16(view, eocd + 10);
  let offset = readU32(view, eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (readU32(view, offset) !== 0x02014b50) throw new Error("EPUBのファイル一覧を読み取れません。");
    const flags = readU16(view, offset + 8);
    const method = readU16(view, offset + 10);
    const compressedSize = readU32(view, offset + 20);
    const nameLength = readU16(view, offset + 28);
    const extraLength = readU16(view, offset + 30);
    const commentLength = readU16(view, offset + 32);
    const localOffset = readU32(view, offset + 42);
    const nameBytes = bytes.slice(offset + 46, offset + 46 + nameLength);
    const name = normalizePath(new TextDecoder((flags & 0x800) ? "utf-8" : "utf-8").decode(nameBytes));
    if (flags & 1) throw new Error("暗号化されたEPUBには対応していません。");
    if (name && !name.endsWith("/")) {
      const localNameLength = readU16(view, localOffset + 26);
      const localExtraLength = readU16(view, localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = bytes.slice(start, start + compressedSize);
      let content;
      if (method === 0) content = compressed;
      else if (method === 8) content = await inflateRaw(compressed);
      else throw new Error(`未対応の圧縮方式です（${method}）。`);
      files.set(name, content);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function parseXml(text, label) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error(`${label}を解析できません。`);
  return doc;
}

function findFile(files, path) {
  const normalized = normalizePath(path);
  if (files.has(normalized)) return files.get(normalized);
  const lower = normalized.toLowerCase();
  for (const [name, value] of files) if (name.toLowerCase() === lower) return value;
  return null;
}

async function loadBook(file) {
  if (!file.name.toLowerCase().endsWith(".epub")) throw new Error(".epubファイルを選択してください。");
  const files = await unzip(await file.arrayBuffer());
  if (findFile(files, "META-INF/encryption.xml")) throw new Error("暗号化またはDRM付きのEPUBには対応していません。");
  const containerBytes = findFile(files, "META-INF/container.xml");
  if (!containerBytes) throw new Error("EPUBのcontainer.xmlが見つかりません。");
  const container = parseXml(bytesToText(containerBytes), "container.xml");
  const rootfile = container.getElementsByTagName("rootfile")[0];
  const opfPath = normalizePath(rootfile?.getAttribute("full-path") || "");
  const opfBytes = findFile(files, opfPath);
  if (!opfBytes) throw new Error("EPUBのパッケージ文書が見つかりません。");
  const opf = parseXml(bytesToText(opfBytes), "パッケージ文書");
  const manifest = new Map();
  [...opf.getElementsByTagName("item")].forEach((item) => manifest.set(item.getAttribute("id"), {
    path: resolvePath(opfPath, item.getAttribute("href") || ""),
    type: item.getAttribute("media-type") || "application/octet-stream"
  }));
  const spine = [...opf.getElementsByTagName("itemref")]
    .map((item) => manifest.get(item.getAttribute("idref")))
    .filter(Boolean);
  if (!spine.length) throw new Error("本文ページが見つかりません。");
  const titleNode = [...opf.getElementsByTagNameNS("*", "title")][0];
  const identifierNode = [...opf.getElementsByTagNameNS("*", "identifier")][0];
  const identifier = (identifierNode?.textContent || `${file.name}:${file.size}`).trim();
  return { files, manifest, spine, title: titleNode?.textContent?.trim() || file.name.replace(/\.epub$/i, ""), key: identifier, urls: [] };
}

function mimeFor(path, declared) {
  const ext = path.split(".").pop().toLowerCase();
  return declared || ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp", css: "text/css", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf" }[ext] || "application/octet-stream");
}

function makeResourceUrl(path) {
  const bytes = findFile(book.files, path);
  if (!bytes) return "";
  const item = [...book.manifest.values()].find((entry) => entry.path === path);
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeFor(path, item?.type) }));
  book.urls.push(url);
  return url;
}

function rewriteCss(css, cssPath) {
  return css.replace(/url\(\s*(['"]?)([^'"\)]+)\1\s*\)/gi, (all, quote, target) => {
    const resolved = resolvePath(cssPath, target.trim());
    if (resolved === target || /^(data:|blob:|https?:)/i.test(target)) return all;
    const url = makeResourceUrl(resolved);
    return url ? `url("${url}")` : "url(\"\")";
  });
}

function prepareChapter(chapter) {
  const bytes = findFile(book.files, chapter.path);
  if (!bytes) throw new Error("本文ファイルが見つかりません。");
  const doc = new DOMParser().parseFromString(bytesToText(bytes), "text/html");
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", "default-src 'none'; img-src blob: data:; media-src blob: data:; font-src blob: data:; style-src 'unsafe-inline' blob:");
  doc.head.prepend(csp);
  doc.querySelectorAll("script, iframe, object, embed").forEach((node) => node.remove());
  doc.querySelectorAll("[onload],[onclick],[onerror],[onmouseover],[onfocus]").forEach((node) => {
    [...node.attributes].forEach((attribute) => { if (attribute.name.toLowerCase().startsWith("on")) node.removeAttribute(attribute.name); });
  });
  doc.querySelectorAll("img, image, video, audio, source").forEach((node) => {
    ["src", "poster", "href", "xlink:href"].forEach((attribute) => {
      const value = node.getAttribute(attribute);
      if (!value) return;
      const url = makeResourceUrl(resolvePath(chapter.path, value));
      if (url) node.setAttribute(attribute, url); else node.removeAttribute(attribute);
    });
  });
  doc.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href") || "";
    if (/^(https?:|mailto:|tel:|javascript:)/i.test(href)) link.removeAttribute("href");
  });
  doc.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
    const cssPath = resolvePath(chapter.path, link.getAttribute("href") || "");
    const cssBytes = findFile(book.files, cssPath);
    const style = doc.createElement("style");
    if (cssBytes) style.textContent = rewriteCss(bytesToText(cssBytes), cssPath);
    link.replaceWith(style);
  });
  doc.querySelectorAll("style").forEach((style) => { style.textContent = rewriteCss(style.textContent, chapter.path); });
  const policy = doc.createElement("style");
  policy.id = "local-reader-style";
  doc.head.appendChild(policy);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}

function getWritingMode(doc) {
  const body = doc.body;
  return getComputedStyle(body).writingMode || getComputedStyle(doc.documentElement).writingMode || "horizontal-tb";
}

function applyReaderStyles() {
  const doc = frame.contentDocument;
  if (!doc) return;
  const style = doc.querySelector("#local-reader-style");
  if (!style) return;
  style.textContent = `
    html, body { height: 100% !important; max-height: 100% !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; background: #fff !important; color: #1b2022 !important; }
    body { box-sizing: border-box !important; padding: ${settings.pageMargin}px !important; font-size: ${settings.fontSize}px !important; letter-spacing: ${settings.letterSpacing}em !important; line-height: 1.75 !important; column-fill: auto !important; column-gap: ${settings.pageMargin * 2}px !important; }
    img, svg, video { max-width: 100% !important; max-height: 100% !important; object-fit: contain !important; }
  `;
  requestAnimationFrame(() => {
    const writingMode = getWritingMode(doc);
    const vertical = writingMode.startsWith("vertical");
    doc.body.style.columnWidth = vertical ? `${frame.clientHeight - settings.pageMargin * 2}px` : `${frame.clientWidth - settings.pageMargin * 2}px`;
    requestAnimationFrame(() => {
      const extent = vertical ? doc.documentElement.scrollHeight : doc.documentElement.scrollWidth;
      const viewport = vertical ? frame.clientHeight : frame.clientWidth;
      totalPages = Math.max(1, Math.ceil(extent / viewport));
      currentPage = Math.min(currentPage, totalPages - 1);
      goToCurrentPage();
    });
  });
}

function goToCurrentPage() {
  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  if (!win || !doc) return;
  const vertical = getWritingMode(doc).startsWith("vertical");
  if (vertical) win.scrollTo({ top: currentPage * frame.clientHeight, left: 0, behavior: "instant" });
  else win.scrollTo({ left: currentPage * frame.clientWidth, top: 0, behavior: "instant" });
  updateProgress();
  savePosition();
}

function updateProgress() {
  const chapterCount = book?.spine.length || 1;
  const overall = ((currentSpineIndex + (currentPage + 1) / totalPages) / chapterCount) * 100;
  $("#progressText").textContent = `${Math.min(100, Math.max(0, Math.round(overall)))}%`;
  $("#previousButton").disabled = currentSpineIndex === 0 && currentPage === 0;
  $("#nextButton").disabled = currentSpineIndex === chapterCount - 1 && currentPage === totalPages - 1;
  const rtl = settings.pageDirection === "rtl";
  $("#previousButton").textContent = rtl ? "›" : "‹";
  $("#nextButton").textContent = rtl ? "‹" : "›";
}

function savePosition() {
  if (!book) return;
  const positions = loadJson(storageKeys.positions, {});
  positions[book.key] = { spine: currentSpineIndex, page: currentPage };
  localStorage.setItem(storageKeys.positions, JSON.stringify(positions));
}

async function renderChapter(index, page = 0) {
  currentSpineIndex = Math.max(0, Math.min(index, book.spine.length - 1));
  currentPage = Math.max(0, page);
  totalPages = 1;
  $("#loadingPanel").hidden = false;
  $("#readerError").hidden = true;
  frame.srcdoc = prepareChapter(book.spine[currentSpineIndex]);
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  $("#loadingPanel").hidden = true;
  applyReaderStyles();
}

async function movePage(delta) {
  if (!book) return;
  const target = currentPage + delta;
  if (target >= 0 && target < totalPages) { currentPage = target; goToCurrentPage(); return; }
  const nextSpine = currentSpineIndex + (delta > 0 ? 1 : -1);
  if (nextSpine < 0 || nextSpine >= book.spine.length) return;
  await renderChapter(nextSpine, delta > 0 ? 0 : Number.MAX_SAFE_INTEGER);
}

function revokeBookUrls() {
  if (book) book.urls.forEach((url) => URL.revokeObjectURL(url));
}

function syncSettingsForm() {
  $("#fontSize").value = settings.fontSize;
  $("#pageMargin").value = settings.pageMargin;
  $("#letterSpacing").value = settings.letterSpacing;
  $(`input[name="pageDirection"][value="${settings.pageDirection}"]`).checked = true;
  $("#fontSizeValue").value = `${settings.fontSize}px`;
  $("#pageMarginValue").value = `${settings.pageMargin}px`;
  $("#letterSpacingValue").value = `${Number(settings.letterSpacing).toFixed(2)}em`;
}

function updateSettings() {
  settings = {
    fontSize: Number($("#fontSize").value),
    pageMargin: Number($("#pageMargin").value),
    letterSpacing: Number($("#letterSpacing").value),
    pageDirection: $('input[name="pageDirection"]:checked').value
  };
  localStorage.setItem(storageKeys.settings, JSON.stringify(settings));
  syncSettingsForm();
  if (book) applyReaderStyles();
}

$("#epubInput").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  $("#startError").textContent = "";
  revokeBookUrls();
  try {
    book = await loadBook(file);
    $("#bookTitle").textContent = book.title;
    const saved = loadJson(storageKeys.positions, {})[book.key] || { spine: 0, page: 0 };
    showScreen("reader");
    await renderChapter(saved.spine, saved.page);
  } catch (error) {
    book = null;
    $("#startError").textContent = error instanceof Error ? error.message : "EPUBを開けませんでした。";
    showScreen("start");
  } finally { event.target.value = ""; }
});

$("#previousButton").addEventListener("click", () => movePage(-1));
$("#nextButton").addEventListener("click", () => movePage(1));
$("#settingsButton").addEventListener("click", () => { syncSettingsForm(); showScreen("settings"); });
$("#settingsBackButton").addEventListener("click", () => { showScreen("reader"); setTimeout(applyReaderStyles, 0); });
$("#closeBookButton").addEventListener("click", () => { savePosition(); revokeBookUrls(); book = null; frame.srcdoc = ""; showScreen("start"); });
$("#settingsForm").addEventListener("input", updateSettings);
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(applyReaderStyles, 120); });
syncSettingsForm();
