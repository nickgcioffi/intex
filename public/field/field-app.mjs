// Run the field app in the browser, including vault access, draft editing, and sync screens.
import { hasFieldVault, openFieldVault } from './field-db.mjs';

import { compressPhoto, entryFields, synchronize } from './field-sync.mjs';

const photoConsentLabels = {
  adult: 'Adult consent', guardian: 'Guardian approval required', pending: 'Consent pending',
};

const root = document.querySelector('[data-field-mode]');
const connectionStatus = document.querySelector('[data-connection-status]');
function updateConnectionStatus() {
  if (!connectionStatus) return;
  const online = navigator.onLine;
  connectionStatus.dataset.state = online ? 'online' : 'offline';
  connectionStatus.textContent = online
    ? 'This device has a connection. Saved work will send when the service is available.'
    : 'No connection right now. Your work can stay saved on this device until you reconnect.';
}
updateConnectionStatus();
window.addEventListener('online', updateConnectionStatus);
window.addEventListener('offline', updateConnectionStatus);
const lockKey = 'intex-field-lock';
// Tell other open field tabs to lock after an account or session change.
function broadcastLock() {
  if (typeof BroadcastChannel === 'function') {
    const sender = new BroadcastChannel(lockKey);
    sender.postMessage('lock');
    sender.close();
  } else {
    try { localStorage.setItem(lockKey, String(Date.now())); } catch { /* Storage may be disabled. */ }
  }
}

if (document.querySelector('[data-field-lock-on-open]') || root?.dataset.accountId) broadcastLock();
document.querySelector('form[action="/logout"]')?.addEventListener('submit', broadcastLock);

if (root) {
  init().catch(() => {
    root.textContent = 'Offline storage could not be opened. Check that this browser allows site storage.';
  });
}

