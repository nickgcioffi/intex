// Enhance the form while keeping server validation and a text fallback available.
for (const form of document.querySelectorAll('[data-inquiry-form]')) {
  form.querySelector('[data-inquiry-errors]')?.focus();
  const type = form.elements.inquiryType;
  const representsOrganization = form.elements.representsOrganization;
  const organizationTypes = form.dataset.organizationTypes.split(' ');
  const fundingTypes = form.dataset.fundingTypes.split(' ');
  const conditionalFields = form.querySelectorAll('[data-required-for]');

  // Disable fields outside the selected topic so hidden values do not reach the server.
  function updateConditionalFields() {
    const organizationRequired = organizationTypes.includes(type.value);
    representsOrganization.closest('[data-represents-organization]').hidden = organizationRequired;
    const active = {
      organization: organizationRequired || representsOrganization.checked,
      funding: fundingTypes.includes(type.value),
      university: type.value === 'university',
    };
    for (const field of conditionalFields) {
      const required = active[field.dataset.requiredFor];
      const control = field.querySelector('input, select');
      field.hidden = !required;
      control.disabled = !required;
      control.required = required;
    }
  }

  type.addEventListener('change', updateConditionalFields);
  representsOrganization.addEventListener('change', updateConditionalFields);
  updateConditionalFields();

  // Validate each checkbox group together, with the first checkbox as the focus target.
  for (const group of form.querySelectorAll('[data-required-choices]')) {
    const choices = Array.from(group.querySelectorAll('input[type="checkbox"]'));
    const updateValidity = () => choices[0].setCustomValidity(
      choices.some(choice => choice.checked) ? '' : group.dataset.requiredChoices,
    );
    group.addEventListener('change', updateValidity);
    updateValidity();
  }

  const country = form.elements.country;
  const stateText = form.elements.state;
  const stateSelect = document.createElement('select');
  stateSelect.required = true;
  stateSelect.autocomplete = 'address-level1';
  stateSelect.hidden = true;
  stateSelect.disabled = true;
  stateText.after(stateSelect);
  let activeRequest;

  // Put the submitted name and label on whichever region control is visible.
  function useSelect(enabled) {
    stateText.hidden = stateText.disabled = enabled;
    stateSelect.hidden = stateSelect.disabled = !enabled;
    const active = enabled ? stateSelect : stateText;
    const inactive = enabled ? stateText : stateSelect;
    inactive.removeAttribute('id');
    inactive.removeAttribute('name');
    active.id = 'inquiry-state';
    active.name = 'state';
  }

  // Cancel outdated country lookups and preserve the submitted value after validation errors.
  async function updateRegions(keepSelection) {
    activeRequest?.abort();
    const request = new AbortController();
    activeRequest = request;
    const previous = keepSelection ? stateText.value : '';
    stateText.value = previous;
    useSelect(false);
    if (!country.value) return;

    try {
      const response = await fetch('/inquiry/regions?' + new URLSearchParams({ country: country.value }),
        { signal: request.signal });
      if (!response.ok) return;
      const regions = await response.json();
      if (request.signal.aborted || !regions.length) return;
      const options = [...regions, 'Not applicable'];
      if (previous && !options.includes(previous)) options.push(previous);
      stateSelect.replaceChildren(new Option('Choose a state or province', ''),
        ...options.map(region => new Option(region, region)));
      stateSelect.value = previous;
      useSelect(true);
    } catch {
      // A network failure leaves the text field usable.
    }
  }

  country.addEventListener('change', () => updateRegions(false));
  updateRegions(true);
}
