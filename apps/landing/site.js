// Interactions of the landing page. No dependency and no network; only the theme choice is stored.
(() => {
  // Read on every use: the visitor can change the preference while the page is open.
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const every = (ms, fn) =>
    setInterval(() => {
      if (!motion.matches) fn();
    }, ms);

  // Theme: the light theme inverts the page, as in the design.
  const themeButtons = $$('[data-theme-toggle]');
  const showTheme = () => {
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    themeButtons.forEach((button) => {
      const label = light ? button.dataset.dark : button.dataset.light;
      button.querySelector('.ti').className = `ti ${light ? 'ti-moon' : 'ti-sun'}`;
      const text = button.querySelector('span');
      if (text) text.textContent = label;
      else {
        button.setAttribute('aria-label', label);
        button.title = label;
      }
    });
  };
  themeButtons.forEach((button) =>
    button.addEventListener('click', () => {
      const light = document.documentElement.getAttribute('data-theme') !== 'light';
      if (light) document.documentElement.setAttribute('data-theme', 'light');
      else document.documentElement.removeAttribute('data-theme');
      try {
        localStorage.setItem('shipkeep-theme-v2', light ? 'light' : 'dark');
      } catch {
        // Storage can be blocked: the choice lasts for this page only.
      }
      showTheme();
    }),
  );
  showTheme();

  // Mobile menu.
  const menu = $('#sk-menu');
  const burger = $('.burger');
  // Everything the open menu covers is inert, so focus cannot leave the menu.
  const covered = [
    $('.skip'),
    $('#sk-status'),
    ...[...menu.parentElement.children].filter((el) => el !== menu),
  ].filter(Boolean);
  const setMenu = (open, refocus = true) => {
    covered.forEach((el) => (el.inert = open));
    menu.hidden = !open;
    burger.setAttribute('aria-expanded', String(open));
    document.body.style.overflow = open ? 'hidden' : '';
    if (open) $('[data-close]', menu).focus();
    else if (refocus) burger.focus();
  };
  burger.addEventListener('click', () => setMenu(true));
  $('[data-close]', menu).addEventListener('click', () => setMenu(false));
  // A link leads elsewhere on the page: focus follows the link, not the menu button.
  $$('nav a', menu).forEach((link) => link.addEventListener('click', () => setMenu(false, false)));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !menu.hidden) setMenu(false);
  });

  // The closing section appears as it scrolls into view (the motion itself is in site.css).
  // Nothing is hidden when the visitor asks for reduced motion or the browser cannot tell.
  const closing = $('#installer .card');
  if (closing && !motion.matches && 'IntersectionObserver' in window) {
    closing.classList.add('reveal');
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        closing.classList.add('shown');
        watch.disconnect();
      },
      { threshold: 0.3 },
    );
    watch.observe(closing);
  }

  // The contribution pages share the header and the menu, and nothing of what follows.
  if (!$('#sk-steps')) return;

  // Hero: the deployment steps light up one after the other, and the ship with them.
  const scene = $('#sk-scene');
  const steps = $$('#sk-steps .step');
  const showStep = (current) => {
    scene.dataset.step = current;
    steps.forEach((step, i) => {
      step.classList.toggle('cur', i === current || (current > 4 && i === 4));
      step.classList.toggle('done', i < current);
      // The last step is a link to the live demo: its words stay.
      if (step.dataset.v)
        step.querySelector('.v').textContent = i <= current ? step.dataset.v : '…';
    });
  };
  let step = motion.matches ? 6 : 0;
  showStep(step);
  every(1300, () => showStep((step = (step + 1) % 7)));
  // When motion is turned off, the rail shows the finished deployment and stays there.
  motion.addEventListener('change', () => {
    if (motion.matches) showStep((step = 6));
  });

  // On a small phone the sponsors pass by in one line (the motion is in site.css). Two copies of the list follow it, so
  // that the line never ends: they can be touched, but the keyboard and screen readers only meet the first.
  const belt = $('.run');
  const marks = $('ul', belt);
  for (let copy = 0; copy < 2; copy++) {
    const again = marks.cloneNode(true);
    again.setAttribute('aria-hidden', 'true');
    $$('a', again).forEach((link) => (link.tabIndex = -1));
    marks.after(again);
  }
  belt.classList.add('on');
  // The belt stops for a link reached with the keyboard, which must then be in view, and starts from its beginning again.
  belt.addEventListener('focusin', ({ target }) => {
    if (target.matches(':focus-visible'))
      target.scrollIntoView({ block: 'nearest', inline: 'center' });
  });
  belt.addEventListener('focusout', () => (belt.scrollLeft = 0));

  // A code to copy. Where the browser refuses, the code is selected instead.
  $$('[data-copy]').forEach((button) => {
    const text = $('span', button);
    const icon = $('.ti', button);
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
      } catch {
        getSelection().selectAllChildren(text);
        return;
      }
      text.textContent = button.dataset.copied;
      icon.className = 'ti ti-check';
      setTimeout(() => {
        text.textContent = button.dataset.copy;
        icon.className = 'ti ti-copy';
      }, 1600);
    });
  });

  // Anatomy: an exploded view of the five layers, which open one by one.
  const figure = $('#sk-anatomy');
  const layers = $$('#anatomie .layer');
  const readout = $('#anatomie .ro');
  const readoutIdle = readout.textContent;
  const floors = $$('.floor', figure);
  // How far each floor stands from the one under it, in percent of a picture's height.
  const rises = [0, 21.6, 29.3, 16.6, 20.8];
  let active = null;
  let hovering = false;
  // The stack opens above the chosen layer, and closes up a little elsewhere.
  const setLayer = (index) => {
    active = index;
    let height = 0;
    floors.forEach((floor, i) => {
      if (index === null) height += rises[i];
      else height += i - 1 === index ? rises[i] + 25 : rises[i] * 0.8;
      floor.style.transform = `translateY(${-height}%)`;
      floor.classList.toggle('far', index !== null && i !== index);
    });
    layers.forEach((layer, i) => layer.classList.toggle('on', i === index));
    readout.textContent = index === null ? readoutIdle : $('.n', layers[index]).textContent;
  };
  layers.forEach((layer, i) => {
    const enter = () => {
      hovering = true;
      setLayer(i);
    };
    const leave = () => {
      hovering = false;
    };
    layer.addEventListener('mouseenter', enter);
    layer.addEventListener('focus', enter);
    layer.addEventListener('mouseleave', leave);
    layer.addEventListener('blur', leave);
  });
  every(2200, () => {
    if (hovering) return;
    const next = active === null ? 0 : active + 1;
    setLayer(next > 4 ? null : next);
  });

  // shipkeep.yml: each line explains itself, in turn or when chosen.
  const ymlLines = $$('#opensource .yl');
  const ymlIcon = $('#opensource .yi .ti');
  const ymlTitle = $('#opensource .yt');
  const ymlText = $('#opensource .yx');
  let ymlIndex = 0;
  let ymlHeld = false;
  const showLine = (index) => {
    ymlIndex = index;
    ymlLines.forEach((line, i) => line.classList.toggle('on', i === index));
    const line = ymlLines[index];
    ymlIcon.className = `ti ${line.dataset.icon}`;
    ymlTitle.textContent = line.dataset.title;
    ymlText.textContent = line.dataset.text;
  };
  ymlLines.forEach((line, i) =>
    line.addEventListener('click', () => {
      ymlHeld = true;
      showLine(i);
    }),
  );
  every(4500, () => {
    if (!ymlHeld) showLine((ymlIndex + 1) % ymlLines.length);
  });

  // Services: one of them lights up at a time.
  const services = $$('#services .svc li');
  const lightService = (index) =>
    services.forEach((service, i) => {
      const on = i === index;
      service.classList.toggle('on', on);
    });
  let serviceIndex = 0;
  every(1300, () => lightService((serviceIndex = (serviceIndex + 1) % services.length)));

  // Previews: a stack of pull request tiles.
  const tiles = $('#sk-tiles');
  const fragment = document.createDocumentFragment();
  for (let s = 0; s < 6; s++) {
    for (let k = 0; k < 12; k++) {
      if (s === 1 && (k === 5 || k === 6)) continue;
      const hot = s === 1 && k === 4;
      const tile = document.createElement('div');
      tile.className = hot ? 'tile hot' : 'tile';
      tile.style.right = `${s * 128 + 14 + k * 10 - (hot ? 4 : 0)}px`;
      tile.style.top = `${-46 + k * 30 - (hot ? 2 : 0)}px`;
      tile.style.animationDelay = `${-(s * 0.55 + k * 0.16)}s`;
      if (hot) tile.innerHTML = '<i class="ti ti-git-pull-request"></i>';
      fragment.append(tile);
    }
  }
  tiles.append(fragment);

  // Deployments: a new one builds, then goes live, and pushes the others down.
  const list = $('#sk-deploys');
  const rows = $$('li', list);
  const when = JSON.parse(list.dataset.when);
  const live = list.dataset.live;
  const pool = [
    '4f2c1a9',
    'a77e310',
    '6dac0a2',
    'c09a114',
    '9a0c771',
    'e13f5b2',
    '72dd0e4',
    'b81e0d3',
  ];
  let shift = 0;
  let building = false;
  const showDeploys = () => {
    rows.forEach((row, i) => {
      const top = i === 0 && building;
      row.children[0].textContent = pool[(shift - i + pool.length * 100) % pool.length];
      row.children[1].textContent = i === 0 ? when[building ? 0 : 1] : when[i + 1];
      row.children[2].innerHTML = `${top ? 'Build' : live}<i class="ti ${top ? 'ti-loader-2' : 'ti-circle-check-filled'}" aria-hidden="true"></i>`;
    });
  };
  every(2200, () => {
    building = !building;
    if (building) {
      shift += 1;
      list.classList.remove('moved');
      void list.offsetWidth;
      list.classList.add('moved');
    }
    showDeploys();
  });
  showDeploys();
})();
