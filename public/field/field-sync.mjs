export function entryFields(draft) {
  const fields = draft.entry_type === 'field_visit'
    ? ['project_id', 'location', 'people_served', 'latitude', 'longitude']
    : ['business_id', 'employee_count', 'hours_worked', 'monthly_revenue'];
  const entry = { entry_type: draft.entry_type, date: draft.date, note: draft.note ?? null,
    consent_recorded: draft.consent_recorded === true };
  for (const name of fields) entry[name] = draft[name] ?? null;
  return entry;
}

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
      if (result.id !== draft.id || !result.fieldEntryId || !result.syncedAt) {
        throw new Error('The server did not confirm persistence. Retry to check this entry.');
      }
      if (signal.aborted) return;
      await vault.setState(draft, { sync_status: 'synchronized', receipt: result, error: null });
    } catch (error) {
      if (signal.aborted) return;
      await vault.setState(draft, { sync_status: error.status === 409 ? 'conflicting' : 'failed',
        error: error.message, server: error.saved ?? null });
      if (error.signIn || error.status === 403 || !error.status) throw error;
    }
    await changed();
  }
}

export async function compressPhoto(file) {
  if (file.size > 24 * 1024 * 1024 || !file.type.startsWith('image/')) {
    throw new Error('Choose an image smaller than 24 MiB.');
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  const canvas = document.createElement('canvas');
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('This image could not be opened. Choose a JPEG or PNG.'));
      image.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    for (let pass = 0; pass < 5; pass++) {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toDataURL('image/jpeg', 0.76);
      if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length - 23 <= 262144) {
        return { id: crypto.randomUUID(), data: jpeg.slice(23) };
      }
      canvas.width = Math.max(1, Math.round(canvas.width * .72));
      canvas.height = Math.max(1, Math.round(canvas.height * .72));
    }
    throw new Error('This photograph could not be compressed. Choose a smaller image.');
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 1;
  }
}
