// Pick the values the server expects for the draft's entry type.
export function entryFields(draft) {
  const fields = draft.entry_type === 'field_visit'
    ? ['project_id', 'location', 'people_served', 'latitude', 'longitude']
    : ['business_id', 'employee_count', 'hours_worked', 'monthly_revenue'];
  const entry = { entry_type: draft.entry_type, date: draft.date, note: draft.note ?? null,
    consent_recorded: draft.consent_recorded === true };
  for (const name of fields) entry[name] = draft[name] ?? null;
  return entry;
}

// Send the vault's account ID and stop the request if the caller cancels or it times out.
async function request(path, account, options, signal) {
  // Use an explicit timer for Safari versions without AbortSignal.timeout/any.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel);
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, 60000);
  try {
    const response = await fetch('/field/api/' + path, { ...options, signal: controller.signal,
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { ...options.headers, 'X-Field-Account': account, Accept: 'application/json' } });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(result.error || 'The server could not complete sync. Retry when connected.'),
        { status: response.status, saved: result.saved, signIn: result.signIn || response.status === 401 });
    }
    return result;
  } catch (error) {
    if (error.status || signal.aborted) throw error;
    throw new Error('Connection interrupted. Your local draft is safe. Retry when connected.');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

// The caller owns the abort signal for exactly one unlock. Each state write
// compares the last local revision, including after a lost server response.
// Refresh reference choices, send eligible drafts, and save the result of each attempt.
export async function synchronize(vault, signal, { changed, references, skipId }) {
  const queue = (await vault.list()).filter(d => d.id !== skipId &&
    ['pending', 'failed', 'synchronizing'].includes(d.sync_status));
  let session;
  try {
    session = await request('references', vault.accountId, {}, signal);
    if (session.accountId !== vault.accountId || !session.csrfToken ||
        !Array.isArray(session.projects) || !Array.isArray(session.businesses)) {
      throw new Error('Could not confirm the signed-in field account.');
    }
    if (signal.aborted) return;
    await vault.cacheReferences(session);
    if (signal.aborted) return;
    references(session);
  } catch (error) {
    for (const draft of queue) {
      if (signal.aborted) return;
      await vault.setState(draft, { sync_status: 'failed', error: error.message });
    }
    throw error;
  }

  // Sets make it easy to check whether a draft's project or business is still available.
  const projects = new Set(session.projects.map(row => String(row.id)));
  const businesses = new Set(session.businesses.map(row => String(row.id)));
  for (let draft of queue) {
    if (signal.aborted) return;
    const visit = draft.entry_type === 'field_visit';
    const kind = visit ? 'project' : 'business';
    const reference = visit ? draft.project_id : draft.business_id;
    let error;
    if (!reference) error = 'Select a valid ' + kind + ' before syncing.';
    else if (!(visit ? projects : businesses).has(reference)) {
      error = 'The selected ' + kind + ' is unavailable. Edit the draft and select a current reference.';
    } else if (!draft.date) error = 'Enter an entry date before syncing.';
    else if (draft.photo_ids?.length && !draft.consent_recorded) error = 'Record consent before uploading photographs.';
    // Keep invalid drafts on the device so the user can correct them.
    if (error) {
      await vault.setState(draft, { sync_status: 'failed', error });
      await changed();
      continue;
    }
    draft = await vault.setState(draft, { sync_status: 'synchronizing', error: null });
    await changed();
    if (signal.aborted) return;
    try {
      const photos = await vault.photos(draft);
      const result = await request('entries/' + encodeURIComponent(draft.id), vault.accountId, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify({ entry: entryFields(draft), photos }),
      }, signal);
      // Mark a draft as synced only after the server confirms this exact draft ID was saved.
      if (result.id !== draft.id || !result.fieldEntryId || !result.syncedAt) {
        throw new Error('The server did not confirm persistence. Retry to check this entry.');
      }
      if (signal.aborted) return;
      await vault.setState(draft, { sync_status: 'synchronized', receipt: result, error: null });
    } catch (error) {
      if (signal.aborted) return;
      // Keep any saved server version so the conflict screen can compare it with the local draft.
      await vault.setState(draft, { sync_status: error.status === 409 ? 'conflicting' : 'failed',
        error: error.message, server: error.saved ?? null });
      if (error.signIn || error.status === 403 || !error.status) throw error;
    }
    await changed();
  }
}

