// Store the field app's encrypted drafts, photos, and reference choices in IndexedDB.
const DATABASE = 'intex-field-drafts';
const VERSION = 2;
const ITERATIONS = 600_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let databasePromise;

// Open the browser database once and create or upgrade the stores when its version changes.
function database() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, VERSION);
      request.onupgradeneeded = event => {
        if (event.oldVersion < 1) {
          request.result.createObjectStore('vaults', { keyPath: 'owner' });
          request.result.createObjectStore('entries', { keyPath: 'id' }).createIndex('owner', 'owner');
        }
        request.result.createObjectStore('assets', { keyPath: ['owner', 'name'] });
      };
      request.onsuccess = () => {
        const connection = request.result;
        connection.onversionchange = () => {
          connection.close();
          databasePromise = undefined;
        };
        resolve(connection);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => {
      databasePromise = undefined;
      throw error;
    });
  }
  return databasePromise;
}

// Wrap IndexedDB request events in a promise so callers can use await.
function waitForRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Resolve on commit, not on the individual write request's success event.
// Resolve a write only when the whole transaction commits.
function write(connection, table, run) {
  return new Promise((resolve, reject) => {
    const transaction = connection.transaction(table, 'readwrite');
    let failure;
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(failure || transaction.error || new Error('The write was cancelled.'));
    run(transaction.objectStore(Array.isArray(table) ? table[0] : table), message => {
      failure = new Error(message);
      transaction.abort();
    }, transaction);
  });
}

// Derive a local lookup key from the username for this account's records.
async function ownerFor(username) {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode('intex-field-vault:' + username.trim()));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Turn the passphrase and saved salt into an encryption key for this vault.
async function deriveKey(passphrase, salt) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

// Use a fresh nonce when encrypting and bind the data to its expected record context.
async function encrypt(value, key, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    key, encoder.encode(JSON.stringify(value)),
  );
  return { iv, ciphertext };
}

// Decrypt and parse a record using the matching key and context.
async function decrypt(record, key, context) {
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: record.iv, additionalData: encoder.encode(context) },
    key, record.ciphertext,
  );
  return JSON.parse(decoder.decode(plaintext));
}

// Check whether this browser already has a vault for the requested username.
export async function hasFieldVault(username) {
  const owner = await ownerFor(username);
  const connection = await database();
  return Boolean(await waitForRequest(connection.transaction('vaults').objectStore('vaults').get(owner)));
}

// accountId is provided by the authenticated field menu only. Offline pages can
// unlock an existing vault, but cannot create one without that online setup.
// Create a new vault or verify the passphrase and account before opening an existing one.
export async function openFieldVault({ username, passphrase, accountId, create = false }) {
  const owner = await ownerFor(username);
  const connection = await database();
  const existing = await waitForRequest(connection.transaction('vaults').objectStore('vaults').get(owner));
  let key;

  if (create) {
    if (!accountId || passphrase.length < 12) {
      throw new Error('Set up offline access from the signed-in field menu using at least 12 characters.');
    }
    if (existing) throw new Error('Offline access is already set up for this account. Reload and unlock it.');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    key = await deriveKey(passphrase, salt);
    const verifier = await encrypt({ accountId: String(accountId) }, key, owner + ':vault');
    await write(connection, 'vaults', store => store.add({ owner, salt, ...verifier }));
  } else {
    if (!existing) {
      throw new Error('Offline access is not set up for that username on this device.');
    }
    key = await deriveKey(passphrase, existing.salt);
    let identity;
    try {
      identity = await decrypt(existing, key, owner + ':vault');
    } catch {
      throw new Error('The offline passphrase is incorrect.');
    }
    if (accountId && identity.accountId !== String(accountId)) {
      throw new Error('This offline vault does not belong to the signed-in account.');
    }
    accountId = identity.accountId;
  }

  const readEntries = () => connection.transaction('entries').objectStore('entries');
  const readDraft = row => decrypt(row, key, owner + ':' + row.id);

  // Read and decrypt a named asset scoped to the current vault owner.
  async function asset(name) {
    const row = await waitForRequest(connection.transaction('assets').objectStore('assets').get([owner, name]));
    return row ? decrypt(row, key, owner + ':asset:' + name) : null;
  }

  // Give the draft a new revision and write it with its attachments in one transaction.
  async function save(fields, original, photos) {
    const draft = { ...fields, revision: crypto.randomUUID() };
    const encrypted = await encrypt(draft, key, owner + ':' + draft.id);
    const row = { id: draft.id, owner, revision: draft.revision, ...encrypted };
    const name = 'photos:' + draft.id;
    const attachment = photos && await encrypt(photos, key, owner + ':asset:' + name);
    await write(connection, ['entries', 'assets'], (store, abort, tx) => {
      const request = store.get(draft.id);
      request.onsuccess = () => {
        const current = request.result;
        if (original ? current?.owner !== owner || current.revision !== original.revision : current) {
          abort('This draft changed in another view. Reopen it from Sync Status.');
          return;
        }
        store.put(row);
        if (attachment) tx.objectStore('assets').put({ owner, name, ...attachment });
      };
    });
    return draft;
  }

  return {
    accountId: String(accountId),

    async references() {
      return await asset('references') || { projects: [], businesses: [] };
    },

    // Save the current project and business choices so the picker can work offline.
    async cacheReferences({ projects, businesses }) {
      const name = 'references';
      const encrypted = await encrypt({ projects, businesses }, key, owner + ':asset:' + name);
      await write(connection, 'assets', store => store.put({ owner, name, ...encrypted }));
    },

    async photos(draft) {
      const photos = await asset('photos:' + draft.id) || [];
      if (photos.length !== (draft.photo_ids || []).length ||
          photos.some((photo, i) => photo.id !== draft.photo_ids[i])) {
        throw new Error('Photographs have changed or are unavailable. Reopen the draft.');
      }
      return photos;
    },

    async list() {
      const rows = await waitForRequest(readEntries().index('owner').getAll(owner));
      const drafts = await Promise.all(rows.map(readDraft));
      return drafts.sort((a, b) => b.last_modified.localeCompare(a.last_modified));
    },

    async get(id) {
      const row = await waitForRequest(readEntries().get(id));
      return row?.owner === owner ? readDraft(row) : null;
    },

    async save(fields, original, photos = []) {
      if (original && ['synchronized', 'conflicting'].includes(original.sync_status)) {
        throw new Error('This draft is already on the server. Open Sync Status.');
      }
      const now = new Date().toISOString();
      return save({ ...fields, id: original?.id || crypto.randomUUID(), created_at: original?.created_at || now,
        last_modified: now, content_revision: crypto.randomUUID(),
        photo_ids: photos.map(photo => photo.id), sync_status: 'pending' }, original, photos);
    },

    // Remove the saved draft only if its revision still matches the version confirmed for removal.
    async removeConfirmed(draft) {
      if (draft.sync_status !== 'synchronized' || draft.receipt?.id !== draft.id) {
        throw new Error('A server receipt is required to remove the local copy.');
      }
      await write(connection, ['entries', 'assets'], (store, abort, tx) => {
        const request = store.get(draft.id);
        request.onsuccess = () => {
          if (request.result?.owner !== owner || request.result.revision !== draft.revision) {
            abort('This entry changed. Reopen Sync Status.');
            return;
          }
          store.delete(draft.id);
          tx.objectStore('assets').delete([owner, 'photos:' + draft.id]);
        };
      });
    },

    setState(draft, changes) {
      return save({ ...draft, ...changes }, draft);
    },
  };
}
