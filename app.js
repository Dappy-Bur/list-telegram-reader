import * as pdfjs from "./vendor/pdfjs/legacy/build/pdf.mjs";
import {localApi, readBookFile, readBookTextPages} from "./storage.js?v=6";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/legacy/build/pdf.worker.mjs", import.meta.url).href;
const $ = id => document.getElementById(id);
const tg = window.Telegram?.WebApp;
const initData = tg?.initData || "";
if (initData) { tg.ready(); tg.expand(); }
function updateSafeAreas() {
  for (const side of ["top", "bottom", "left", "right"]) {
    const system = Number(tg?.safeAreaInset?.[side]) || 0;
    const content = Number(tg?.contentSafeAreaInset?.[side]) || 0;
    document.documentElement.style.setProperty("--app-safe-" + side, Math.max(system, content) + "px");
  }
}
updateSafeAreas();
if (initData && tg?.onEvent) {
  for (const event of ["safeAreaChanged", "contentSafeAreaChanged", "fullscreenChanged", "viewportChanged"])
    tg.onEvent(event, updateSafeAreas);
}
const state = {
  books: [], notes: [], settings: {theme: "paper", brightness: 100, fontSize: 18, mode: "text", uiTheme: "light"},
  view: "library", book: null, pdf: null, textPages: null, page: 1, effectiveMode: "text", zoom: 100,
  openSeq: 0, renderSeq: 0, renderTask: null, noteContext: null, immersive: false
};
let toastTimer, settingsTimer, resizeTimer, chromeTimer, tapTimer, lastTap = 0, requestedFullscreen = false;
let progressQueue = Promise.resolve(), settingsQueue = Promise.resolve();

function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").hidden = true, 3500);
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}
function action(label, cls, fn, iconName) {
  const b = el("button", cls);
  b.type = "button";
  if (iconName) b.append(icon(iconName));
  if (label) b.append(document.createTextNode(label));
  b.addEventListener("click", fn);
  return b;
}
async function api(path, options = {}) {
  return localApi(path, options);
}
function json(method, data) {
  return {method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)};
}
function report(err) { console.error(err); toast(err.message || "Что-то пошло не так."); }
function show(view) {
  const previous = state.view;
  state.view = view;
  document.body.classList.toggle("reading", view === "reader");
  if (initData && tg?.isVersionAtLeast?.("8.0")) {
    try {
      if (view === "reader" && previous !== "reader" && !tg.isFullscreen) {
        tg.requestFullscreen(); requestedFullscreen = true;
      } else if (view !== "reader" && requestedFullscreen) {
        if (tg.isFullscreen) tg.exitFullscreen();
        requestedFullscreen = false;
      }
    } catch (_) {}
  }
  for (const name of ["library", "notes", "reader"]) $(name + "-view").hidden = name !== view;
  $("tab-library").classList.toggle("active", view !== "notes");
  $("tab-notes").classList.toggle("active", view === "notes");
  if (initData && tg?.BackButton) {
    if (view === "library") tg.BackButton.hide();
    else tg.BackButton.show();
  }
  window.scrollTo(0, 0);
}
function setChrome(visible, immersive = state.immersive) {
  clearTimeout(chromeTimer);
  state.immersive = immersive;
  $("reader-view").classList.toggle("chrome-hidden", !visible);
  if (!visible) {
    $("settings-panel").hidden = true;
    $("settings-toggle").setAttribute("aria-expanded", "false");
  }
}
function flashChrome() {
  if (!state.immersive) return;
  setChrome(true, true);
  chromeTimer = setTimeout(() => {
    if ($("settings-panel").hidden && !document.querySelector("dialog[open]")) setChrome(false, true);
  }, 2500);
}
function ask(title, text, label = "Удалить") {
  const dialog = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-dialog").querySelector('[value="confirm"]').textContent = label;
  dialog.returnValue = "";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), {once: true});
    dialog.showModal();
  });
}
const covers = ["#70439a", "#a14f85", "#62448f", "#8955aa", "#a85c86", "#59447e"];
function coverColor(id) {
  let hash = 0;
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return covers[hash % covers.length];
}
function renderLibrary() {
  const grid = $("book-grid");
  grid.replaceChildren();
  $("book-count").textContent = state.books.length;
  const query = $("book-search").value.trim().toLocaleLowerCase("ru");
  const books = state.books.filter(b => b.title.toLocaleLowerCase("ru").includes(query));
  $("empty-library").hidden = books.length > 0;
  const emptyTitle = $("empty-library").querySelector("h2");
  emptyTitle.textContent = query ? "Ничего не найдено" : "Здесь появятся книги";
  $("empty-upload").hidden = !!query;
  for (const book of books) {
    const card = el("article", "book-card");
    const cover = el("div", "cover");
    cover.style.setProperty("--cover", coverColor(book.id));
    if (book.cover) {
      const image = el("img", "cover-image"); image.src = book.cover; image.alt = "";
      image.style.setProperty("--cover-scale", (Number(book.coverScale) || 100) / 100);
      image.style.setProperty("--cover-x", (Number.isFinite(book.coverX) ? book.coverX : 50) + "%");
      image.style.setProperty("--cover-y", (Number.isFinite(book.coverY) ? book.coverY : 50) + "%"); cover.append(image);
    } else cover.append(el("span", "cover-title", book.title));
    const more = action("", "book-more", () => openBookMenu(book), "more");
    more.setAttribute("aria-label", "Действия с книгой " + book.title);
    cover.append(more);
    const body = el("div", "card-body");
    const percent = Math.round(book.page / book.pages * 100);
    const track = el("div", "progress-track");
    const fill = el("div", "progress-fill");
    fill.style.width = percent + "%";
    track.append(fill);
    const meta = el("div", "card-meta");
    meta.append(el("span", "", `${book.page} / ${book.pages} стр.`), el("span", "", percent + "%"));
    const actions = el("div", "card-actions");
    actions.append(action(book.page > 1 ? "Продолжить" : "Читать", "secondary", () => openBook(book.id).catch(report)));
    body.append(el("h3", "card-title", book.title), track, meta, actions);
    card.append(cover, body);
    grid.append(card);
  }
}
let selectedBook = null, shareFile = null, shareSeq = 0, shareUrl = null;
let draftCover = null, coverSeq = 0;
let draftCoverScale = 100, draftCoverX = 50, draftCoverY = 50;
const cropPointers = new Map();
let cropGesture = null;
let preparedBackup = null;
const readingNudgePhrases = [
  "Ты сегодня отлично справилась.",
  "У тебя здорово получается — продолжай в том же духе.",
  "Я восхищаюсь твоим упорством.",
  "Ты умеешь находить выход даже из сложных ситуаций.",
  "У тебя замечательный вкус.",
  "Ты очень внимательная и чуткая.",
  "С тобой рядом всё становится спокойнее.",
  "Ты правда многого добилась — гордись собой.",
  "У тебя прекрасное чувство юмора.",
  "Ты умеешь поддержать именно тогда, когда это нужно.",
  "В тебе много внутренней силы.",
  "Ты невероятно талантливая.",
  "Мне нравится, как ты смотришь на мир.",
  "Ты делаешь этот день чуточку лучше.",
  "У тебя доброе сердце.",
  "Ты смелее, чем сама иногда думаешь.",
  "Ты умеешь вдохновлять.",
  "У тебя получается даже то, что сначала казалось трудным.",
  "Ты очень искренняя — это ценно.",
  "Я замечаю, сколько старания ты вкладываешь.",
  "Ты красивая и внутри, и снаружи.",
  "Мне нравится твоя уверенность.",
  "Ты умеешь делать обычные моменты особенными.",
  "С тобой приятно говорить обо всём.",
  "Ты заслуживаешь похвалы за то, какая ты есть.",
  "Я очень рад, что ты есть в моей жизни.",
  "Думаю о тебе и улыбаюсь.",
  "Рядом с тобой мне хорошо.",
  "Ты — мой любимый человек.",
  "Даже обычный день становится лучше, когда я слышу тебя.",
  "Я скучаю по тебе, даже если мы недавно виделись.",
  "Хочу обнять тебя и никуда не отпускать.",
  "Спасибо, что делишь со мной свои дни.",
  "Мне нравится быть рядом с тобой.",
  "Ты делаешь мою жизнь теплее.",
  "Я люблю твой смех.",
  "С тобой мне можно быть собой.",
  "Ты — моё самое приятное уведомление.",
  "Мне повезло встретить тебя.",
  "Хочу, чтобы ты знала: я всегда на твоей стороне.",
  "Обнимаю тебя мысленно.",
  "Ты сегодня уже успела стать причиной моей улыбки.",
  "Мне нравится заботиться о тебе.",
  "Я выбирал бы тебя снова и снова.",
  "Пусть у тебя будет хороший день — ты этого заслуживаешь.",
  "Мне спокойно от одной мысли о тебе.",
  "Ты для меня очень важна.",
  "Хотел бы сейчас оказаться рядом.",
  "Я люблю наши маленькие общие моменты.",
  "Просто напоминаю: я тебя люблю.",
  "Здорово, что ты нашла время для книги.",
  "Ещё одна страница — и ты ближе к финалу.",
  "Ты отлично продвигаешься!",
  "Мне нравится, как ты погружаешься в историю.",
  "Сегодня ты подарила себе немного времени на чтение — это здорово.",
  "Книга явно попала тебе в настроение.",
  "Ты читаешь с таким увлечением — это здорово видеть.",
  "Отличный выбор книги!",
  "Ты уже прошла большой путь в этой истории.",
  "Каждая прочитанная страница — маленькая победа.",
  "Классно, что ты не бросаешь историю на полпути.",
  "Твоё любопытство к новым историям вдохновляет.",
  "Ты умеешь по-настоящему переживать за героев.",
  "Хорошее чтение — отличный способ отдохнуть.",
  "Ещё немного — и узнаешь, чем всё закончится."
];
let readingNudgeTimer = null, readingNudgeCloseTimer = null;
let readingActiveSince = 0, readingActiveElapsed = 0, readingNudgePages = 0, lastReadingNudge = "";