const maxPhotoBytes = 196608;
const heifBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'heif', 'mif1', 'msf1']);

// Read the first bytes of the file to identify its image format.
async function photoType(file) {
  const bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const tag = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (tag(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP') return 'image/webp';
  if (tag(4, 8) === 'ftyp' && bytes.length >= 16) {
    const boxEnd = Math.min(bytes.length, new DataView(bytes.buffer).getUint32(0));
    if (heifBrands.has(tag(8, 12))) return 'image/heic';
    for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
      if (heifBrands.has(tag(offset, offset + 4))) return 'image/heic';
    }
  }
  throw new Error('Choose a JPEG, PNG, WebP, or HEIC photograph.');
}

// Draw scaled pixels to a canvas before re-encoding the result as a JPEG.
function drawPhoto(source, canvas, width, height, scale) {
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('This device could not prepare the photograph.');
  context.imageSmoothingQuality = 'high';
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
}

// Load the local image for drawing and release its temporary browser URL when finished.
async function decodePhoto(file, type, canvas, signal) {
  const url = URL.createObjectURL(file.type === type ? file : file.slice(0, file.size, type));
  // The image element honors smartphone orientation, including in Safari versions
  // where createImageBitmap(blob) can lose the EXIF transform.
  const image = new Image();
  let abort;
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      image.onload = resolve;
      image.onerror = () => reject(new Error(type === 'image/heic'
        ? 'This HEIC/HEIF photograph could not be opened. Export it as JPEG and try again.'
        : 'This photograph could not be opened. Choose another image.'));
      image.src = url;
    });
    signal.throwIfAborted();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width * height > 64_000_000) {
      throw new Error('This photograph has unsupported dimensions. Choose a smaller image.');
    }
    drawPhoto(image, canvas, width, height, Math.min(1, 1600 / Math.max(width, height)));
  } finally {
    signal.removeEventListener('abort', abort);
    image.onload = image.onerror = null;
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

// Encode the compressed JPEG as an attachment the draft can store and send.
async function photoAttachment(jpeg) {
  const bytes = new Uint8Array(await jpeg.arrayBuffer());
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
    throw new Error('This device did not create a valid JPEG. Choose another image.');
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the compressed photograph. Try again.'));
    reader.readAsDataURL(jpeg);
  });
  return { id: crypto.randomUUID(), data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
}

// Try smaller JPEG sizes and quality levels until the photo fits the upload limit.
export async function compressPhoto(file, signal = new AbortController().signal) {
  if (!file.size || file.size > 32 * 1024 * 1024) {
    throw new Error('Choose a photograph between 1 byte and 32 MiB.');
  }
  const type = await photoType(file);
  signal.throwIfAborted();
  let canvas = document.createElement('canvas');
  let smaller = document.createElement('canvas');
  try {
    await decodePhoto(file, type, canvas, signal);
    const { width, height } = canvas;
    // Try lower quality before reducing dimensions. At smaller sizes start
    // again at high quality to retain detail. Only byte-check encoded Blobs.
    for (let pass = 0; pass < 7; pass++) {
      for (const quality of [0.86, 0.74, 0.62]) {
        signal.throwIfAborted();
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
        signal.throwIfAborted();
        if (!jpeg || jpeg.type !== 'image/jpeg') throw new Error('This device could not convert the photograph to JPEG.');
        if (jpeg.size <= maxPhotoBytes) return await photoAttachment(jpeg);
      }
      if (pass === 6 || Math.max(canvas.width, canvas.height) <= 320) break;
      // Keep both canvas surfaces bounded, and release the larger one on each pass.
      drawPhoto(canvas, smaller, width, height, 0.78 ** (pass + 1));
      canvas.width = canvas.height = 1;
      [canvas, smaller] = [smaller, canvas];
    }
    throw new Error('This photograph could not fit within 192 KiB. Choose a smaller image.');
  } finally {
    canvas.width = canvas.height = smaller.width = smaller.height = 1;
  }
}
