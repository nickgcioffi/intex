// Split authenticator codes across six boxes while submitting the existing mfa_code field.
const mfaForm = document.querySelector('[data-mfa-form]');
const digitGroup = mfaForm.querySelector('[data-mfa-digits]');
const digitInputs = Array.from(digitGroup.querySelectorAll('input'));
const fallbackField = mfaForm.querySelector('[data-mfa-fallback]');
const fallbackInput = fallbackField.querySelector('input');
const modeSwitch = mfaForm.querySelector('[data-mfa-switch]');

function fillDigits(code, start) {
  const digits = code.slice(0, digitInputs.length - start);
  for (let offset = 0; offset < digits.length; offset++) {
    digitInputs[start + offset].value = digits[offset];
  }
  digitInputs[Math.min(start + digits.length, digitInputs.length - 1)].focus();
}

digitInputs.forEach((input, index) => {
  input.addEventListener('focus', () => input.select());
  input.addEventListener('click', () => input.select());

  input.addEventListener('input', () => {
    const digits = input.value.replace(/\D/g, '');
    // Autofill can insert the whole code into a single box.
    if (digits.length === digitInputs.length) {
      fillDigits(digits, 0);
      return;
    }
    input.value = digits.slice(-1);
    if (input.value) digitInputs[index + 1]?.focus();
  });

  input.addEventListener('paste', event => {
    event.preventDefault();
    const code = event.clipboardData.getData('text').replace(/[\s-]/g, '');
    if (!/^\d{1,6}$/.test(code)) return;
    fillDigits(code, code.length === digitInputs.length ? 0 : index);
  });

  input.addEventListener('keydown', event => {
    if (event.key === 'Backspace' && !input.value && index > 0) {
      event.preventDefault();
      digitInputs[index - 1].value = '';
      digitInputs[index - 1].focus();
    }
    if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault();
      digitInputs[index - 1].focus();
    }
    if (event.key === 'ArrowRight' && index < digitInputs.length - 1) {
      event.preventDefault();
      digitInputs[index + 1].focus();
    }
  });
});

mfaForm.addEventListener('formdata', event => {
  if (!digitGroup.disabled) {
    event.formData.set('mfa_code', digitInputs.map(input => input.value).join(''));
  }
});

function showRecoveryInput(useRecovery) {
  digitGroup.hidden = digitGroup.disabled = useRecovery;
  fallbackField.hidden = fallbackInput.disabled = !useRecovery;
}

const autofocus = fallbackInput.hasAttribute('autofocus');
fallbackInput.removeAttribute('autofocus');
showRecoveryInput(false);
if (autofocus) digitInputs[0].focus();

if (modeSwitch) {
  fallbackInput.autocomplete = 'off';
  fallbackField.querySelector('[data-mfa-label]').textContent = 'Recovery code';
  modeSwitch.hidden = false;
  modeSwitch.addEventListener('click', () => {
    const useRecovery = !digitGroup.disabled;
    showRecoveryInput(useRecovery);
    modeSwitch.textContent = useRecovery ? 'Use an authenticator code' : 'Use a recovery code';
    (useRecovery ? fallbackInput : digitInputs[0]).focus();
  });
}