function readingClockActive() {
  return state.view === "reader" && !document.hidden && $("settings-panel").hidden && !document.querySelector("dialog[open]");
}
function startReadingNudgeSession() {
  clearInterval(readingNudgeTimer);
  readingActiveElapsed = 0;
  readingNudgePages = 0;
  readingActiveSince = readingClockActive() ? Date.now() : 0;
  readingNudgeTimer = setInterval(syncReadingNudgeClock, 1000);
  hideReadingNudge();
}
function stopReadingNudgeSession() {
  clearInterval(readingNudgeTimer);
  readingNudgeTimer = null;
  readingActiveSince = 0;
  hideReadingNudge();
}
function syncReadingNudgeClock() {
  const now = Date.now(), active = readingClockActive();
  if (active && !readingActiveSince) readingActiveSince = now;
  if (!active && readingActiveSince) {
    readingActiveElapsed += now - readingActiveSince;
    readingActiveSince = 0;
  }
  const elapsed = readingActiveElapsed + (active && readingActiveSince ? now - readingActiveSince : 0);
  if (active && elapsed >= 10 * 60 * 1000) showReadingNudge();
}
function recordReadingTurn() {
  readingNudgePages++;
  if (readingNudgePages >= 20) showReadingNudge();
}
function showReadingNudge() {
  const now = Date.now();
  readingActiveElapsed = 0;
  readingNudgePages = 0;
  readingActiveSince = readingClockActive() ? now : 0;
  const choices = readingNudgePhrases.filter(phrase => phrase !== lastReadingNudge);
  const phrase = choices[Math.floor(Math.random() * choices.length)];
  lastReadingNudge = phrase;
  $("reading-nudge-text").textContent = phrase;
  $("reading-nudge").hidden = false;
  clearTimeout(readingNudgeCloseTimer);
  readingNudgeCloseTimer = setTimeout(hideReadingNudge, 15000);
}
function hideReadingNudge() {
  clearTimeout(readingNudgeCloseTimer);
  readingNudgeCloseTimer = null;
  if ($("reading-nudge")) $("reading-nudge").hidden = true;
}
$("reading-nudge-close").onclick = hideReadingNudge;
function openBookMenu(book) {
  selectedBook = book; shareFile = null;
  const seq = ++shareSeq;
  $("book-menu-title").textContent = book.title;
  $("book-menu-progress").textContent = `Страница ${book.page} из ${book.pages} · ${Math.round(book.page / book.pages * 100)}%`;
  $("book-share").disabled = true;
  $("book-menu-dialog").showModal();
  readBookFile(book.id).then(blob => {
    if (seq !== shareSeq) return;
    const name = book.title.replace(/[\\/:*?"<>|]/g, "_") + "." + (book.format || "pdf");
    const mime = {pdf: "application/pdf", epub: "application/epub+zip", fb2: "application/xml", txt: "text/plain",
      html: "text/html", rtf: "application/rtf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}[book.format || "pdf"] || "application/octet-stream";
    shareFile = new File([blob], name, {type: mime});
    $("book-share").disabled = false;
  }).catch(report);
}
function openBookEditor(focusCover = false) {
  if (!selectedBook) return;
  $("book-menu-dialog").close();
  $("book-title-input").value = selectedBook.title;
  $("cover-input").value = "";
  draftCover = selectedBook.cover || null;
  draftCoverScale = Number(selectedBook.coverScale) || 100;
  draftCoverX = Number.isFinite(selectedBook.coverX) ? selectedBook.coverX : 50;
  draftCoverY = Number.isFinite(selectedBook.coverY) ? selectedBook.coverY : 50;
  ++coverSeq; renderCoverPreview();
  $("book-edit-dialog").showModal();
  if (!focusCover) $("book-title-input").focus();
}
function renderCoverPreview() {
  const preview = $("cover-preview"); preview.replaceChildren();
  if (draftCover) {
    const image = el("img", "cover-preview-image"); image.src = draftCover; image.alt = "Обложка";
    const frame = el("div", "cover-crop-frame"); frame.setAttribute("aria-hidden", "true");
    preview.append(image, frame); image.onload = () => updateCropImage();
  } else preview.append(el("span", "", "Обложка не выбрана"));
  $("remove-cover").disabled = !draftCover;
}
function updateCropImage() {
  const stage = $("cover-preview"), image = stage.querySelector(".cover-preview-image"), frame = stage.querySelector(".cover-crop-frame");
  if (!image || !frame || !image.naturalWidth) return;
  const stageRect = stage.getBoundingClientRect(), frameRect = frame.getBoundingClientRect();
  const x = frameRect.left - stageRect.left, y = frameRect.top - stageRect.top, fw = frameRect.width, fh = frameRect.height;
  const ratio = image.naturalWidth / image.naturalHeight;
  let w = fw, h = fw / ratio;
  if (h < fh) { h = fh; w = fh * ratio; }
  w *= draftCoverScale / 100; h *= draftCoverScale / 100;
  const overflowX = Math.max(0, w - fw), overflowY = Math.max(0, h - fh);
  image.style.width = w + "px"; image.style.height = h + "px";
  image.style.left = (x - overflowX * draftCoverX / 100) + "px";
  image.style.top = (y - overflowY * draftCoverY / 100) + "px";
  image.dataset.overflowX = overflowX; image.dataset.overflowY = overflowY;
}
function setCropTransformAt(scale, clientX, clientY, anchorX, anchorY) {
  const stage = $("cover-preview"), image = stage.querySelector(".cover-preview-image"), frame = stage.querySelector(".cover-crop-frame");
  if (!image || !frame || !image.naturalWidth) return;
  const oldRect = image.getBoundingClientRect(), frameRect = frame.getBoundingClientRect();
  const x = Number.isFinite(clientX) ? clientX : frameRect.left + frameRect.width / 2;
  const y = Number.isFinite(clientY) ? clientY : frameRect.top + frameRect.height / 2;
  const sourceX = Number.isFinite(anchorX) ? anchorX : Math.max(0, Math.min(1, (x - oldRect.left) / oldRect.width));
  const sourceY = Number.isFinite(anchorY) ? anchorY : Math.max(0, Math.min(1, (y - oldRect.top) / oldRect.height));
  draftCoverScale = Math.max(100, Math.min(240, scale));
  updateCropImage();
  const nextRect = image.getBoundingClientRect(), nextFrame = frame.getBoundingClientRect();
  const overflowX = Math.max(0, nextRect.width - nextFrame.width), overflowY = Math.max(0, nextRect.height - nextFrame.height);
  if (overflowX) draftCoverX = Math.max(0, Math.min(100, (nextFrame.left - (x - sourceX * nextRect.width)) / overflowX * 100));
  if (overflowY) draftCoverY = Math.max(0, Math.min(100, (nextFrame.top - (y - sourceY * nextRect.height)) / overflowY * 100));
  updateCropImage();
}
function startCropGesture() {
  const points = [...cropPointers.entries()].slice(0, 2);
  if (!points.length) { cropGesture = null; return; }
  if (points.length === 1) {
    const [id, point] = points[0]; cropGesture = {type: "pan", id, x: point.x, y: point.y}; return;
  }
  const [[id1, a], [id2, b]] = points;
  const image = $("cover-preview").querySelector(".cover-preview-image");
  if (!image) { cropGesture = null; return; }
  const rect = image.getBoundingClientRect(), centerX = (a.x + b.x) / 2, centerY = (a.y + b.y) / 2;
  cropGesture = {type: "pinch", ids: [id1, id2], distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    scale: draftCoverScale, anchorX: Math.max(0, Math.min(1, (centerX - rect.left) / rect.width)),
    anchorY: Math.max(0, Math.min(1, (centerY - rect.top) / rect.height))};
}
const cropStage = $("cover-preview");
cropStage.onpointerdown = e => {
  if (!draftCover || (e.pointerType === "mouse" && e.button !== 0)) return;
  cropPointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
  cropStage.setPointerCapture(e.pointerId); startCropGesture(); e.preventDefault();
};
cropStage.onpointermove = e => {
  if (!cropPointers.has(e.pointerId)) return;
  cropPointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
  if (cropGesture?.type === "pinch" && cropGesture.ids.every(id => cropPointers.has(id))) {
    const a = cropPointers.get(cropGesture.ids[0]), b = cropPointers.get(cropGesture.ids[1]);
    const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    setCropTransformAt(cropGesture.scale * distance / cropGesture.distance, (a.x + b.x) / 2, (a.y + b.y) / 2,
      cropGesture.anchorX, cropGesture.anchorY);
    e.preventDefault(); return;
  }
  if (cropGesture?.type !== "pan" || cropGesture.id !== e.pointerId) return;
  const image = cropStage.querySelector(".cover-preview-image"); if (!image) return;
  const ox = Number(image.dataset.overflowX), oy = Number(image.dataset.overflowY);
  if (ox > 0) draftCoverX = Math.max(0, Math.min(100, draftCoverX - (e.clientX - cropGesture.x) / ox * 100));
  if (oy > 0) draftCoverY = Math.max(0, Math.min(100, draftCoverY - (e.clientY - cropGesture.y) / oy * 100));
  cropGesture.x = e.clientX; cropGesture.y = e.clientY; updateCropImage(); e.preventDefault();
};
function endCropPointer(e) { cropPointers.delete(e.pointerId); startCropGesture(); }
cropStage.onpointerup = cropStage.onpointercancel = endCropPointer;
cropStage.onwheel = e => { if (!draftCover) return; e.preventDefault(); setCropTransformAt(draftCoverScale + (e.deltaY < 0 ? 10 : -10), e.clientX, e.clientY); };
cropStage.ondblclick = e => { if (draftCover) { e.preventDefault(); setCropTransformAt(draftCoverScale + 10, e.clientX, e.clientY); } };
$("cover-zoom-in").onclick = () => { draftCoverScale = Math.min(240,draftCoverScale+10); updateCropImage(); };
$("cover-zoom-out").onclick = () => { draftCoverScale = Math.max(100,draftCoverScale-10); updateCropImage(); };
$("cover-reset").onclick = () => { draftCoverScale=100; draftCoverX=50; draftCoverY=50; updateCropImage(); };
async function prepareCover(file) {
  if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 10 * 1024 * 1024)
    throw new Error("Выберите JPG, PNG или WebP до 10 МБ.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image(); image.src = url; await image.decode();
    const scale = Math.min(1, 480 / image.width, 640 / image.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", .82);
  } finally { URL.revokeObjectURL(url); }
}
$("book-rename").onclick = () => openBookEditor();
$("book-cover").onclick = () => openBookEditor(true);
$("choose-cover").onclick = () => $("cover-input").click();
$("remove-cover").onclick = () => { ++coverSeq; draftCover = null; draftCoverScale = 100; draftCoverX = 50; draftCoverY = 50; renderCoverPreview(); };
$("cover-input").onchange = async e => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const seq = ++coverSeq;
  const save = $("book-edit-form").querySelector('[type="submit"]'); save.disabled = true;
  try {
    const cover = await prepareCover(file);
    if (seq === coverSeq) { draftCover = cover; renderCoverPreview(); }
  } catch (error) { report(error); } finally { save.disabled = false; }
};
$("book-edit-form").onsubmit = async e => {
  e.preventDefault();
  const title = $("book-title-input").value.trim();
  if (!selectedBook || !title) return;
  try {
    await api("/books/" + selectedBook.id, json("PATCH", {title, cover: draftCover, coverScale:draftCoverScale, coverX:draftCoverX, coverY:draftCoverY}));
    $("book-edit-dialog").close(); await loadLibrary(); toast("Изменения сохранены.");
  } catch (error) { report(error); }
};
$("book-delete").onclick = async () => {
  const book = selectedBook; if (!book) return;
  $("book-menu-dialog").close();
  if (!await ask("Удалить книгу?", `«${book.title}» и все её заметки будут удалены.`)) return;
  try { await api("/books/" + book.id, {method:"DELETE"}); await loadLibrary(); toast("Книга удалена."); }
  catch (error) { report(error); }
};
$("book-progress").onclick = () => {
  const book = selectedBook; if (!book) return;
  $("book-menu-dialog").close();
  const percent = Math.round(book.page / book.pages * 100);
  $("book-info-title").textContent = book.title;
  $("book-info-text").textContent = `Прочитано ${percent}% · страница ${book.page} из ${book.pages}`;
  $("book-info-fill").style.width = percent + "%";
  $("book-info-dialog").showModal();
};
$("book-info-read").onclick = () => {
  $("book-info-dialog").close();
  if (selectedBook) openBook(selectedBook.id).catch(report);
};
function showShareFallback() {
  if (!shareFile) return;
  $("book-menu-dialog").close();
  if (shareUrl) URL.revokeObjectURL(shareUrl);
  shareUrl = URL.createObjectURL(shareFile);
  $("save-shared-file").href = shareUrl;
  $("save-shared-file").download = shareFile.name;
  $("save-shared-file").textContent = "Сохранить файл";
  $("share-dialog").showModal();
}
$("book-share").onclick = async () => {
  if (!shareFile) return;
  const data = {files: [shareFile]};
  if (navigator.share && navigator.canShare?.(data)) {
    try { await navigator.share(data); $("book-menu-dialog").close(); return; }
    catch (error) { if (error.name === "AbortError") return; }
  }
  showShareFallback();
};
$("share-dialog").addEventListener("close", () => {
  if (shareUrl) { URL.revokeObjectURL(shareUrl); shareUrl = null; }
});
document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => $(b.dataset.close).close());
async function loadLibrary() {
  state.books = await api("/books");
  renderLibrary();
}
async function goLibrary() {
  clearTimeout(tapTimer); clearTimeout(chromeTimer);
  stopReadingNudgeSession();
  state.openSeq++;
  state.renderSeq++;
  if (state.renderTask) { try { state.renderTask.cancel(); } catch (_) {} state.renderTask = null; }
  if (state.pdf) { const pdf = state.pdf; state.pdf = null; pdf.loadingTask.destroy().catch(() => {}); }
  state.book = null;
  state.textPages = null;
  $("settings-panel").hidden = true;
  $("settings-toggle").setAttribute("aria-expanded", "false");
  show("library");
  await progressQueue;
  await loadLibrary();
}
async function goNotes() {
  clearTimeout(tapTimer); clearTimeout(chromeTimer);
  stopReadingNudgeSession();
  if (state.view === "reader") {
    state.openSeq++; state.renderSeq++;
    if (state.renderTask) { try { state.renderTask.cancel(); } catch (_) {} state.renderTask = null; }
    if (state.pdf) { const pdf = state.pdf; state.pdf = null; pdf.loadingTask.destroy().catch(() => {}); }
    state.book = null; state.textPages = null;
  }
  show("notes");
  state.notes = await api("/notes");
  renderNotes();
}
function noteCard(note, compact = false) {
  const card = el("article", "note-card");
  card.append(el("div", "note-meta", `${note.book_title} · стр. ${note.page}`), el("p", "", note.text));
  const actions = el("div", "note-actions");
  if (!compact) actions.append(action("К странице", "secondary", () => openBook(note.book_id, note.page).catch(report), "next"));
  actions.append(action("Изменить", "secondary", () => editNote(note), "edit"));
  actions.append(action("Удалить", "secondary", async () => {
    if (!await ask("Удалить заметку?", "Это действие нельзя отменить.")) return;
    try { await api("/notes/" + note.id, {method: "DELETE"}); await refreshNotes(); toast("Заметка удалена."); }
    catch (e) { report(e); }
  }, "trash"));
  card.append(actions);
  return card;
}
function renderNotes() {
  $("notes-list").replaceChildren(...state.notes.map(n => noteCard(n)));
  $("empty-notes").hidden = state.notes.length > 0;
}
async function refreshNotes() {
  if (state.view === "notes") { state.notes = await api("/notes"); renderNotes(); }
  if (state.view === "reader" && state.book) await renderPageNotes();
}
async function renderPageNotes() {
  const bookId = state.book?.id, page = state.page;
  if (!bookId) return;
  const notes = await api("/books/" + bookId + "/notes");
  if (state.view !== "reader" || state.book?.id !== bookId || state.page !== page) return;
  const current = notes.filter(n => n.page === page);
  const area = $("page-notes");
  area.replaceChildren();
  if (current.length) area.append(el("h3", "", "Заметки к странице"));
  area.append(...current.map(n => noteCard(n, true)));
}
function editNote(note = null) {
  if (!note && !state.book) return;
  state.noteContext = note ? {id: note.id} : {bookId: state.book.id, page: state.page};
  $("note-heading").textContent = note ? "Изменить заметку" : "Новая заметка";
  $("note-context").textContent = note ? `${note.book_title} · стр. ${note.page}` : `${state.book.title} · стр. ${state.page}`;
  $("note-text").value = note?.text || "";
  $("note-dialog").showModal();
  $("note-text").focus();
}
$("note-form").addEventListener("submit", async event => {
  event.preventDefault();
  const ctx = state.noteContext, text = $("note-text").value.trim();
  if (!ctx || !text) return;
  try {
    if (ctx.id) await api("/notes/" + ctx.id, json("PATCH", {text}));
    else await api("/books/" + ctx.bookId + "/notes", json("POST", {page: ctx.page, text}));
    $("note-dialog").close();
    await refreshNotes();
    toast("Заметка сохранена.");
  } catch (e) { report(e); }
});
$("cancel-note").onclick = () => $("note-dialog").close();

async function upload(file) {
  if (!file) return;
  if (!/\.(pdf|epub|fb2|txt|html?|rtf|docx)$/i.test(file.name)) {
    toast(/\.doc$/i.test(file.name) ? "Формат DOC не поддерживается. Сохраните как DOCX, RTF или HTML." : "Поддерживаются PDF, EPUB, FB2, DOCX, RTF, HTML и TXT."); return;
  }
  const btn = $("upload-button");
  btn.disabled = true;
  try {
    toast("Загружаем книгу…");
    const book = await api("/books", {method: "POST", headers: {
      "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(file.name)
    }, body: file});
    await loadLibrary();
    toast("Книга добавлена.");
    await openBook(book.id);
  } catch (e) { report(e); }
  finally { btn.disabled = false; $("file-input").value = ""; }
}
$("upload-button").onclick = $("empty-upload").onclick = () => $("file-input").click();
$("file-input").onchange = e => upload(e.target.files[0]);

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
function backupFileName() {
  return "chitalka-save-" + new Date().toISOString().slice(0, 10) + ".json";
}
function backupPickerOptions(name) {
  return {suggestedName: name, types: [{description: "Сейв читалки", accept: {"application/json": [".json"]}}]};
}
async function buildBackup() {
  const books = await api("/books"), notes = await api("/notes");
  const entries = [];
  for (const book of books) entries.push({...book, pdf: await encodeFile(await readBookFile(book.id)), notes: notes.filter(n => n.book_id === book.id)});
  return new Blob([JSON.stringify({format: "list-backup-v1", books: entries})], {type: "application/json"});
}
function showBackupDialog(blob, name) {
  if (preparedBackup?.url) URL.revokeObjectURL(preparedBackup.url);
  const url = URL.createObjectURL(blob);
  preparedBackup = {blob, name, url};
  $("backup-download").href = url;
  $("backup-download").download = name;
  $("backup-download").textContent = typeof window.showSaveFilePicker === "function"
    ? "Выбрать место и сохранить сейв"
    : "Скачать сейв на устройство";
  $("backup-filename").textContent = name;
  $("backup-dialog-hint").textContent = typeof window.showSaveFilePicker === "function"
    ? "Файл включает книги, обложки, заметки и прогресс чтения. Нажмите кнопку, чтобы выбрать папку и сохранить сейв."
    : "Файл включает книги, обложки, заметки и прогресс чтения. Нажмите кнопку скачивания. Если Telegram не начнёт загрузку, его встроенный просмотрщик блокирует сохранение файлов.";
  $("backup-dialog").showModal();
}
async function writeBackupToHandle(handle, blob) {
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
}
$("export-backup").onclick = async () => {
  const button = $("export-backup"); button.disabled = true;
  const name = backupFileName();
  let pickerPromise = null;
  if (typeof window.showSaveFilePicker === "function") {
    try { pickerPromise = window.showSaveFilePicker(backupPickerOptions(name)); }
    catch (e) { pickerPromise = Promise.reject(e); }
  }
  try {
    let handle = null;
    if (pickerPromise) {
      try { handle = await pickerPromise; }
      catch (e) {
        if (e?.name === "AbortError") return;
        console.warn("Save picker unavailable; showing the download link instead.", e);
      }
    }
    const blob = await buildBackup();
    if (handle) {
      await writeBackupToHandle(handle, blob);
      toast("Сейв сохранён: " + name);
    } else showBackupDialog(blob, name);
  } catch (e) { report(e); } finally { button.disabled = false; }
};
$("backup-download").onclick = async event => {
  if (!preparedBackup) { event.preventDefault(); toast("Сначала нажмите «Сделать сейв»."); return; }
  if (typeof window.showSaveFilePicker !== "function") return;
  event.preventDefault();
  try {
    const handle = await window.showSaveFilePicker(backupPickerOptions(preparedBackup.name));
    await writeBackupToHandle(handle, preparedBackup.blob);
    toast("Сейв сохранён: " + preparedBackup.name);
  } catch (e) {
    if (e?.name !== "AbortError") { console.error(e); toast("Telegram не открыл окно сохранения. Встроенный просмотрщик может блокировать скачивание файлов."); }
  }
};
$("backup-dialog").addEventListener("close", () => {
  const url = preparedBackup?.url;
  if (url) setTimeout(() => URL.revokeObjectURL(url), 60000);
});
$("import-backup").onclick = () => $("backup-input").click();
$("backup-input").onchange = async e => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  try {
    if (file.size > 200 * 1024 * 1024) throw new Error("Копия слишком большая для импорта.");
    const backup = JSON.parse(await file.text());
    if (backup.format !== "list-backup-v1" || !Array.isArray(backup.books) || backup.books.length > 500) throw new Error("Неверный формат копии.");
    if (!await ask("Восстановить копию?", "Книги и заметки будут добавлены к текущим. Повторный импорт создаст дубликаты.", "Добавить")) return;
    for (const entry of backup.books) {
      if (typeof entry.title !== "string" || typeof entry.pdf !== "string" || !Array.isArray(entry.notes)) throw new Error("Неверная запись в копии.");
      const binary = atob(entry.pdf), bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      const format = ["pdf","epub","fb2","txt","html","rtf","docx"].includes(entry.format) ? entry.format : "pdf";
      const name = entry.title.slice(0, 180) + "." + format;
      const book = await api("/books", {method: "POST", headers: {"X-File-Name": encodeURIComponent(name)}, body: new Blob([bytes], {type: format === "pdf" ? "application/pdf" : "application/octet-stream"})});
      if (Number.isInteger(entry.page) && entry.page >= 1 && entry.page <= book.pages) await api("/books/" + book.id, json("PATCH", {page: entry.page}));
      if (typeof entry.cover === "string" && entry.cover.length <= 700000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(entry.cover))
        await api("/books/" + book.id, json("PATCH", {cover: entry.cover, coverScale:entry.coverScale, coverX:entry.coverX, coverY:entry.coverY}));
      for (const note of entry.notes) {
        if (Number.isInteger(note.page) && note.page >= 1 && note.page <= book.pages && typeof note.text === "string")
          await api("/books/" + book.id + "/notes", json("POST", {page: note.page, text: note.text}));
      }
    }
    toast("Копия восстановлена.");
  } catch (e) { report(e); } finally { await loadLibrary().catch(report); }
};
document.addEventListener("dragover", e => { if (state.view === "library") e.preventDefault(); });
document.addEventListener("drop", e => {
  if (state.view === "library") { e.preventDefault(); upload(e.dataTransfer.files[0]); }
});

