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
const metadata = ({file, owner: ignored, ...rest}) => rest;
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
export async function localApi(path, options = {}) {
  const method = options.method || 'GET';
  const data = typeof options.body === 'string' ? JSON.parse(options.body) : {};
  const parts = path.split('/').filter(Boolean);
  if (path === '/books' && method === 'GET') return (await all('books')).sort((a,b) => b.updated-a.updated).map(metadata);
  if (path === '/books' && method === 'POST') {
    const file = options.body;
    if (!(file instanceof Blob) || file.size > 50 * 1024 * 1024) throw new Error('Выберите PDF размером до 50 МБ.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new Error('Файл не является PDF.');
    let task, pages;
    try {
      task = pdfjs.getDocument({data: bytes, isEvalSupported: false, cMapUrl: asset('cmaps/'), cMapPacked: true, standardFontDataUrl: asset('standard_fonts/'), wasmUrl: asset('wasm/')});
      pages = (await task.promise).numPages;
      if (pages < 1 || pages > 20000) throw new Error('Недопустимое число страниц.');
    } catch (e) {
      throw new Error(e.name === 'PasswordException' ? 'PDF защищён паролем.' : 'Не удалось прочитать PDF.');
    } finally { if (task) await task.destroy().catch(() => {}); }
    const name = decodeURIComponent(new Headers(options.headers).get('X-File-Name') || 'Без названия.pdf');
    const now = Date.now();
    const book = {id: uid(), title: name.replace(/\.pdf$/i, '').trim().slice(0, 180) || 'Без названия', pages, page: 1, created: now, updated: now, file};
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

