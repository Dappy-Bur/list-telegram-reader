import * as pdfjs from './vendor/pdfjs/legacy/build/pdf.mjs';

const defaults = {theme: 'paper', brightness: 100, fontSize: 18, mode: 'text', uiTheme: 'light'};
const asset = path => new URL('./vendor/pdfjs/' + path, import.meta.url).href;
const owner = window.Telegram?.WebApp?.initDataUnsafe?.user?.id ??
  (['localhost', '127.0.0.1'].includes(location.hostname) ? 'local-test' : null);
let database;
function db() {
  if (!owner) throw new Error('Откройте читалку через кнопку в Telegram.');
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('list-telegram-reader-v1', 1);
    request.onupgradeneeded = () => {
      const d = request.result;
      d.createObjectStore('books', {keyPath: ['owner', 'id']});
      d.createObjectStore('notes', {keyPath: ['owner', 'id']});
      d.createObjectStore('settings', {keyPath: 'owner'});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Не удалось открыть хранилище устройства.'));
    request.onblocked = () => reject(new Error('Закройте другие окна читалки и повторите.'));
  });
  return database;
}
async function operation(store, method, value) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, ['get', 'getAll'].includes(method) ? 'readonly' : 'readwrite');
    const req = tx.objectStore(store)[method](value);
    let result;
    req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Не удалось сохранить данные. Проверьте свободное место.'));
  });
}
const all = async store => (await operation(store, 'getAll')).filter(x => x.owner === owner);
const get = (store, id) => operation(store, 'get', [owner, id]);
const put = (store, item) => operation(store, 'put', {...item, owner});
const remove = (store, id) => operation(store, 'delete', [owner, id]);
const metadata = ({file, textPages, owner: ignored, ...rest}) => rest;
const uid = () => crypto.randomUUID();
const requireItem = (item, message) => { if (!item) throw new Error(message); return item; };
function noteText(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 5000) throw new Error('Введите заметку до 5000 символов.');
  return text;
}
export async function readBookFile(id) {
  return requireItem(await get('books', id), 'Книга не найдена.').file;
}
export async function readBookTextPages(id) {
  return requireItem(await get('books', id), 'Книга не найдена.').textPages || [];
}
function makeTextPages(paragraphs) {
  const pages = []; let content = [], length = 0;
  for (const paragraph of paragraphs) {
    const text = paragraph.trim(); if (!text) continue;
    if (length && length + text.length > 1700) { pages.push(content.join('\n\n')); content = []; length = 0; }
    content.push(text); length += text.length;
  }
  if (content.length) pages.push(content.join('\n\n'));
  if (!pages.length) throw new Error('В файле не найден текст книги.');
  return pages;
}
function cleanParagraphs(root) {
  const allowed = new Set(['h1','h2','h3','h4','h5','h6','p','blockquote','li','title','subtitle','v','text-author']);
  const nodes = [...root.getElementsByTagName('*')].filter(x => allowed.has(x.localName?.toLowerCase()) &&
    ![...x.getElementsByTagName('*')].some(child => allowed.has(child.localName?.toLowerCase())));
  const values = nodes.map(x => x.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return values.length ? values : root.textContent.split(/\n+/).map(x => x.trim()).filter(Boolean);
}
function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('Не удалось прочитать EPUB: повреждён архив.');
  const count = view.getUint16(end + 10, true), entries = new Map(); let p = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error('Не удалось прочитать EPUB.');
    const method = view.getUint16(p + 10, true), size = view.getUint32(p + 20, true), nameLen = view.getUint16(p + 28, true), extraLen = view.getUint16(p + 30, true), commentLen = view.getUint16(p + 32, true), local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.slice(p + 46, p + 46 + nameLen));
    const localName = view.getUint16(local + 26, true), localExtra = view.getUint16(local + 28, true), start = local + 30 + localName + localExtra;
    entries.set(name, {method, data: bytes.slice(start, start + size)});
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
async function zipText(entries, name) {
  const entry = entries.get(name); if (!entry) throw new Error('В EPUB не найден файл: ' + name);
  let bytes = entry.data;
  if (entry.method === 8) {
    if (!('DecompressionStream' in globalThis)) throw new Error('Этот браузер не умеет открывать EPUB. Обновите Telegram.');
    bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  } else if (entry.method !== 0) throw new Error('Этот способ сжатия EPUB не поддерживается.');
  return new TextDecoder('utf-8').decode(bytes);
}
function zipPath(base, href) {
  const parts = (base + '/' + href.split(/[?#]/)[0]).split('/'); const out = [];
  for (const part of parts) { if (!part || part === '.') continue; if (part === '..') out.pop(); else out.push(decodeURIComponent(part)); }
  return out.join('/');
}
async function parseEpub(bytes) {
  const entries = zipEntries(bytes);
  const container = new DOMParser().parseFromString(await zipText(entries, 'META-INF/container.xml'), 'application/xml');
  const opfPath = container.getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('В EPUB не найден каталог книги.');
  const opf = new DOMParser().parseFromString(await zipText(entries, opfPath), 'application/xml');
  const manifest = new Map([...opf.getElementsByTagNameNS('*', 'item')].map(x => [x.id, zipPath(opfPath.slice(0, opfPath.lastIndexOf('/')), x.getAttribute('href'))]));
  const paragraphs = [];
  for (const ref of opf.getElementsByTagNameNS('*', 'itemref')) {
    const path = manifest.get(ref.getAttribute('idref')); if (!path) continue;
    const doc = new DOMParser().parseFromString(await zipText(entries, path), 'application/xhtml+xml');
    [...doc.getElementsByTagName('*')].filter(x => ['script','style','svg','nav'].includes(x.localName?.toLowerCase())).forEach(x => x.remove());
    paragraphs.push(...cleanParagraphs(doc));
  }
  return makeTextPages(paragraphs);
}
async function parseDocx(bytes) {
  const entries = zipEntries(bytes);
  const xml = new DOMParser().parseFromString(await zipText(entries, 'word/document.xml'), 'application/xml');
  if (xml.querySelector('parsererror')) throw new Error('Файл DOCX повреждён.');
  return makeTextPages(cleanParagraphs(xml));
}
function parseHtml(source) {
  const doc = new DOMParser().parseFromString(source, 'text/html');
  doc.querySelectorAll('script,style,svg,nav,noscript,template,head,form,iframe,object').forEach(node => node.remove());
  return makeTextPages(cleanParagraphs(doc.body || doc));
}
function parseRtf(source) {
  const encoding = /\\ansicpg(\d+)/i.exec(source)?.[1] || '1252';
  const decoder = label => { try { return new TextDecoder(label); } catch (_) { return new TextDecoder('windows-1252'); } };
  const byteDecoder = decoder('windows-' + encoding);
  const output = []; const stack = []; let skip = false, uc = 1, fallback = 0, bytes = [];
  const ignored = new Set(['fonttbl','colortbl','stylesheet','info','pict','object','header','headerl','headerr','footer','footerl','footerr','generator','filetbl','listtable','listoverridetable','xmlnstbl','datastore','themedata']);
  const flushBytes = () => { if (bytes.length) { output.push(byteDecoder.decode(new Uint8Array(bytes))); bytes = []; } };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') { flushBytes(); stack.push({skip, uc}); continue; }
    if (ch === '}') { flushBytes(); const previous = stack.pop(); if (previous) ({skip, uc} = previous); continue; }
    if (ch !== '\\') {
      if (ch === '\r' || ch === '\n') continue;
      if (!skip) { if (fallback) fallback--; else { flushBytes(); output.push(ch); } }
      continue;
    }
    const next = source[++i];
    if (!next) break;
    if (next === "'") {
      const hex = source.slice(i + 1, i + 3); i += 2;
      if (!skip && !fallback && /^[\da-f]{2}$/i.test(hex)) bytes.push(parseInt(hex, 16));
      else if (fallback) fallback--;
      continue;
    }
    if ('\\{}'.includes(next)) { if (!skip) { if (fallback) fallback--; else { flushBytes(); output.push(next); } } continue; }
    if (next === '*') { if (stack.length) stack[stack.length - 1].skip = true; continue; }
    if (!/[a-z]/i.test(next)) {
      if (!skip && !fallback) {
        flushBytes();
        if (next === '~') output.push('\u00a0');
        else if (next === '-') output.push('\u00ad');
        else if (next === '_') output.push('\u2011');
      } else if (fallback) fallback--;
      continue;
    }
    let word = next;
    while (i + 1 < source.length && /[a-z]/i.test(source[i + 1])) word += source[++i];
    let sign = 1, number = '';
    if (source[i + 1] === '-') { sign = -1; i++; }
    while (i + 1 < source.length && /\d/.test(source[i + 1])) number += source[++i];
    if (source[i + 1] === ' ') i++;
    if (ignored.has(word.toLowerCase())) { if (stack.length) stack[stack.length - 1].skip = true; continue; }
    if (word.toLowerCase() === 'uc' && number) { uc = Math.max(0, Math.min(8, Number(number))); continue; }
    if (skip) continue;
    if (word.toLowerCase() === 'u' && number) {
      flushBytes(); output.push(String.fromCharCode((sign * Number(number) + 65536) % 65536)); fallback = uc;
    } else if (['par','line'].includes(word.toLowerCase())) { flushBytes(); output.push('\n\n'); }
    else if (word.toLowerCase() === 'tab') { flushBytes(); output.push('\t'); }
    else if (['emdash','endash','lquote','rquote','ldblquote','rdblquote'].includes(word.toLowerCase())) {
      flushBytes(); output.push(({emdash:'—',endash:'–',lquote:'‘',rquote:'’',ldblquote:'“',rdblquote:'”'})[word.toLowerCase()]);
    }
  }
  flushBytes();
  return makeTextPages(output.join('').replace(/\u0000/g, '').split(/\n+/).map(x => x.trim()).filter(Boolean));
}
async function parseTextBook(bytes, format) {
  const text = new TextDecoder('utf-8').decode(bytes);
  const source = text.includes('\uFFFD') ? new TextDecoder('windows-1251').decode(bytes) : text;
  if (format === 'html') return parseHtml(source);
  if (format === 'rtf') {
    if (!/^\s*\{\\rtf/i.test(source)) throw new Error('Файл не является документом RTF.');
    return parseRtf(source);
  }
  if (format === 'fb2') {
    const xml = new DOMParser().parseFromString(source, 'application/xml');
    if (xml.querySelector('parsererror')) throw new Error('Файл FB2 повреждён или имеет неверную кодировку.');
    const body = [...xml.getElementsByTagNameNS('*', 'body')].find(x => !x.getAttribute('name') || x.getAttribute('name') === 'main');
    if (!body) throw new Error('В FB2 не найден текст книги.');
    return makeTextPages(cleanParagraphs(body));
  }
  return makeTextPages(source.replace(/\r/g, '').split(/\n\s*\n+/).map(x => x.replace(/\n/g, ' ').trim()));
}
export async function localApi(path, options = {}) {
  const method = options.method || 'GET';
  const data = typeof options.body === 'string' ? JSON.parse(options.body) : {};
  const parts = path.split('/').filter(Boolean);
  if (path === '/books' && method === 'GET') return (await all('books')).sort((a,b) => b.updated-a.updated).map(metadata);
  if (path === '/books' && method === 'POST') {
    const file = options.body;
    if (!(file instanceof Blob) || file.size > 50 * 1024 * 1024) throw new Error('Выберите книгу размером до 50 МБ.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const name = decodeURIComponent(new Headers(options.headers).get('X-File-Name') || 'Без названия.pdf');
    const extension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || 'pdf';
    const formats = ['pdf','epub','fb2','txt','html','htm','rtf','docx'];
    if (!formats.includes(extension)) throw new Error(extension === 'doc' ? 'Формат DOC не поддерживается. Сохраните документ как DOCX, RTF или HTML.' : 'Формат файла не поддерживается. Выберите PDF, EPUB, FB2, DOCX, RTF, HTML или TXT.');
    const format = extension === 'htm' ? 'html' : extension;
    let task, pages, textPages = null;
    if (format === 'pdf') {
      if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new Error('Файл не является PDF.');
      try {
        task = pdfjs.getDocument({data: bytes, isEvalSupported: false, cMapUrl: asset('cmaps/'), cMapPacked: true, standardFontDataUrl: asset('standard_fonts/'), wasmUrl: asset('wasm/')});
        pages = (await task.promise).numPages;
        if (pages < 1 || pages > 20000) throw new Error('Недопустимое число страниц.');
      } catch (e) {
        throw new Error(e.name === 'PasswordException' ? 'PDF защищён паролем.' : 'Не удалось прочитать PDF.');
      } finally { if (task) await task.destroy().catch(() => {}); }
    } else {
      try { textPages = format === 'epub' ? await parseEpub(bytes) : format === 'docx' ? await parseDocx(bytes) : await parseTextBook(bytes, format); pages = textPages.length; }
      catch (e) { throw new Error(e.message || 'Не удалось прочитать книгу.'); }
    }
    const now = Date.now();
    const book = {id: uid(), title: name.replace(/\.[a-z0-9]+$/i, '').trim().slice(0, 180) || 'Без названия', pages, page: 1, format, textPages, created: now, updated: now, file};
    await put('books', book);
    return metadata(book);
  }
  if (parts[0] === 'books' && parts.length === 2) {
    const book = requireItem(await get('books', parts[1]), 'Книга не найдена.');
    if (method === 'PATCH') {
      if ('page' in data) {
        if (!Number.isInteger(data.page) || data.page < 1 || data.page > book.pages) throw new Error('Неверный номер страницы.');
        book.page = data.page;
      }
      if ('segment' in data) {
        if (!Number.isInteger(data.segment) || data.segment < 0 || data.segment > 10000) throw new Error('Неверная позиция на странице.');
        book.segment = data.segment;
      }
      if ('title' in data) {
        if (typeof data.title !== 'string' || !data.title.trim() || data.title.trim().length > 180) throw new Error('Введите название книги.');
        book.title = data.title.trim();
      }
      if ('cover' in data) {
        if (data.cover !== null && (typeof data.cover !== 'string' || data.cover.length > 700000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data.cover)))
          throw new Error('Неверный формат обложки.');
        book.cover = data.cover;
      }
      for (const key of ['coverScale', 'coverX', 'coverY']) {
        if (key in data) {
          const value = Number(data[key]);
          if (!Number.isFinite(value) || value < (key === 'coverScale' ? 100 : 0) || value > (key === 'coverScale' ? 240 : 100)) throw new Error('Неверные настройки обложки.');
          book[key] = value;
        }
      }
      book.updated = Date.now(); await put('books', book); return metadata(book);
    }
    if (method === 'DELETE') {
      const notes = (await all('notes')).filter(n => n.book_id === book.id);
      for (const n of notes) await remove('notes', n.id);
      await remove('books', book.id); return {};
    }
  }
  if (parts[0] === 'books' && parts[2] === 'notes') {
    const book = requireItem(await get('books', parts[1]), 'Книга не найдена.');
    if (method === 'GET') return (await all('notes')).filter(n => n.book_id === book.id).sort((a,b) => b.created-a.created).map(n => ({...metadata(n), book_title: book.title}));
    if (method === 'POST') {
      if (!Number.isInteger(data.page) || data.page < 1 || data.page > book.pages) throw new Error('Неверный номер страницы.');
      const note = {id: uid(), book_id: book.id, page: data.page, text: noteText(data.text), created: Date.now()};
      await put('notes', note); return {...note, book_title: book.title};
    }
  }
  if (path === '/notes' && method === 'GET') {
    const books = new Map((await all('books')).map(b => [b.id, b.title]));
    return (await all('notes')).filter(n => books.has(n.book_id)).sort((a,b) => b.created-a.created).map(n => ({...metadata(n), book_title: books.get(n.book_id)}));
  }
  if (parts[0] === 'notes' && parts.length === 2) {
    const note = requireItem(await get('notes', parts[1]), 'Заметка не найдена.');
    if (method === 'PATCH') { note.text = noteText(data.text); await put('notes', note); return {}; }
    if (method === 'DELETE') { await remove('notes', note.id); return {}; }
  }
  if (path === '/settings') {
    const record = await operation('settings', 'get', owner);
    const values = {...defaults, ...(record?.value || {})};
    if (method === 'PATCH') {
      const choices = {theme: ['paper','sepia','lavender','pink','purple','night'], uiTheme: ['light','dark'], mode: ['text','pdf']};
      for (const [k,v] of Object.entries(data)) {
        if (choices[k]?.includes(v) || (k === 'brightness' && Number.isInteger(v) && v >= 40 && v <= 120) || (k === 'fontSize' && Number.isInteger(v) && v >= 12 && v <= 36)) values[k] = v;
        else throw new Error('Неверная настройка.');
      }
      await operation('settings', 'put', {owner, value: values});
    }
    return values;
  }
  throw new Error('Операция недоступна.');
}