async function openBook(id, requestedPage = null) {
  const book = state.books.find(b => b.id === id);
  if (!book) { toast("Книга не найдена."); return; }
  const seq = ++state.openSeq;
  state.renderSeq++;
  if (state.renderTask) { try { state.renderTask.cancel(); } catch (_) {} state.renderTask = null; }
  if (state.pdf) { const old = state.pdf; state.pdf = null; old.loadingTask.destroy().catch(() => {}); }
  state.textPages = null;
  state.book = book;
  state.page = Math.max(1, Math.min(book.pages, Number(requestedPage) || book.page));
  state.segment = Math.max(0, Math.trunc(Number(book.segment) || 0));
  state.zoom = 100;
  setChrome(true, false);
  $("reader-title").textContent = book.title;
  $("page-content").replaceChildren(el("p", "subtitle", "Открываем книгу…"));
  $("page-notes").replaceChildren();
  $("settings-panel").hidden = true;
  $("settings-toggle").setAttribute("aria-expanded", "false");
  show("reader");
  startReadingNudgeSession();
  $("reading-surface").scrollTop = 0;
  $("reading-surface").scrollLeft = 0;
  applySettings();
  updateControls();
  try {
    if (book.format && book.format !== "pdf") {
      state.textPages = await readBookTextPages(id);
      if (seq !== state.openSeq) return;
      if (!state.textPages.length) throw new Error("Не найден сохранённый текст этой книги. Удалите её и добавьте файл ещё раз.");
      await renderPage(); setTextColumn(state.segment); await renderPageNotes(); return;
    }
    const bytes = new Uint8Array(await (await readBookFile(id)).arrayBuffer());
    if (seq !== state.openSeq) return;
    const asset = path => new URL("./vendor/pdfjs/" + path, import.meta.url).href;
    const pdf = await pdfjs.getDocument({data: bytes, isEvalSupported: false, cMapUrl: asset("cmaps/"),
      cMapPacked: true, standardFontDataUrl: asset("standard_fonts/"), wasmUrl: asset("wasm/")}).promise;
    if (seq !== state.openSeq) { await pdf.loadingTask.destroy(); return; }
    state.pdf = pdf;
    await renderPage();
    setTextColumn(state.segment);
    await renderPageNotes();
  } catch (e) {
    if (seq === state.openSeq) {
      $("page-content").replaceChildren(el("p", "", "Не удалось открыть книгу."));
      report(e);
    }
  }
}
function saveProgress() {
  if (!state.book) return;
  const id = state.book.id, page = state.page, segment = textColumns().current;
  state.book.page = page;
  state.book.segment = segment;
  progressQueue = progressQueue.catch(() => {}).then(() =>
    api("/books/" + id, {...json("PATCH", {page, segment}), keepalive: true})
  ).catch(report);
}
function updateControls() {
  const total = state.book?.pages || 1;
  const columns = textColumns();
  $("page-current").textContent = state.page;
  $("page-input").value = state.page;
  $("page-input").max = total;
  $("page-segment").hidden = columns.total <= 1;
  $("page-segment").textContent = `${columns.current + 1}/${columns.total}`;
  $("page-total").textContent = "из " + total;
  $("prev-page").disabled = state.page <= 1 && columns.current === 0;
  $("next-page").disabled = state.page >= total && columns.current >= columns.total - 1;
  const percent = Math.round(((state.page - 1 + columns.current / columns.total) / total) * 100);
  $("reader-progress").firstElementChild.style.width = percent + "%";
  $("reader-progress").setAttribute("aria-valuenow", percent);
  $("reader-progress").setAttribute("aria-valuetext", `Страница ${state.page} из ${total}`);
}
function textColumns() {
  const text = $("page-content")?.querySelector(".reading-text");
  if (!text || state.effectiveMode !== "text" || text.clientWidth <= 0) return {element:null,current:0,total:1};
  const width = text.clientWidth;
  const total = Math.max(1, Math.round(text.scrollWidth / width));
  const current = Math.max(0, Math.min(total - 1, Math.round(text.scrollLeft / width)));
  return {element:text,current,total};
}
function setTextColumn(index) {
  const columns = textColumns();
  if (!columns.element) return;
  const column = Math.max(0, Math.min(columns.total - 1, index));
  columns.element.scrollTo({left:column * columns.element.clientWidth, behavior:"instant"});
  updateControls(); saveProgress();
}
async function turnPage(direction) {
  const columns = textColumns();
  if (direction > 0 && (columns.current < columns.total - 1 || state.page < (state.book?.pages || 0))) recordReadingTurn();
  if (direction > 0 && columns.current < columns.total - 1) {
    setTextColumn(columns.current + 1); return;
  }
  if (direction < 0 && columns.current > 0) {
    setTextColumn(columns.current - 1); return;
  }
  const page = state.page + direction;
  if (page < 1 || page > (state.book?.pages || 0)) return;
  await goPage(page, direction < 0 ? "last" : "first");
}
async function goPage(page, segment = "first") {
  if (!state.book || (!state.pdf && !state.textPages)) return;
  page = Math.max(1, Math.min(state.book.pages, Math.trunc(Number(page) || 1)));
  if (page === state.page) { updateControls(); return; }
  state.page = page;
  $("reading-surface").scrollTop = 0;
  $("reading-surface").scrollLeft = 0;
  flashChrome();
  await renderPage();
  if (segment === "last") {
    const columns = textColumns();
    if (columns.element) columns.element.scrollTo({left:columns.element.scrollWidth,behavior:"instant"});
  }
  updateControls(); saveProgress();
  await renderPageNotes();
}
function textParagraphs(items) {
  const paragraphs = [];
  let text = "", previousY = null, previousHeight = 0, lineEnded = false;
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const y = item.transform?.[5], height = Math.abs(item.height || 0);
    if (lineEnded && previousY !== null && y !== undefined &&
        Math.abs(y - previousY) > Math.max(10, previousHeight * 1.65) && text.trim()) {
      paragraphs.push(text.trim()); text = "";
    }
    const str = item.str;
    if (str) {
      if (text && !/\s$/.test(text) && !/^[,.;:!?%)»]/.test(str)) text += " ";
      text += str;
      previousY = y ?? previousY;
      previousHeight = height || previousHeight;
    }
    lineEnded = !!item.hasEOL;
  }
  if (text.trim()) paragraphs.push(text.trim());
  return paragraphs;
}
async function renderPage() {
  if (state.textPages) {
    const content = $("page-content"); content.className = "page-content";
    const text = el("div", "reading-text");
    const paragraphs = (state.textPages[state.page - 1] || "").split(/\n\s*\n/).filter(Boolean);
    text.append(...paragraphs.map(p => el("p", "", p)));
    content.replaceChildren(text); state.effectiveMode = "text"; applySettings(); updateControls(); return;
  }
  if (!state.pdf) return;
  const seq = ++state.renderSeq, pageNumber = state.page, pdf = state.pdf;
  if (state.renderTask) { try { state.renderTask.cancel(); } catch (_) {} state.renderTask = null; }
  const content = $("page-content");
  content.className = "page-content";
  content.replaceChildren(el("p", "subtitle", "Загрузка страницы…"));
  try {
    const page = await pdf.getPage(pageNumber);
    if (seq !== state.renderSeq) return;
    let mode = state.settings.mode;
    if (mode === "text") {
      const data = await page.getTextContent();
      if (seq !== state.renderSeq) return;
      const paragraphs = textParagraphs(data.items);
      if (paragraphs.join("").trim().length > 0) {
        const text = el("div", "reading-text");
        text.append(...paragraphs.map(p => el("p", "", p)));
        content.replaceChildren(text);
      } else {
        mode = "pdf";
        toast("На странице нет текстового слоя. Показан оригинал.");
      }
    }
    state.effectiveMode = mode;
    applySettings();
    if (mode === "pdf") {
      content.className = "page-content pdf-content";
      const canvas = el("canvas");
      content.replaceChildren(canvas);
      const base = page.getViewport({scale: 1});
      const surface = $("reading-surface");
      const padding = getComputedStyle(content);
      const width = Math.max(100, surface.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight));
      const height = Math.max(100, surface.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom));
      const fit = Math.min(width / base.width, height / base.height);
      const viewport = page.getViewport({scale: fit * state.zoom / 100});
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16000000 / (viewport.width * viewport.height)));
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = viewport.width + "px";
      canvas.style.height = viewport.height + "px";
      const task = page.render({canvasContext: canvas.getContext("2d"), viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null});
      state.renderTask = task;
      await task.promise;
      if (seq === state.renderSeq) state.renderTask = null;
    }
  } catch (e) {
    if (seq !== state.renderSeq || e.name === "RenderingCancelledException") return;
    content.replaceChildren(el("p", "", "Не удалось отобразить страницу."));
    report(e);
  }
}
const pagesPerGroup = 60;
let pageGroup = 0;
function renderPageGrid() {
  const total = state.book?.pages || 1, groups = Math.ceil(total / pagesPerGroup);
  pageGroup = Math.max(0, Math.min(groups - 1, pageGroup));
  const first = pageGroup * pagesPerGroup + 1, last = Math.min(total, first + pagesPerGroup - 1);
  $("page-group-label").textContent = `${first}–${last} из ${total}`;
  $("page-group-prev").disabled = pageGroup === 0;
  $("page-group-next").disabled = pageGroup >= groups - 1;
  const grid = $("page-grid"); grid.replaceChildren();
  for (let n = first; n <= last; n++) {
    const b = action(String(n), "page-number" + (n === state.page ? " selected" : ""), () => {
      $("page-dialog").close(); goPage(n).catch(report);
    });
    b.setAttribute("aria-label", "Страница " + n);
    if (n === state.page) b.setAttribute("aria-current", "page");
    grid.append(b);
  }
  grid.scrollTop = 0;
}
$("page-picker").onclick = () => {
  if (!state.book) return;
  pageGroup = Math.floor((state.page - 1) / pagesPerGroup);
  $("page-input").value = state.page; $("page-input").max = state.book.pages;
  renderPageGrid(); $("page-dialog").showModal();
  requestAnimationFrame(() => {
    const grid = $("page-grid"), current = grid.querySelector(".selected");
    if (current) grid.scrollTop = Math.max(0, current.offsetTop - grid.clientHeight / 2);
  });
};
$("page-group-prev").onclick = () => { pageGroup--; renderPageGrid(); };
$("page-group-next").onclick = () => { pageGroup++; renderPageGrid(); };
$("page-form").onsubmit = e => {
  e.preventDefault();
  const page = Number($("page-input").value);
  if (!Number.isInteger(page) || page < 1 || page > (state.book?.pages || 0)) return;
  $("page-dialog").close(); goPage(page).catch(report);
};
$("prev-page").onclick = () => turnPage(-1).catch(report);
$("next-page").onclick = () => turnPage(1).catch(report);
document.addEventListener("keydown", e => {
  if (state.view !== "reader" || /INPUT|TEXTAREA|BUTTON/.test(e.target.tagName) || document.querySelector("dialog[open]")) return;
  if (e.key === "ArrowLeft") turnPage(-1).catch(report);
  if (e.key === "ArrowRight") turnPage(1).catch(report);
});
$("add-note").onclick = () => editNote();
$("settings-toggle").onclick = () => {
  clearTimeout(chromeTimer);
  const panel = $("settings-panel");
  panel.hidden = !panel.hidden;
  $("settings-toggle").setAttribute("aria-expanded", String(!panel.hidden));
};
function applySettings() {
  const s = state.settings;
  document.documentElement.dataset.uiTheme = s.uiTheme || "light";
  $("reader-view").dataset.uiTheme = s.uiTheme || "light";
  const dark = s.uiTheme === "dark";
  if (initData) {
    try {
      tg.setHeaderColor(dark ? "#241c30" : "#faf5ff");
      tg.setBackgroundColor(dark ? "#1b1524" : "#f6effc");
    } catch (_) {}
  }
  const themeButton = $("ui-theme-toggle");
  themeButton.querySelector("use").setAttribute("href", dark ? "#i-sun" : "#i-moon");
  themeButton.setAttribute("aria-label", dark ? "Включить светлый интерфейс" : "Включить тёмный интерфейс");
  themeButton.title = dark ? "Светлый интерфейс" : "Тёмный интерфейс";
  $("reader-ui-theme").textContent = dark ? "Светлый режим" : "Тёмный режим";
  $("reader-view").dataset.theme = s.theme;
  $("reading-surface").className = "reading-surface " + s.theme + (state.zoom > 100 && state.effectiveMode === "pdf" ? " zoomed" : "");
  $("reading-surface").style.setProperty("--brightness", s.brightness / 100);
  $("reading-surface").style.setProperty("--font-size", s.fontSize + "px");
  $("brightness").value = s.brightness;
  $("brightness-value").textContent = s.brightness + "%";
  document.querySelectorAll("[data-theme]").forEach(b => {
    b.classList.toggle("selected", b.dataset.theme === s.theme);
    b.setAttribute("aria-pressed", String(b.dataset.theme === s.theme));
  });
  document.querySelectorAll("[data-mode]").forEach(b => {
    const active = state.textPages ? b.dataset.mode === "text" : b.dataset.mode === s.mode;
    b.classList.toggle("selected", active);
    b.setAttribute("aria-pressed", String(active));
    b.disabled = !!state.textPages && b.dataset.mode === "pdf";
  });
  const pdfMode = state.effectiveMode === "pdf";
  $("size-label").textContent = pdfMode ? "Масштаб PDF" : "Размер текста";
  $("size-value").textContent = pdfMode ? state.zoom + "%" : s.fontSize;
  $("size-minus").disabled = pdfMode ? state.zoom <= 75 : s.fontSize <= 12;
  $("size-plus").disabled = pdfMode ? state.zoom >= 200 : s.fontSize >= 36;
}
function queueSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(flushSettings, 250);
}
function flushSettings() {
  if (!settingsTimer) return;
  clearTimeout(settingsTimer);
  settingsTimer = null;
  const values = {...state.settings};
  settingsQueue = settingsQueue.catch(() => {}).then(() =>
    api("/settings", {...json("PATCH", values), keepalive: true})
  ).catch(report);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flushSettings();
  syncReadingNudgeClock();
});
window.addEventListener("pagehide", flushSettings);
function toggleUiTheme() {
  state.settings.uiTheme = state.settings.uiTheme === "dark" ? "light" : "dark";
  applySettings(); queueSettings();
}
$("ui-theme-toggle").onclick = $("reader-ui-theme").onclick = toggleUiTheme;
document.querySelectorAll("[data-theme]").forEach(b => b.onclick = () => {
  state.settings.theme = b.dataset.theme; applySettings(); queueSettings();
});
document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => {
  if (state.textPages && b.dataset.mode === "pdf") { toast("Для этой книги доступен текстовый режим."); return; }
  state.settings.mode = b.dataset.mode; state.effectiveMode = b.dataset.mode;
  applySettings(); queueSettings(); renderPage().catch(report);
});
$("brightness").oninput = e => {
  state.settings.brightness = Number(e.target.value); applySettings(); queueSettings();
};
function resizeText(delta) {
  if (state.effectiveMode === "pdf") {
    state.zoom = Math.max(75, Math.min(200, state.zoom + delta * 5));
    applySettings(); renderPage().catch(report);
  } else {
    state.settings.fontSize = Math.max(12, Math.min(36, state.settings.fontSize + delta));
    applySettings(); queueSettings();
  }
}
$("size-minus").onclick = () => resizeText(-1);
$("size-plus").onclick = () => resizeText(1);
$("hide-chrome").onclick = () => setChrome(false, true);
$("show-chrome").onclick = () => setChrome(true, false);
let touchOrigin = null, suppressTapUntil = 0, lastTouchTap = null;
const surface = $("reading-surface");
surface.addEventListener("touchstart", e => {
  if (e.touches.length !== 1 || e.target.closest("button, input, textarea")) { touchOrigin = null; return; }
  touchOrigin = {x: e.touches[0].clientX, y: e.touches[0].clientY, time: Date.now()};
}, {passive: true});
surface.addEventListener("touchend", e => {
  if (!touchOrigin || !e.changedTouches.length) return;
  const origin = touchOrigin;
  const x = e.changedTouches[0].clientX, y = e.changedTouches[0].clientY;
  const dx = x - origin.x, dy = y - origin.y;
  touchOrigin = null;
  if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
    if (state.effectiveMode === "pdf" && state.zoom > 100) return;
    lastTouchTap = null;
    if (e.cancelable) e.preventDefault();
    suppressTapUntil = Date.now() + 500;
    clearTimeout(tapTimer); lastTap = 0;
    turnPage(dx < 0 ? 1 : -1).catch(report);
  } else if (Math.abs(dx) < 15 && Math.abs(dy) < 15 && Date.now() - origin.time < 500) {
    const now = Date.now();
    if (lastTouchTap && now - lastTouchTap.time < 300 &&
        Math.hypot(x - lastTouchTap.x, y - lastTouchTap.y) < 35) {
      if (e.cancelable) e.preventDefault();
      suppressTapUntil = now + 500;
      clearTimeout(tapTimer); lastTap = 0; lastTouchTap = null;
      window.getSelection()?.removeAllRanges();
      goLibrary().catch(report);
    } else lastTouchTap = {x, y, time: now};
  }
}, {passive: false});
surface.addEventListener("touchcancel", () => { touchOrigin = null; });
$("page-content").addEventListener("click", e => {
  if (Date.now() < suppressTapUntil || e.target.closest("button, input, textarea")) return;
  const now = Date.now();
  if (lastTap && now - lastTap < 300) {
    clearTimeout(tapTimer); lastTap = 0;
    window.getSelection()?.removeAllRanges();
    goLibrary().catch(report);
    return;
  }
  if (window.getSelection()?.toString()) return;
  lastTap = now;
  tapTimer = setTimeout(() => {
    const hidden = $("reader-view").classList.contains("chrome-hidden");
    setChrome(hidden, !hidden);
    lastTap = 0;
  }, 300);
});
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.view === "reader" && state.effectiveMode === "pdf") renderPage().catch(report);
  }, 250);
});
$("brand").onclick = $("tab-library").onclick = $("back-library").onclick = () => goLibrary().catch(report);
if (initData && tg?.BackButton) tg.BackButton.onClick(() => goLibrary().catch(report));
$("tab-notes").onclick = () => goNotes().catch(report);
$("book-search").oninput = renderLibrary;

async function init() {
  try {
    const [books, settings] = await Promise.all([api("/books"), api("/settings")]);
    state.books = books; state.settings = settings;
    applySettings();
    renderLibrary();
    const params = new URLSearchParams(location.search);
    const id = params.get("book");
    if (id) {
      const page = params.has("page") ? Number(params.get("page")) : null;
      await openBook(id, page);
      params.delete("book"); params.delete("page");
      history.replaceState(null, "", location.pathname + (params.size ? "?" + params : "") + location.hash);
    }
  } catch (e) {
    report(e);
    $("empty-library").hidden = false;
    $("empty-library").querySelector("p").textContent = e.message;
  }
}
init();

