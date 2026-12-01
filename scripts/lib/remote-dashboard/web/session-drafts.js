const draftPrefix = 'ecc-session-draft:';
const preferencesKey = 'ecc-session-preferences';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
let attachmentDatabase;

function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {
    // The open draft remains available when browser storage is blocked or full.
  }
}

async function draftFiles(mode, operation) {
  try {
    attachmentDatabase ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('ecc-session-drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('attachments');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Draft attachment storage is blocked'));
    });
    const database = await attachmentDatabase;
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('attachments', mode);
      const request = operation(transaction.objectStore('attachments'));
      transaction.oncomplete = () => resolve(mode === 'readwrite' ? true : request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    return undefined;
  }
}

export async function readSessionDrafts() {
  let keys;
  try { keys = Object.keys(localStorage).filter(key => key.startsWith(draftPrefix)); } catch { return new Map(); }
  const drafts = keys.map(key => read(key, null)).filter(draft => uuid.test(draft?.id) && typeof draft.projectId === 'string');
  return new Map(await Promise.all(drafts.map(async ({ hasFiles, ...draft }) => [draft.id, {
    ...draft,
    text: typeof draft.text === 'string' ? draft.text : '',
    skills: Array.isArray(draft.skills) ? draft.skills.filter(name => typeof name === 'string') : [],
    attachments: hasFiles ? (await draftFiles('readonly', store => store.get(draft.id))) || [] : [],
  }])));
}

export function writeSessionDraft({ attachments, ...draft }) {
  write(draftPrefix + draft.id, { ...draft, hasFiles: Boolean(attachments.length) });
}

export function writeSessionDraftFiles(draft) {
  return draftFiles('readwrite', store => draft.attachments.length ? store.put(draft.attachments, draft.id) : store.delete(draft.id));
}

export function removeSessionDraft(draft) {
  try { localStorage.removeItem(draftPrefix + draft.id); } catch {}
  if (draft.attachments.length) void draftFiles('readwrite', store => store.delete(draft.id));
}

export function draftHasInput(draft) {
  return Boolean(draft.text.trim() || draft.skills.length || draft.attachments.length || draft.launch);
}

export function readSessionPreferences() {
  const saved = read(preferencesKey, {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

export function writeSessionPreferences(value) {
  write(preferencesKey, value);
}
