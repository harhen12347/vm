const toggle = document.querySelector('#season-toggle');
const label = document.querySelector('#season-label');

toggle.addEventListener('click', () => {
  const enabled = document.body.classList.toggle('is-christmas');
  toggle.setAttribute('aria-pressed', String(enabled));
  label.textContent = enabled ? 'Christmas mode on' : 'Christmas mode';
});
