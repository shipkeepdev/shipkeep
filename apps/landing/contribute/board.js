(() => {
  const $ = (id) => document.getElementById(id);
  const fr = document.documentElement.lang === 'fr';
  const t = (en, french) => (fr ? french : en);
  const gh = 'https://github.com/shipkeepdev/shipkeep';
  const make = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const theme = () => {
    const light = document.documentElement.dataset.theme === 'light';
    $('mode').firstElementChild.className = light ? 'ti ti-moon' : 'ti ti-sun';
    $('mode').setAttribute(
      'aria-label',
      light ? t('Dark mode', 'Mode sombre') : t('Light mode', 'Mode clair'),
    );
  };
  theme();
  $('mode').addEventListener('click', () => {
    const root = document.documentElement;
    if (root.dataset.theme === 'light') delete root.dataset.theme;
    else root.dataset.theme = 'light';
    try {
      localStorage.setItem('shipkeep-theme-v2', root.dataset.theme || 'dark');
    } catch {}
    theme();
  });
  const topics = {
    ts: 'TypeScript',
    angular: 'Angular',
    go: 'Go',
    docker: 'Docker / Infra',
    docs: 'Documentation',
    other: t('Other', 'Autre'),
  };
  const levels = {
    first: t('Good first issue', 'Débutant'),
    help: t('Help wanted', 'Aide demandée'),
  };
  const day = (iso, options) =>
    new Date(iso).toLocaleString(fr ? 'fr-FR' : 'en-GB', { timeZone: 'UTC', ...options });
  const row = (target, entry, details, issue) => {
    const a = make('a', 'row');
    a.href = gh + '/' + (issue ? 'issues/' : 'pull/') + entry.id;
    const icon = make('i', issue ? 'knot' : 'ti ti-git-pull-request');
    icon.setAttribute('aria-hidden', 'true');
    const labels = make('div', 'tagline');
    for (const value of ['#' + entry.id, ...details]) labels.append(make('span', '', value));
    const title = make('strong', '', entry.title);
    title.lang = 'en';
    const col = make('div', 'col');
    col.append(...(issue ? [labels, title] : [title, labels]));
    const arrow = make('span', 'arrow', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    a.append(icon, col, arrow);
    const li = make('li');
    li.append(a);
    target.append(li);
  };
  function board(tasks) {
    const query = $('query'),
      stack = $('stack'),
      level = $('level'),
      more = $('more');
    for (const [value, label] of Object.entries(topics)) {
      if (tasks.some((task) => task.topic === value)) stack.add(new Option(label, value));
    }
    const page = 6;
    let limit = page;
    function render() {
      const q = query.value.trim().toLowerCase();
      const visible = tasks.filter(
        (item) =>
          (stack.value === 'all' || stack.value === item.topic) &&
          (level.value === 'all' || level.value === item.level) &&
          ('#' + item.id + ' ' + item.title).toLowerCase().includes(q),
      );
      $('results').replaceChildren();
      for (const task of visible.slice(0, limit))
        row($('results'), task, [topics[task.topic], levels[task.level]], true);
      $('count').textContent = visible.length
        ? visible.length + ' / ' + tasks.length + ' issues'
        : t('No matching issues', 'Aucune issue correspondante');
      more.hidden = visible.length <= limit;
      $('clear').hidden = !q && stack.value === 'all' && level.value === 'all';
    }
    const reset = () => {
      limit = page;
      render();
    };
    query.addEventListener('input', reset);
    for (const select of [stack, level]) select.addEventListener('change', reset);
    $('clear').addEventListener('click', () => {
      query.value = '';
      stack.value = level.value = 'all';
      reset();
      query.focus();
    });
    more.addEventListener('click', () => {
      const index = limit;
      limit += page;
      render();
      $('results').children[index]?.firstElementChild.focus();
    });
    $('filters').hidden = false;
    render();
  }
  function renderCommunity(data) {
    if (
      !Array.isArray(data.tasks) ||
      !Array.isArray(data.authors) ||
      !Array.isArray(data.changes) ||
      !Number.isFinite(Date.parse(data.stamp))
    )
      throw new Error('Missing data');
    const { tasks, authors, changes, stamp } = data;
    const month = day(stamp, { month: 'long', year: 'numeric' });
    $('total').textContent = tasks.length;
    $('beginners').textContent = tasks.filter((x) => x.level === 'first').length;
    $('month').textContent = authors.reduce((n, x) => n + x.count, 0);
    $('stats').hidden = data.partialChanges || data.partialTasks;
    $('status').textContent =
      t('Checked ', 'Relevé du ') +
      day(stamp, { dateStyle: 'medium', timeStyle: 'short' }) +
      ' UTC' +
      (data.partialTasks ? t(' · partial list', ' · liste partielle') : '');
    board(tasks);
    for (const item of changes) {
      row(
        $('recent'),
        item,
        ['@' + item.who, day(item.date, { day: 'numeric', month: 'short' })],
        false,
      );
    }
    $('merged').hidden = $('merged-link').hidden = !changes.length;
    $('period').textContent = data.partialChanges
      ? t(
          'Partial list. See GitHub for all contributions.',
          'Liste partielle. Voir toutes les contributions sur GitHub.',
        )
      : authors.length
        ? t('Merged community PRs in ', 'PR de la communauté fusionnées en ') +
          month +
          t(', excluding bots and the maintainer.', ', hors robots et mainteneur.')
        : t('No community PRs merged yet in ', 'Aucune PR de la communauté fusionnée en ') +
          month +
          '.';
    let rank = 0;
    for (const [i, p] of authors.slice(0, 8).entries()) {
      if (i === 0 || p.count !== authors[i - 1].count) rank = i + 1;
      const line = make('li'),
        link = make('a', 'name');
      link.href = 'https://github.com/' + encodeURIComponent(p.who);
      const avatar = make('span', 'avatar', p.who.slice(0, 2).toUpperCase());
      avatar.setAttribute('aria-hidden', 'true');
      const image = new Image(32, 32);
      image.alt = '';
      image.loading = 'lazy';
      image.addEventListener('error', () => image.remove());
      image.src = '/api/community?avatar=' + p.userId;
      avatar.append(image);
      link.append(avatar, '@' + p.who);
      if (!data.partialChanges) line.append(make('span', 'rank', String(rank).padStart(2, '0')));
      line.append(link, make('span', 'num', p.count + ' PR' + (!fr && p.count > 1 ? 's' : '')));
      $('leaders').append(line);
    }
  }
  fetch('/api/community', { signal: AbortSignal.timeout(8500) })
    .then((res) => {
      if (!res.ok) throw new Error();
      return res.json();
    })
    .then(renderCommunity)
    .catch(() => {
      $('status').textContent = t(
        'The live list is unavailable.',
        'Liste temporairement indisponible.',
      );
    });
})();