// Read the page mode and set up the local vault form and tools.
async function init() {
  if (!window.isSecureContext || !window.indexedDB || !crypto.subtle) {
    root.textContent = 'Offline drafts require a browser with site storage on HTTPS or localhost.';
    return;
  }

  const { fieldMode: mode, accountId, username: signedInUsername } = root.dataset;
  let setup = mode === 'setup' && !await hasFieldVault(signedInUsername);
  const statusPage = mode === 'setup' || mode === 'status';
  const editId = new URLSearchParams(location.search).get('edit');

  // Choose the online or offline page URL for each field tool.
  const pathFor = kind => {
    const path = { visit: 'new-visit', report: 'business-report', status: 'sync-status', conflict: 'sync-conflict' }[kind];
    return accountId ? '/field/' + path : '/field/offline/' + path + '.html';
  };

  root.innerHTML = `
    <form method="dialog" class="draft-form">
      ${signedInUsername ? '' : '<label for="offline-username">Staff username</label><input id="offline-username" name="username" autocomplete="username" maxlength="50" required>'}
      <label for="offline-passphrase">${setup ? 'Create an offline access code' : 'Offline access code'}</label>
      <input id="offline-passphrase" name="passphrase" type="password" autocomplete="off"
        ${setup ? 'minlength="12" ' : ''}maxlength="128" required aria-describedby="offline-help">
      ${setup ? '<label for="confirm-passphrase">Confirm offline access code</label><input id="confirm-passphrase" name="confirmation" type="password" autocomplete="off" maxlength="128" required>' : ''}
      <p id="offline-help">${setup
        ? 'Create a code with at least 12 characters. Keep it different from your staff password. You’ll need it to open saved work on this device.'
        : 'Enter the offline access code you created for this device.'}</p>
      <button class="button" type="submit">${setup ? 'Create offline access' : 'Open saved work'}</button>
    </form>
    <p data-field-message role="status"></p>
    <div data-field-content hidden>
      <div class="draft-actions">
        <button type="button" data-lock>Close saved work</button>
        <button type="button" data-sync>Sync now</button>
        <a href="/login" data-signin hidden>Sign in again</a>
      </div>
      <div data-tools></div>
    </div>
  `;

  const unlock = root.querySelector('form');
  const unlockButton = unlock.querySelector('button');
  const message = root.querySelector('[data-field-message]');
  const content = root.querySelector('[data-field-content]');
  const tools = content.querySelector('[data-tools]');
  const syncButton = content.querySelector('[data-sync]');
  const signIn = content.querySelector('[data-signin]');
  let catalog;
  let refreshPicker;
  let editingForm;
  let editorHasChanges = false;
  let reconcileEditor;
  let refreshConfirmation;
  let syncController;
  let photoController;
  let reconnectPending = false;
  let vault;
  let generation = 0;

  // Cancel pending work, clear unlocked data from the page, and require the passphrase again.
  function lock(showNotice = false) {
    generation++;
    vault = undefined;
    reconnectPending = false;
    syncController?.abort();
    syncController = undefined;
    photoController?.abort();
    photoController = undefined;
    catalog = undefined;
    refreshPicker = undefined;
    editingForm = undefined;
    editorHasChanges = false;
    reconcileEditor = undefined;
    refreshConfirmation = undefined;
    message.hidden = false;
    tools.replaceChildren();
    signIn.hidden = true;
    content.hidden = true;
    unlock.reset();
    unlockButton.disabled = false;
    unlock.hidden = false;
    message.textContent = showNotice ? 'Saved work locked.' : '';
  }

  function lockIfOpen() {
    if (vault || unlockButton.disabled) lock(true);
  }

  // Lock the vault when another tab requests it or when this page is hidden.
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(lockKey) : null;
  if (channel) channel.onmessage = lockIfOpen;
  else window.addEventListener('storage', event => { if (event.key === lockKey) lockIfOpen(); });
  window.addEventListener('pagehide', lockIfOpen);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) lockIfOpen();
  });
  content.querySelector('[data-lock]').onclick = () => { lock(true); unlock.querySelector('input').focus(); };
  syncButton.onclick = () => runSync();
  window.addEventListener('online', () => {
    if (syncController) reconnectPending = true;
    else void runSync();
  });

  // Run one sync at a time and ignore late updates if the vault was locked during the request.
  async function runSync(opening = false) {
    if (!vault || document.hidden) return;
    if (syncController) {
      reconnectPending = true;
      return;
    }
    if (!navigator.onLine) {
      message.textContent = 'Offline. Drafts will sync when this page is unlocked and connected.';
      return;
    }
    const attempt = generation;
    const controller = new AbortController();
    syncController = controller;
    syncButton.disabled = true;
    signIn.hidden = true;
    message.textContent = 'Checking references and pending entries…';
    // Give a person opening Edit a chance to correct the draft. Subsequent manual
    // and reconnect attempts can send it once their changes are saved.
    const skipId = editingForm && (opening || editorHasChanges) ? editId : null;
    const syncingEditor = editingForm && !skipId;
    if (syncingEditor) editingForm.disabled = true;
    const changed = async () => {
      if (attempt !== generation) return;
      if (statusPage) await renderStatus(tools, attempt);
      else await refreshConfirmation?.();
    };
    try {
      await synchronize(vault, controller.signal, { changed, skipId,
        references: ({ projects, businesses }) => {
          catalog = { projects, businesses };
          refreshPicker?.();
        } });
      if (generation === attempt) message.textContent = skipId && editorHasChanges
        ? 'Save your edits before syncing this draft.'
        : 'References updated. See Sync Status for each entry.';
    } catch (error) {
      if (generation === attempt) {
        signIn.hidden = !error.signIn;
        message.textContent = error.message;
      }
    } finally {
      if (generation === attempt) {
        syncController = undefined;
        syncButton.disabled = false;
        await changed();
        if (syncingEditor && generation === attempt) await reconcileEditor();
        if (reconnectPending && generation === attempt) {
          reconnectPending = false;
          void runSync();
        }
      }
    }
  }

  // Create or unlock the encrypted vault before showing the selected tool.
  unlock.addEventListener('submit', async event => {
    event.preventDefault();
    if (unlockButton.disabled) return;
    const form = new FormData(unlock);
    if (setup && form.get('passphrase') !== form.get('confirmation')) {
      message.textContent = 'The offline passphrases do not match.';
      unlock.elements.confirmation.focus();
      return;
    }
    const attempt = ++generation;
    unlockButton.disabled = true;
    message.textContent = '';
    unlock.elements.passphrase.value = '';
    if (setup) unlock.elements.confirmation.value = '';
    try {
      const opened = await openFieldVault({
        username: signedInUsername || form.get('username'),
        passphrase: form.get('passphrase'), accountId, create: setup,
      });
      if (attempt !== generation) return;
      unlock.reset();
      unlock.hidden = true;
      if (setup) {
        setup = false;
        unlock.elements.confirmation.previousElementSibling.remove();
        unlock.elements.confirmation.remove();
        unlock.querySelector('label[for="offline-passphrase"]').textContent = 'Offline access code';
        unlockButton.textContent = 'Open saved work';
      }
      if (channel) channel.postMessage('lock');
      else broadcastLock();
      vault = opened;
      const cached = await opened.references();
      if (attempt !== generation) return;
      catalog = cached;
      content.hidden = false;
      syncButton.disabled = false;
      if (statusPage) await renderStatus(tools, attempt);
      else if (mode === 'conflict') await renderConflict(attempt);
      else await renderEditor(tools, attempt);
      if (attempt === generation) {
        (tools.querySelector('select, input, a, button') || syncButton).focus();
        if (navigator.onLine) void runSync(true);
      }
    } catch (error) {
      if (attempt !== generation) return;
      lock();
      message.textContent = error instanceof Error ? error.message : 'Could not open the offline vault.';
    } finally {
      if (attempt === generation) unlockButton.disabled = false;
    }
  });

  // Read drafts and build the status list with the actions available for each state.
  async function renderStatus(tools, attempt) {
    const drafts = await vault.list();
    if (attempt !== generation) return;

    const heading = document.createElement('h2');
    heading.textContent = drafts.length ? 'Field entries (' + drafts.length + ')' : 'No entries on this device';
    const list = document.createElement('ul');
    list.className = 'draft-list';
    tools.replaceChildren(heading, list);
    for (const draft of drafts) {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = draft.reference_name || (draft.entry_type === 'field_visit' ? 'Field visit' : 'Business report');
      const detail = document.createElement('p');
      const states = { pending: 'Pending', synchronizing: 'Synchronizing', synchronized: 'Synchronized',
        failed: 'Failed', conflicting: 'Conflicting' };
      const state = draft.sync_status === 'synchronizing' && !syncController
        ? 'Pending retry after interruption' : states[draft.sync_status];
      detail.textContent = [state, draft.date, (draft.photo_ids?.length || 0) + ' photos',
        draft.receipt && 'Server entry #' + draft.receipt.fieldEntryId, draft.error].filter(Boolean).join(' · ');
      item.append(title, detail);
      if (draft.sync_status === 'conflicting' || draft.server || ['failed', 'pending', 'synchronizing'].includes(draft.sync_status)) {
        const edit = document.createElement('a');
        const conflict = draft.sync_status === 'conflicting' || draft.server;
        edit.href = pathFor(conflict ? 'conflict' : draft.entry_type === 'field_visit' ? 'visit' : 'report') +
          '?edit=' + encodeURIComponent(draft.id);
        edit.textContent = conflict ? 'Compare versions' : 'Edit draft';
        item.append(edit);
      }
      if (draft.sync_status === 'synchronized') {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'secondary-link draft-delete';
        remove.textContent = 'Remove local copy';
        remove.onclick = async () => {
          if (!confirm('Remove this entry and its photos from this device? The saved server entry will remain.')) return;
          remove.disabled = true;
          try {
            await vault.removeConfirmed(draft);
            if (attempt === generation) await renderStatus(tools, attempt);
          } catch (error) { if (attempt === generation) message.textContent = error.message; }
        };
        item.append(remove);
      }
      list.append(item);
    }
  }

  // Show the local version beside the version saved by the server.
  async function renderConflict(attempt) {
    const draft = editId && await vault.get(editId);
    if (generation !== attempt) return;
    tools.replaceChildren();
    if (!draft || (!draft.server && draft.sync_status !== 'conflicting')) {
      tools.textContent = 'No conflict is available for this account and draft.';
      return;
    }
    const attachments = await vault.photos(draft).catch(() => []);
    if (generation !== attempt) return;
    const localConsent = Object.fromEntries(attachments.map(photo => [photo.id + '.jpg', photo.consent_at_upload]));

    function describePhotos(names, consent) {
      return names.map(name => `${name} (${photoConsentLabels[consent?.[name]] || 'Consent status unspecified'})`);
    }
    function describe(title, fields, photos) {
      const heading = document.createElement('h2');
      heading.textContent = title;
      const list = document.createElement('dl');
      for (const [key, value] of Object.entries({ ...fields, photos: photos.join(', ') || 'None' })) {
        if (value == null) continue;
        const label = document.createElement('dt');
        label.textContent = key === 'consent_recorded' ? 'entry publication consent' : key.replaceAll('_', ' ');
        const detail = document.createElement('dd');
        detail.textContent = value;
        list.append(label, detail);
      }
      tools.append(heading, list);
    }
    describe('Local version', entryFields(draft), describePhotos((draft.photo_ids || []).map(id => id + '.jpg'), localConsent));
    if (!draft.server) {
      tools.append(document.createTextNode('Contact your administrator to resolve this identifier conflict.'));
      return;
    }
    describe('Server entry #' + draft.server.fieldEntryId, draft.server.entry,
      describePhotos(draft.server.photos, draft.server.photoConsent));
    if (draft.sync_status === 'conflicting') {
      const accept = document.createElement('button');
      accept.textContent = 'Accept saved server version';
      const note = document.createElement('p');
      note.textContent = 'Your local version will stay here for comparison. Contact staff if the saved entry needs a correction.';
      tools.append(note, accept);
      accept.onclick = async () => {
        accept.disabled = true;
        try {
          await vault.setState(draft, { sync_status: 'synchronized', receipt: { id: draft.id,
            fieldEntryId: draft.server.fieldEntryId, syncedAt: draft.server.syncedAt }, error: null });
          if (generation === attempt) await renderConflict(attempt);
        } catch (error) { if (generation === attempt) message.textContent = error.message; }
      };
    }
  }

  // Build a visit or report form and load any saved draft that can still be edited.
  async function renderEditor(tools, attempt) {
    const isVisit = mode === 'visit';
    const entryType = isVisit ? 'field_visit' : 'business_report';
    const original = editId ? await vault.get(editId) : null;
    if (attempt !== generation) return;
    if (editId && (!original || original.entry_type !== entryType || ['synchronized', 'conflicting'].includes(original.sync_status))) {
      message.textContent = 'This draft is unavailable in the unlocked vault.';
      return;
    }

    const reference = isVisit ? 'Project' : 'Business';
    const idField = isVisit ? 'project_id' : 'business_id';
    tools.innerHTML = `
      <form method="dialog" class="draft-form">
        <fieldset class="draft-form">
        <label for="reference-id">${reference} (required to sync)</label>
        <select id="reference-id" name="${idField}"></select>
        <label for="reference-name">Draft label (optional)</label>
        <input id="reference-name" name="reference_name" maxlength="120">
        <label for="draft-date">${isVisit ? 'Visit date' : 'Report date'} (required to sync)</label>
        <input id="draft-date" name="date" type="date">
        ${isVisit ? `
          <label for="draft-location">Community or area (optional)</label>
          <input id="draft-location" name="location" maxlength="120">
          <label for="people-served">People served (optional)</label>
          <input id="people-served" name="people_served" type="number" inputmode="numeric" min="0" max="2147483647" step="1">
          <div class="draft-coordinates">
            <div><label for="latitude">Latitude (optional)</label>
              <input id="latitude" name="latitude" type="number" inputmode="decimal" min="-90" max="90" step="any"></div>
            <div><label for="longitude">Longitude (optional)</label>
              <input id="longitude" name="longitude" type="number" inputmode="decimal" min="-180" max="180" step="any"></div>
          </div>
        ` : `
          <label for="employee-count">Employee count (optional)</label>
          <input id="employee-count" name="employee_count" type="number" inputmode="numeric" min="0" max="2147483647" step="1">
          <label for="hours-worked">Hours worked (optional)</label>
          <input id="hours-worked" name="hours_worked" type="number" inputmode="decimal" min="0" step="any">
          <label for="monthly-revenue">Monthly revenue (SBD, optional)</label>
          <input id="monthly-revenue" name="monthly_revenue" type="number" inputmode="decimal" min="0" step="0.01">
        `}
        <label for="draft-photo">Add photographs (up to three)</label>
        <input id="draft-photo" type="file" accept="image/*" aria-describedby="draft-photo-status" multiple>
        <p id="draft-photo-status" role="status"></p>
        <p id="draft-photo-consent-help" hidden>Choose Guardian approval required if anyone shown needs a guardian’s consent.</p>
        <div data-photos></div>
        <label for="draft-note">Notes (optional)</label>
        <textarea id="draft-note" name="note" rows="3" maxlength="1500" aria-describedby="draft-note-help"></textarea>
        <p id="draft-note-help">Leave out names, contact details, and other identifying information.</p>
        <button class="button" type="submit">${isVisit ? 'Save field visit' : 'Save business report'}</button>
        </fieldset>
        <a class="secondary-link" href="${pathFor('status')}">View sync status</a>
      </form>
      <section class="field-confirmation" data-confirmation hidden aria-labelledby="confirmation-title">
        <div role="status" aria-live="polite" aria-atomic="true">
          <span class="field-confirmation-icon" data-confirmation-icon aria-hidden="true">✓</span>
          <h2 id="confirmation-title" tabindex="-1" data-confirmation-title></h2>
          <p data-confirmation-detail></p>
          <p class="field-confirmation-summary" data-confirmation-summary></p>
        </div>
        <div class="field-confirmation-actions">
          <a class="button" href="${pathFor(isVisit ? 'visit' : 'report')}">${isVisit ? 'Record another visit' : 'Add another business report'}</a>
          <a class="secondary-link" href="${pathFor('status')}">View saved work and sending status</a>
        </div>
      </section>
    `;
    const form = tools.querySelector('form');
    const button = form.querySelector('button[type="submit"]');
    const confirmation = tools.querySelector('[data-confirmation]');
    const confirmationTitle = confirmation.querySelector('[data-confirmation-title]');
    const confirmationDetail = confirmation.querySelector('[data-confirmation-detail]');
    const confirmationIcon = confirmation.querySelector('[data-confirmation-icon]');
    let confirmedDraft;
    refreshConfirmation = async () => {
      if (!confirmedDraft || attempt !== generation) return;
      let latest;
      try {
        latest = await vault.get(confirmedDraft.id);
      } catch {
        if (attempt !== generation) return;
        confirmation.dataset.state = 'waiting';
        confirmationTitle.textContent = 'Saved on this device';
        confirmationDetail.textContent = 'We could not check whether it was sent. Open saved work to check or retry.';
        return;
      }
      if (attempt !== generation) return;
      const sent = latest?.sync_status === 'synchronized' && latest.receipt?.id === confirmedDraft.id;
      const needsHelp = ['failed', 'conflicting'].includes(latest?.sync_status);
      confirmation.dataset.state = sent ? 'sent' : needsHelp ? 'attention' : 'waiting';
      confirmationIcon.textContent = needsHelp ? '!' : '✓';
      confirmationTitle.textContent = sent ? 'Submitted successfully' : 'Saved on this device';
      if (sent) {
        confirmationDetail.textContent = `Your ${isVisit ? 'field visit' : 'business report'} has been received. Staff will review it. You do not need to send it again.`;
      } else if (needsHelp) {
        confirmationDetail.textContent = 'Your work is saved, but it has not been submitted. ' +
          (latest.error || 'This entry needs attention.') + ' Open saved work to fix or retry.';
      } else {
        confirmationDetail.textContent = navigator.onLine
          ? 'Sending to staff. Your work is saved on this device. You do not need to fill in the form again.'
          : 'You are offline. Your work is saved and has not been sent yet. Keep the app open and unlocked when you reconnect so it can send to staff.';
      }
    };
    const picker = form.elements[idField];
    refreshPicker = (selected = picker.value) => {
      picker.replaceChildren(new Option('Select a ' + reference.toLowerCase(), ''));
      for (const row of isVisit ? catalog.projects : catalog.businesses) {
        picker.add(new Option(row.name || reference + ' #' + row.id, String(row.id)));
      }
      if (selected && ![...picker.options].some(option => option.value === selected)) {
        picker.add(new Option('Previously selected ' + reference.toLowerCase() + ' #' + selected + ' (verify)', selected));
      }
      picker.value = selected || '';
    };
    refreshPicker(String(original?.[idField] || ''));
    let photos = original ? await vault.photos(original) : [];
    if (generation !== attempt) return;
    const photoInput = form.querySelector('#draft-photo');
    const photoList = form.querySelector('[data-photos]');
    const photoStatus = form.querySelector('#draft-photo-status');
    const photoConsentHelp = form.querySelector('#draft-photo-consent-help');
    let saving = false;
    // Keep the attachment list fixed while converting photos or saving the draft.
    function updatePhotoControls() {
      const busy = saving || !!photoController;
      button.disabled = busy;
      button.textContent = saving ? 'Saving…' : isVisit ? 'Save field visit' : 'Save business report';
      photoInput.disabled = busy || photos.length >= 3;
      for (const control of photoList.querySelectorAll('button, select')) control.disabled = busy;
    }
    function showPhotos(notice = '') {
      photoList.replaceChildren();
      photos.forEach((photo, index) => {
        const image = document.createElement('img');
        image.alt = 'Attached photo ' + (index + 1);
        image.src = 'data:image/jpeg;base64,' + photo.data;
        image.width = 64;
        const consent = document.createElement('select');
        consent.id = 'consent-' + photo.id;
        consent.setAttribute('aria-describedby', photoConsentHelp.id);
        consent.required = true;
        consent.add(new Option('Choose consent status', ''));
        for (const [value, label] of Object.entries(photoConsentLabels)) consent.add(new Option(label, value));
        consent.value = photo.consent_at_upload || '';
        consent.onchange = () => {
          editorHasChanges = true;
          photo.consent_at_upload = consent.value;
        };
        const label = document.createElement('label');
        label.htmlFor = consent.id;
        label.textContent = 'Consent for photo ' + (index + 1);
        const choice = document.createElement('div');
        choice.className = 'draft-photo-consent';
        choice.append(label, consent);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove photo ' + (index + 1);
        remove.onclick = () => { editorHasChanges = true; photos.splice(index, 1); showPhotos(); };
        const row = document.createElement('div');
        row.className = 'draft-photo';
        row.append(image, choice, remove);
        photoList.append(row);
      });
      photoStatus.textContent = `${photos.length} of 3 photographs attached.${notice ? ' ' + notice : ''}`;
      photoConsentHelp.hidden = photos.length === 0;
      updatePhotoControls();
    }
    photoInput.addEventListener('change', async () => {
      if (saving || photoController || !photoInput.files.length) return;
      const available = 3 - photos.length;
      const selected = Array.from(photoInput.files).slice(0, available);
      const notices = new Set();
      if (photoInput.files.length > available) notices.add('Only three photographs can be attached. Extra selections were skipped.');
      // Clear the picker immediately so another camera capture appends rather than replaces.
      photoInput.value = '';
      editorHasChanges = true;
      const controller = new AbortController();
      photoController = controller;
      updatePhotoControls();
      try {
        for (const [index, file] of selected.entries()) {
          photoStatus.textContent = `Preparing photograph ${index + 1} of ${selected.length}…`;
          try {
            const photo = await compressPhoto(file, controller.signal);
            if (attempt !== generation) return;
            photos.push(photo);
          } catch (error) {
            if (attempt !== generation) return;
            notices.add(error instanceof Error ? error.message : 'Could not prepare this photograph.');
          }
        }
      } finally {
        if (attempt === generation) {
          photoController = undefined;
          showPhotos([...notices].join(' '));
        }
      }
    });

    // Clear the editor after saving so the next draft starts with fresh values.
    function resetForm() {
      form.reset();
      const now = new Date();
      form.elements.date.value = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    }
    resetForm();
    showPhotos();

    let editing = original;
    if (editing) {
      editingForm = form.querySelector('fieldset');
      form.oninput = () => { editorHasChanges = true; };
      reconcileEditor = async () => {
        const latest = await vault.get(editId);
        if (generation !== attempt) return;
        if (!latest || ['synchronized', 'conflicting'].includes(latest.sync_status)) {
          message.textContent = 'This entry is on the server. Open Sync Status to see its receipt or compare versions.';
          return;
        }
        // A revision changed by another tab must still fail the editor's CAS.
        if ((latest.content_revision || latest.last_modified) === (editing.content_revision || editing.last_modified)) editing = latest;
        editingForm.disabled = false;
      };
      for (const field of form.elements) {
        if (!field.name) continue;
        field.value = editing[field.name] ?? '';
      }
    }

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      message.textContent = '';
      const values = new FormData(form);
      const text = name => values.get(name)?.trim() || null;
      const referenceId = text(idField);
      const referenceName = text('reference_name') || (referenceId && picker.selectedOptions[0].textContent);

      const fields = { entry_type: entryType, date: text('date'), reference_name: referenceName,
        note: text('note'), project_id: isVisit ? referenceId : null, business_id: isVisit ? null : referenceId };
      if (editing?.consent_recorded === true) fields.consent_recorded = true;
      if (isVisit) {
        Object.assign(fields, {
          location: text('location'),
          people_served: text('people_served') === null ? null : Number(text('people_served')),
          latitude: text('latitude'), longitude: text('longitude'),
        });
      } else {
        Object.assign(fields, {
          employee_count: text('employee_count') === null ? null : Number(text('employee_count')),
          hours_worked: text('hours_worked'), monthly_revenue: text('monthly_revenue'),
        });
      }

      saving = true;
      updatePhotoControls();
      try {
        const saved = await vault.save(fields, editing, photos);
        if (attempt !== generation) return;
        if (editing) {
          editing = saved;
          editorHasChanges = false;
        } else {
          photos = [];
          resetForm();
        }
        showPhotos();
        confirmedDraft = saved;
        confirmation.querySelector('[data-confirmation-summary]').textContent =
          [saved.reference_name, saved.date].filter(Boolean).join(' · ');
        await refreshConfirmation();
        if (attempt !== generation) return;
        form.hidden = true;
        confirmation.hidden = false;
        message.hidden = true;
        confirmationTitle.focus({ preventScroll: true });
        confirmation.scrollIntoView({ block: 'start', behavior: 'instant' });
        if (navigator.onLine) void runSync();
      } catch (error) {
        if (attempt === generation) {
          message.textContent = error instanceof Error ? error.message : 'Could not save the draft.';
        }
      } finally {
        if (attempt === generation) {
          saving = false;
          updatePhotoControls();
        }
      }
    });
  }
}

