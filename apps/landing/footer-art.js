// Footer drawing: the sea at night, in a halftone of dots. Swells are laid from back to front, each
// lit along its crest and fading below it, the next one covering it; the light comes from the
// right, so the faces turned to it shine. The two chevrons of the mark rise out of it, the second
// fainter, as in the logo. The field is then read as dots whose area follows the light. The swell
// moves slowly, the far waves slower than the near ones, about twelve times a second; the chevrons
// stay where they are. Still when the visitor asks for reduced motion, and paused while the band is
// out of sight or the page hidden. No dependency and no network.
(() => {
  const canvas = document.querySelector('.sea-art');
  if (!canvas) return;
  const host = canvas.parentElement;
  const context = canvas.getContext('2d');
  const INK = '#F2F2F3';
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const TICK = 85; // about twelve frames a second

  // Each layer, from back to front: crest height and amplitude (fractions of the band's height),
  // where its peak is (fraction of the width) and how wide (negative: a chevron with 45 degree
  // arms), a slow swell's frequency and phase, how far below the crest the light fades, strength.
  const LAYERS = [
    [0.62, 0.2, 0.2, 0.25, 1.3, 0.3, 0.1, 0.5],
    [0.7, 0.58, 0.5, -1, 1, 0, 0.13, 1],
    [0.9, 0.4, 0.5, -1, 1, 1, 0.12, 0.45],
    [0.86, 0.2, 0.08, 0.1, 1.7, 2.2, 0.08, 0.85],
    [0.88, 0.22, 0.93, 0.1, 1.4, 4.1, 0.08, 0.9],
    [1.02, 0.06, 0.3, 0.25, 2.3, 1, 0.06, 0.8],
  ];
  const SIDE = 2.6; // how sharply the light falls off on faces turned away from it

  // The swell's drift, in radians a second: the far waves move slower than the near ones.
  const drift = (index) => 0.16 + (0.2 * index) / (LAYERS.length - 1);

  function field(columns, rows, width, height, time) {
    const aspect = width / height;
    const light = new Float32Array(columns * rows);
    const xs = Array.from({ length: columns }, (_, c) => (c + 0.5) / columns);
    for (const [index, [base, amp, px, pw, fq, ph, depth, strength]] of LAYERS.entries()) {
      const phase = ph + time * drift(index);
      // The waves rise and fall a little; the chevrons hold still.
      const lift = pw < 0 ? 0 : 0.012 * Math.sin(time * 0.7 + index * 1.9);
      const crest = xs.map((x) => {
        const swell = 0.5 + 0.5 * Math.sin(x * fq * 2 * Math.PI - phase);
        if (pw < 0) {
          const arm = Math.abs(x - px) * aspect;
          return base - amp * Math.max(0, 1 - arm / amp) - 0.03 * swell;
        }
        const peak = Math.exp(-(((x - px) / pw) ** 2));
        const lee = x > px ? Math.exp(-(((x - px) / (pw * 0.55)) ** 2)) : peak;
        return base + lift - amp * (0.35 * swell * swell + 0.85 * lee);
      });
      const floor = pw < 0 ? 0.6 : 0.05;
      for (let c = 0; c < columns; c++) {
        const a = crest[Math.max(0, c - 1)];
        const b = crest[Math.min(columns - 1, c + 1)];
        const slope =
          (b - a) / ((Math.min(columns - 1, c + 1) - Math.max(0, c - 1)) / columns) / aspect;
        const lit = floor + (1 - floor) * (0.5 + 0.5 * Math.tanh(SIDE * slope));
        for (let r = 0; r < rows; r++) {
          const d = (r + 0.5) / rows - crest[c];
          if (d >= 0) light[r * columns + c] = lit * Math.exp(-d / depth) * strength;
        }
      }
    }
    // The band rises out of the page's black, and a light blur softens the steps.
    const soft = new Float32Array(columns * rows);
    for (let r = 0; r < rows; r++) {
      const fade = Math.min(1, Math.max(0, ((r + 0.5) / rows - 0.05) / 0.45)) ** 1.2;
      for (let c = 0; c < columns; c++) {
        let sum = 0;
        let n = 0;
        for (let dr = -1; dr <= 1; dr++)
          for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr;
            const cc = c + dc;
            if (rr < 0 || rr >= rows || cc < 0 || cc >= columns) continue;
            const w = dr === 0 && dc === 0 ? 4 : dr === 0 || dc === 0 ? 2 : 1;
            sum += light[rr * columns + cc] * w;
            n += w;
          }
        soft[r * columns + c] = (sum / n) * fade;
      }
    }
    return soft;
  }

  let size = null;
  function measure() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return false;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const step = width < 600 ? 5 : 7;
    size = {
      width,
      height,
      step,
      columns: Math.floor(width / step),
      rows: Math.floor(height / step),
    };
    return true;
  }

  function paint(time) {
    if (!size) return;
    const { width, height, step, columns, rows } = size;
    const light = field(columns, rows, width, height, time);
    const radius = step * 0.54;
    context.clearRect(0, 0, width, height);
    context.fillStyle = INK;
    context.beginPath();
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++) {
        const v = light[r * columns + c] ** 1.3;
        if (v < 0.05) continue;
        const x = (c + 0.5) * step;
        const y = (r + 0.5) * step;
        const rad = radius * Math.sqrt(Math.min(1, v));
        context.moveTo(x + rad, y);
        context.arc(x, y, rad, 0, 2 * Math.PI);
      }
    context.fill();
  }

  const start = performance.now();
  const now = () => (motion.matches ? 0 : (performance.now() - start) / 1000);
  let visible = true;
  let running = false;
  let last = 0;
  function frame(stamp) {
    if (!running) return;
    if (stamp - last >= TICK) {
      last = stamp;
      paint(now());
    }
    requestAnimationFrame(frame);
  }
  function update() {
    const moving = visible && !document.hidden && !motion.matches;
    if (moving && !running) {
      running = true;
      requestAnimationFrame(frame);
    } else if (!moving) {
      running = false;
    }
  }

  let pending = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => {
      if (measure()) paint(now());
    });
  }).observe(host);
  new IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.isIntersecting);
    update();
  }).observe(host);
  document.addEventListener('visibilitychange', update);
  motion.addEventListener('change', () => {
    paint(now());
    update();
  });
})();
