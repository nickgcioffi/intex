// Open the person form from the main action and keep keyboard focus with it.
const personForm = document.querySelector('#photo-person-form');
const addPerson = document.querySelector('[data-add-person]');
const personToggle = document.querySelector('[data-person-toggle]');
const cancelPerson = document.querySelector('[data-cancel-person]');
const cancelContainer = document.querySelector('[data-person-cancel]');

if (personForm && addPerson && personToggle && cancelPerson && cancelContainer) {
  // The form stays usable if JavaScript is unavailable.
  personForm.hidden = true;
  personToggle.hidden = false;
  cancelContainer.hidden = false;
  addPerson.setAttribute('aria-expanded', 'false');

  addPerson.addEventListener('click', () => {
    personForm.hidden = false;
    addPerson.setAttribute('aria-expanded', 'true');
    personForm.querySelector('[name="subject_reference"]').focus();
  });

  cancelPerson.addEventListener('click', () => {
    personForm.hidden = true;
    addPerson.setAttribute('aria-expanded', 'false');
    addPerson.focus();
  });
}
