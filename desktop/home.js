const $ = (s, root = document) => root.querySelector(s);
const isPanel = location.search === '?panel';
const isPicker = location.search === '?picker';
let state;

async function render() {
  state = await window.astra.get();
  const { text } = state;
  document.documentElement.lang = state.lang;
  document.documentElement.dataset.theme = state.theme;
  for (const n of document.querySelectorAll('[data-t]')) n.textContent = text[n.dataset.t];
  const view = isPicker ? '#picker' : isPanel ? '#panel' : state.waiting ? '#waiting' : '#start';
  for (const v of ['#picker', '#panel', '#waiting', '#start']) $(v).hidden = v !== view;
  if (state.waiting) {
    $('#wait-title').textContent = text[state.waiting === 'search' ? 'waitSearch' : 'waitOffline'];
    $('#wait-text').textContent = text[state.waiting === 'search' ? 'waitSearchText' : 'waitOfflineText'];
  }
  $('#resume').hidden = !state.canResume;
  if (isPanel) {
    $('#share').checked = state.share;
    $('#share').disabled = !!state.permanentUrl;
    $('#access').textContent = text[{ off: 'accessOff', starting: 'accessStarting', on: 'accessOn', retry: 'accessRetry', missing: 'accessMissing' }[state.access]];
    $('#access').className = { on: 'ok', retry: 'error', missing: 'error' }[state.access] ?? 'muted';
    $('#address-row').hidden = !state.address;
    $('#address').value = state.address;
    $('#temp').hidden = !!state.permanentUrl;
    $('#perm-text').textContent = text.permText.replace('{port}', state.port);
  } else {
    $('#lang').value = state.lang;
    $('#lang').setAttribute('aria-label', text.language);
    $('#start-error').textContent = state.error;
    $('#host-text').textContent = state.hasData ? text.hostResume : text.hostText;
  }
}

// Общая обработка формы: блокируем кнопку, показываем ошибку или итог.
function onSubmit(form, action, value) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('[type=submit]', form);
    const label = button.textContent;
    for (const n of form.querySelectorAll('.error, .ok')) n.textContent = '';
    if (!isPanel) $('#start-error').textContent = '';
    if (form.id === 'reset') $('#password').hidden = true;
    button.disabled = true;
    button.textContent = state.text.working;
    const r = await window.astra.run(action, value(form.elements)).catch((err) => ({ error: err.message }));
    button.disabled = false;
    button.textContent = label;
    $('.error', form).textContent = r.error ?? '';
    if ($('.ok', form)) $('.ok', form).textContent = r.ok ?? '';
    if (r.password) { $('#password').textContent = r.password; $('#password').hidden = false; form.reset(); }
  });
}
onSubmit($('#host'), 'host', (f) => f.share.checked);
onSubmit($('#join'), 'join', (f) => f.url.value);
onSubmit($('#permanent'), 'permanent', (f) => f.value.value);
onSubmit($('#reset'), 'reset', (f) => f.value.value);

$('#lang').onchange = (e) => window.astra.run('setLang', e.target.value);
$('#share').onchange = (e) => window.astra.run('share', e.target.checked);
$('#open-data').onclick = () => window.astra.run('openData');
$('#import').onclick = async () => {
  const r = await window.astra.run('import');
  $('#host .error').textContent = r.error ?? '';
  $('#host .ok').textContent = r.ok ?? '';
  render();
};
$('#copy').onclick = async () => {
  await window.astra.run('copy', $('#address').value);
  $('#copy').textContent = state.text.copied;
  setTimeout(() => { $('#copy').textContent = state.text.copy; }, 1500);
};

async function showSources() {
  const { list } = await window.astra.run('sources');
  const group = (title, items) => {
    if (!items.length) return [];
    const h = document.createElement('h3');
    h.textContent = title;
    const grid = document.createElement('div');
    grid.className = 'sources';
    grid.append(...items.map((s, i) => {
      const button = document.createElement('button');
      const image = document.createElement(s.image ? 'img' : 'i');
      if (s.image) { image.src = s.image; image.alt = ''; }
      const name = document.createElement('span');
      name.textContent = s.screen ? `${state.text.screenName} ${i + 1}` : s.name;
      button.append(image, name);
      button.onclick = () => window.astra.run('pick', s.id);
      return button;
    }));
    return [h, grid];
  };
  $('#sources').replaceChildren(...group(state.text.pickScreens, list.filter((s) => s.screen)), ...group(state.text.pickWindows, list.filter((s) => !s.screen)));
}
$('#resume').onclick = () => window.astra.run('resume');
$('#wait-leave').onclick = () => window.astra.run('forget');
$('#pick-cancel').onclick = () => window.close();

window.astra.onUpdate(render);
render().then(() => { // начальные значения полей ставим один раз, чтобы не стирать набранное
  $('#host').elements.share.checked = state.share;
  $('#join').elements.url.value = state.serverUrl;
  $('#permanent').elements.value.value = state.permanentUrl;
  if (isPicker) showSources();
});
