// Footer drawing: dunes at night, in a halftone of dots. A few large ridges, each with a sharp
// crest, a long face to the light and a short one in shadow, are rendered in perspective (each
// column walks the ground from near to far, as old terrain renderers did), several samples per dot,
// so the light falls off smoothly from the crests to the foot of each dune. The field is read as
// dots whose area follows the light. It is computed once per size; then a faint sheen drifts across
// the dots, like wind over sand, about twelve times a second. Still when the visitor asks for
// reduced motion, and paused while the band is out of sight or the page hidden. No dependency and
// no network.
(() => {
  const canvas = document.querySelector('.sea-art');
  if (!canvas) return;
  const host = canvas.parentElement;
  const context = canvas.getContext('2d');
  const INK = '#F2F2F3';
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const TICK = 85; // about twelve frames a second

  // Ridges, in metres on the ground: centre x and depth z, the direction of the crest (degrees),
  // height, the width of the face to the light and of the face in shadow, and half-length.
  const RIDGES = [
    [0, 2000, 190, 650, 700, 120, 1300],
    [-1700, 1400, 170, 260, 500, 90, 900],
    [1600, 1300, 195, 280, 520, 90, 900],
    [-700, 800, 175, 140, 380, 70, 700],
    [800, 700, 190, 150, 380, 70, 700],
  ].map(([cx, cz, angle, height, lit, shade, length]) => {
    const a = (angle * Math.PI) / 180;
    return { cx, cz, tx: Math.cos(a), tz: Math.sin(a), height, lit, shade, length };
  });
  const LIGHT = (() => {
    const v = [-0.8, 0.45, -0.35];
    const n = Math.hypot(...v);
    return v.map((c) => c / n);
  })();
  const EYE = 340; // the camera's height above the ground
  const HORIZON = 0.22; // where the horizon sits, as a fraction of the band's height
  const FOCAL = 1.6; // in band heights
  const SPREAD = 1.7; // how much ground each column covers sideways

  // Height of the ground, and how far up its dune a point is (0 at the foot, 1 on the crest).
  // The dunes repeat every PERIOD metres sideways: a wide band sees more of them, never bare ground.
  const PERIOD = 4400;
  let up = 0;
  const ground = (x, z) => {
    let h = 0;
    up = 0;
    const wx = x - PERIOD * Math.round(x / PERIOD);
    for (const r of RIDGES) {
      let dx = wx - r.cx;
      dx -= PERIOD * Math.round(dx / PERIOD);
      const dz = z - r.cz;
      const across = dx * -r.tz + dz * r.tx;
      const along = dx * r.tx + dz * r.tz;
      const profile =
        across >= 0 ? Math.max(0, 1 - across / r.lit) ** 0.7 : Math.max(0, 1 + across / r.shade);
      const crest = profile * Math.exp(-((along / r.length) ** 2));
      const v = r.height * crest;
      if (v > h) {
        h = v;
        up = crest;
      }
    }
    return h;
  };

  // The light of each dot, from samples taken `fine` times finer in both directions.
  function field(columns, rows, fine) {
    const width = columns * fine;
    const height = rows * fine;
    const samples = new Float32Array(width * height);
    const horizon = height * HORIZON;
    const focal = height * FOCAL;
    for (let c = 0; c < width; c++) {
      const sx = c + 0.5 - width / 2;
      let lowest = height; // the first row not yet covered, from the bottom
      for (let z = 120; z < 6000 && lowest > 0; z += 2 + z * 0.005) {
        const x = (sx / focal) * z * SPREAD;
        const h = ground(x, z);
        const row = Math.floor(horizon + ((EYE - h) / z) * focal);
        if (row >= lowest) continue;
        const crest = up;
        const e = 2;
        const gx = (ground(x + e, z) - ground(x - e, z)) / (2 * e);
        const gz = (ground(x, z + e) - ground(x, z - e)) / (2 * e);
        const n = Math.hypot(gx, 1, gz);
        const lambert = Math.max(0, (-gx * LIGHT[0] + LIGHT[1] - gz * LIGHT[2]) / n);
        const fog = Math.exp(-z / 4500);
        const v = lambert ** 1.4 * (0.03 + 0.97 * crest ** 1.6) * (0.35 + 0.65 * fog);
        for (let r = Math.max(0, row); r < lowest; r++) samples[r * width + c] = v;
        lowest = Math.max(0, row);
      }
    }
    const light = new Float32Array(columns * rows);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++) {
        let sum = 0;
        for (let i = 0; i < fine; i++)
          for (let j = 0; j < fine; j++) sum += samples[(r * fine + i) * width + c * fine + j];
        light[r * columns + c] = sum / (fine * fine);
      }
    return light;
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
    const pitch = width < 600 ? 6 : 8;
    const columns = Math.floor(width / pitch);
    const rows = Math.floor(height / pitch);
    // The grid's spare pixels are shared by both sides, and left above it.
    const left = (width - columns * pitch) / 2;
    const top = height - rows * pitch;
    const light = field(columns, rows, width < 600 ? 2 : 3);
    size = { width, height, pitch, columns, rows, left, top, light };
    return true;
  }

  function paint(time) {
    if (!size) return;
    const { width, height, pitch, columns, rows, left, top, light } = size;
    const radius = pitch * 0.5;
    context.clearRect(0, 0, width, height);
    context.fillStyle = INK;
    context.beginPath();
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < columns; c++) {
        const v = light[r * columns + c];
        if (v < 0.03) continue;
        // A faint sheen drifts across the dunes; without motion, it holds still.
        const sheen = 0.9 + 0.1 * Math.sin((c / columns) * 7 - (r / rows) * 2.5 - time * 0.6);
        const rad = radius * Math.sqrt(Math.min(1, v * sheen));
        const x = left + (c + 0.5) * pitch;
        const y = top + (r + 0.5) * pitch;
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
  let measured = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => {
      // Computed again when the band changes width, not when a phone's address bar moves.
      if (size && host.clientWidth === measured) return;
      measured = host.clientWidth;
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
