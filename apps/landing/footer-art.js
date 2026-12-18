// Footer drawing: a ship at sea at midnight, after the artwork the user chose. Layered hills lit
// along their ridges, a black rocky island whose shore glows on the left, a dark sea crossed by
// two bright waves, and a schooner on the right whose wake runs into the nearer wave. Everything
// is drawn here, in greys on pure black, under a film grain: the hills, the island and the far sea
// once per width, the waves and the ship at each frame. The waves swell, the ship rocks, its sails
// fill and its pennant streams, about twenty times a second; nothing moves when the visitor asks
// for reduced motion, and nothing is drawn while the band is out of sight or the page hidden.
// No dependency and no network.
(() => {
  const canvas = document.querySelector('.sea-art');
  if (!canvas) return;
  const host = canvas.parentElement;
  const context = canvas.getContext('2d');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const TICK = 50; // about twenty frames a second
  const HORIZON = 0.58; // fraction of the band's height
  const SHIP_X = 0.7; // the stern, as a fraction of the width

  // A seeded random source: the same grain and the same ripples at every visit.
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  // A smooth curve through points [x, y] in increasing x, as a function of x; flat past its ends.
  function curve(points) {
    return (x) => {
      let i = 0;
      while (i < points.length - 2 && x > points[i + 1][0]) i++;
      const [x0, y0] = points[i];
      const [x1, y1] = points[i + 1];
      const before = points[i - 1] ?? points[i];
      const after = points[i + 2] ?? points[i + 1];
      const span = x1 - x0;
      const m0 = ((y1 - before[1]) / (x1 - before[0])) * span;
      const m1 = ((after[1] - y0) / (after[0] - x0)) * span;
      const t = Math.min(1, Math.max(0, (x - x0) / span));
      const t2 = t * t;
      const t3 = t2 * t;
      return (
        (2 * t3 - 3 * t2 + 1) * y0 +
        (t3 - 2 * t2 + t) * m0 +
        (3 * t2 - 2 * t3) * y1 +
        (t3 - t2) * m1
      );
    };
  }

  // The hills behind the horizon, from back to front: their ridge (fractions of the band) and how
  // much moonlight it catches.
  // prettier-ignore
  const HILLS = [
    [0.32, [[-0.02, 0.2], [0.06, 0.14], [0.16, 0.11], [0.28, 0.09], [0.4, 0.12], [0.5, 0.2], [0.6, 0.3], [0.7, 0.42], [0.8, 0.5], [1.02, 0.56]]],
    [0.34, [[-0.02, 0.3], [0.06, 0.24], [0.14, 0.2], [0.22, 0.215], [0.32, 0.27], [0.42, 0.3], [0.52, 0.36], [0.62, 0.44], [0.72, 0.54], [1.02, 0.6]]],
    [0.38, [[0.66, 0.62], [0.74, 0.5], [0.81, 0.37], [0.87, 0.31], [0.93, 0.32], [0.98, 0.36], [1.02, 0.37]]],
    [0.36, [[-0.02, 0.4], [0.08, 0.35], [0.2, 0.33], [0.3, 0.37], [0.4, 0.44], [0.5, 0.46], [0.6, 0.53], [0.7, 0.62]]],
    [0.4, [[0.74, 0.62], [0.8, 0.54], [0.87, 0.48], [0.94, 0.44], [1.02, 0.45]]],
    [0.4, [[-0.02, 0.5], [0.05, 0.47], [0.12, 0.48], [0.22, 0.53], [0.32, 0.6]]],
  ].map(([light, points]) => ({ light, ridge: curve(points) }));

  // The island's rocks: [x, height above the sea], measured on the artwork, whose width is five
  // times its height. Drawn to the band's height so the rocks keep their shape on any screen.
  // prettier-ignore
  const ROCKS = [
    [[0.025, 0], [0.032, 0.013], [0.039, 0.027], [0.045, 0.059], [0.052, 0.064], [0.058, 0.059], [0.064, 0.085], [0.07, 0.107], [0.077, 0.12], [0.086, 0.118], [0.093, 0.102], [0.1, 0.077], [0.104, 0.056], [0.109, 0.061], [0.113, 0.059], [0.12, 0.035], [0.127, 0.013], [0.132, 0]],
    [[0.136, 0], [0.141, 0.019], [0.146, 0.032], [0.152, 0.029], [0.156, 0.013], [0.16, 0]],
    [[0.161, 0], [0.163, 0.011], [0.167, 0.013], [0.17, 0]],
  ];

  // A path along a function of x, from one end of the band to the other.
  function trace(width, y, step = 3) {
    const path = new Path2D();
    for (let x = 0; x <= width + step; x += step) {
      if (x === 0) path.moveTo(x, y(x));
      else path.lineTo(x, y(x));
    }
    return path;
  }

  // The light that falls off below a crest: a one-pixel column, stretched to the depth wanted.
  const strip = document.createElement('canvas');
  strip.width = 1;
  strip.height = 128;
  {
    const g = strip.getContext('2d');
    const fade = g.createLinearGradient(0, 0, 0, 128);
    for (let i = 0; i <= 8; i++) fade.addColorStop(i / 8, `rgba(172,172,178,${(1 - i / 8) ** 2})`);
    g.fillStyle = fade;
    g.fillRect(0, 0, 1, 128);
  }

  // The area under a crest, down to a floor: dark, lit just below the crest, as moonlight on a
  // slope. Returns the crest's path.
  function litBelow(g, width, floor, y, light, depth) {
    const shade = typeof light === 'function' ? light : () => light;
    const edge = trace(width, y);
    const area = new Path2D(edge);
    area.lineTo(width, floor);
    area.lineTo(0, floor);
    area.closePath();
    g.fillStyle = '#030303';
    g.fill(area);
    g.save();
    g.clip(area);
    const step = 2;
    for (let x = 0; x < width; x += step) {
      g.globalAlpha = shade(x / width);
      g.drawImage(strip, x, y(x + step / 2) - 1, step, depth);
    }
    g.restore();
    return edge;
  }

  // A crest's bright edge as a ribbon, thick where the wave catches most light and thin at its ends.
  function ribbon(width, y, thickness) {
    const path = new Path2D();
    const step = 3;
    for (let x = 0; x <= width + step; x += step) {
      const top = y(x) - thickness(x / width) / 2;
      if (x === 0) path.moveTo(x, top);
      else path.lineTo(x, top);
    }
    for (let x = Math.ceil((width + step) / step) * step; x >= 0; x -= step)
      path.lineTo(x, y(x) + thickness(x / width) / 2);
    path.closePath();
    return path;
  }

  // A level along the band from [position, level] stops, straight between them.
  const levels = (stops) => (u) => {
    let i = 0;
    while (i < stops.length - 2 && u > stops[i + 1][0]) i++;
    const [u0, a] = stops[i];
    const [u1, b] = stops[i + 1];
    return a + (b - a) * Math.min(1, Math.max(0, (u - u0) / (u1 - u0)));
  };

  let size = null;
  let base = null; // the still layers
  let scene = null; // what depends on the band's size
  const grains = []; // film grain frames, cycled

  function noise(width, height) {
    const layer = document.createElement('canvas');
    layer.width = width;
    layer.height = height;
    const g = layer.getContext('2d');
    const image = g.createImageData(width, height);
    for (let i = 0; i < image.data.length; i += 4) {
      const v = random() * 255;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = v;
      image.data[i + 3] = 255;
    }
    g.putImageData(image, 0, 0);
    return layer;
  }

  function paintBase(width, height, ratio) {
    const layer = document.createElement('canvas');
    layer.width = Math.round(width * ratio);
    layer.height = Math.round(height * ratio);
    const g = layer.getContext('2d');
    g.scale(ratio, ratio);
    g.fillStyle = '#000';
    g.fillRect(0, 0, width, height);
    const horizon = height * HORIZON;
    // Hills, back to front: each lit below its ridge, its ridge a thin line of light.
    for (const { light, ridge } of HILLS) {
      const y = (x) => Math.min(horizon, ridge(x / width) * height);
      litBelow(g, width, horizon, y, light, height * 0.15);
      const rim = new Path2D();
      let open = false;
      for (let x = 0; x <= width + 2; x += 2) {
        const top = y(x);
        if (top > horizon - 2) open = false;
        else if (!open) {
          rim.moveTo(x, top);
          open = true;
        } else rim.lineTo(x, top);
      }
      g.save();
      g.strokeStyle = 'rgba(240,240,245,0.45)';
      g.lineWidth = 1;
      g.shadowColor = 'rgba(255,255,255,0.6)';
      g.shadowBlur = 5;
      g.stroke(rim);
      g.restore();
    }
    // The far sea: near black, with two long swells and ripples of light near the horizon.
    const sea = g.createLinearGradient(0, horizon, 0, height);
    sea.addColorStop(0, '#0d0d0e');
    sea.addColorStop(0.25, '#030303');
    sea.addColorStop(1, '#000');
    g.fillStyle = sea;
    g.fillRect(0, horizon, width, height - horizon);
    for (const [lift, phase] of [
      [0.635, 0.4],
      [0.68, 2.1],
    ]) {
      const y = (x) => (lift + 0.01 * Math.sin((x / width) * 11 + phase)) * height;
      const edge = litBelow(g, width, height, y, 0.16, height * 0.05);
      g.strokeStyle = 'rgba(220,220,225,0.12)';
      g.lineWidth = 1;
      g.stroke(edge);
    }
    seed = 5;
    g.lineCap = 'round';
    for (let i = 0; i < 36; i++) {
      const y = horizon + 2 + random() ** 3 * height * 0.09;
      const x = random() * width;
      const length = width * (0.015 + random() * 0.08);
      g.strokeStyle = `rgba(225,225,230,${0.03 + random() * 0.1})`;
      g.lineWidth = 0.8;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + length, y);
      g.stroke();
    }
    g.save();
    g.fillStyle = 'rgba(235,235,240,0.32)';
    g.shadowColor = 'rgba(255,255,255,0.5)';
    g.shadowBlur = 4;
    g.fillRect(0, horizon - 0.5, width, 1);
    g.restore();
    // The island: black rocks against a haze, their crest lit, their shore white with surf.
    const { rock } = scene;
    g.save();
    g.translate(rock.x(0.085), horizon);
    g.scale(1, 0.55);
    const haze = g.createRadialGradient(0, 0, 0, 0, 0, rock.size * 0.12);
    haze.addColorStop(0, 'rgba(225,225,230,0.5)');
    haze.addColorStop(0.5, 'rgba(225,225,230,0.16)');
    haze.addColorStop(1, 'rgba(225,225,230,0)');
    g.fillStyle = haze;
    g.fillRect(-rock.size * 0.12, -rock.size * 0.12, rock.size * 0.24, rock.size * 0.12);
    g.restore();
    for (const points of ROCKS) {
      const top = curve(points);
      const from = rock.x(points[0][0]);
      const to = rock.x(points[points.length - 1][0]);
      const edge = new Path2D();
      for (let x = from; x <= to + 0.5; x += 1) {
        const y = horizon - Math.max(0, top(rock.u(x))) * rock.size * 0.2;
        if (x === from) edge.moveTo(x, y);
        else edge.lineTo(x, y);
      }
      const shape = new Path2D(edge);
      shape.lineTo(to, horizon + 1);
      shape.lineTo(from, horizon + 1);
      shape.closePath();
      g.fillStyle = '#050505';
      g.fill(shape);
      g.save();
      g.strokeStyle = 'rgba(235,235,240,0.6)';
      g.lineWidth = 1.1;
      g.shadowColor = 'rgba(255,255,255,0.8)';
      g.shadowBlur = 7;
      g.stroke(edge);
      g.restore();
    }
    g.save();
    const surf = g.createLinearGradient(rock.x(0.015), 0, rock.x(0.18), 0);
    for (const [at, alpha] of [
      [0, 0],
      [0.08, 0.95],
      [0.7, 0.95],
      [0.78, 0.5],
      [0.9, 0.8],
      [1, 0],
    ])
      surf.addColorStop(at, `rgba(255,255,255,${alpha})`);
    g.strokeStyle = surf;
    g.shadowColor = 'rgba(255,255,255,0.95)';
    g.shadowBlur = 12;
    g.lineWidth = 1.8;
    g.beginPath();
    g.moveTo(rock.x(0.015), horizon + 1);
    g.lineTo(rock.x(0.18), horizon + 1);
    g.stroke();
    g.shadowBlur = 0;
    seed = 9;
    for (let i = 0; i < 16; i++) {
      const x = rock.x(0.02 + random() * 0.15);
      const y = horizon + 3 + random() ** 1.5 * rock.size * 0.012;
      g.strokeStyle = `rgba(235,235,240,${0.1 + random() * 0.35})`;
      g.lineWidth = 0.8;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + rock.size * (0.004 + random() * 0.018), y);
      g.stroke();
    }
    g.restore();
    // A fine grain over everything lit, as in the artwork: black stays black.
    g.save();
    g.globalAlpha = 0.5;
    g.globalCompositeOperation = 'overlay';
    g.drawImage(noise(Math.ceil(width / 1.2), Math.ceil(height / 1.2)), 0, 0, width, height);
    g.restore();
    return layer;
  }

  // A sail: filled from its lit edge to its shade, with a few seams, and a bright rim.
  function sail(g, path, from, to, light, seams) {
    const fill = g.createLinearGradient(from[0], from[1], to[0], to[1]);
    fill.addColorStop(0, `rgba(250,250,252,${light})`);
    fill.addColorStop(0.5, `rgba(178,178,184,${light})`);
    fill.addColorStop(1, `rgba(92,92,98,${light})`);
    g.fillStyle = fill;
    g.fill(path);
    g.save();
    g.clip(path);
    g.strokeStyle = 'rgba(70,70,76,0.35)';
    g.lineWidth = 0.004;
    for (const [a, b] of seams) {
      g.beginPath();
      g.moveTo(a[0], a[1]);
      g.lineTo(b[0], b[1]);
      g.stroke();
    }
    g.restore();
    g.strokeStyle = 'rgba(255,255,255,0.75)';
    g.lineWidth = 0.005;
    g.stroke(path);
  }

  // The ship, with its length as the unit: stern at the waterline at (0, 0), bow to the right.
  function ship(g, x, y, length, time) {
    const roll = Math.sin(time * 1.1) * 0.014;
    const bob = Math.sin(time * 1.1 + 0.8) * length * 0.012;
    const belly = Math.sin(time * 0.7) * 0.035;
    g.save();
    g.translate(x, y + bob);
    g.rotate(roll);
    g.scale(length, length);
    g.lineJoin = 'round';
    g.lineCap = 'round';
    // The water glows where the stern parts it.
    g.save();
    g.translate(-0.1, 0.02);
    g.scale(1, 0.14);
    const wake = g.createRadialGradient(0, 0, 0, 0, 0, 0.55);
    wake.addColorStop(0, 'rgba(240,240,245,0.5)');
    wake.addColorStop(1, 'rgba(240,240,245,0)');
    g.fillStyle = wake;
    g.fillRect(-0.6, -0.6, 1.2, 1.2);
    g.restore();
    // Mainsail, aft of the mast, on its gaff and boom.
    const main = new Path2D();
    main.moveTo(0.385, -0.16);
    main.lineTo(0.39, -0.7);
    main.quadraticCurveTo(0.3, -0.78, 0.19, -0.85);
    main.quadraticCurveTo(0.0 - belly, -0.45, -0.054, -0.155);
    main.quadraticCurveTo(0.17, -0.13, 0.385, -0.16);
    sail(g, main, [0.0, -0.75], [0.38, -0.2], 0.96, [
      [
        [0.04, -0.15],
        [0.22, -0.84],
      ],
      [
        [0.13, -0.14],
        [0.27, -0.8],
      ],
      [
        [0.22, -0.14],
        [0.32, -0.76],
      ],
      [
        [0.3, -0.15],
        [0.36, -0.72],
      ],
    ]);
    // The shaded back of a staysail, just before the mast.
    const back = new Path2D();
    back.moveTo(0.405, -0.7);
    back.quadraticCurveTo(0.47, -0.45, 0.485, -0.17);
    back.lineTo(0.41, -0.16);
    back.closePath();
    g.fillStyle = 'rgba(58,58,62,0.95)';
    g.fill(back);
    g.strokeStyle = 'rgba(200,200,205,0.35)';
    g.lineWidth = 0.004;
    g.stroke(back);
    // Foresail and jib, filled by the wind.
    const fore = new Path2D();
    fore.moveTo(0.416, -0.71);
    fore.quadraticCurveTo(0.74 + belly, -0.56, 0.799, -0.184);
    fore.quadraticCurveTo(0.66, -0.23, 0.54, -0.165);
    fore.quadraticCurveTo(0.49, -0.45, 0.416, -0.71);
    sail(g, fore, [0.76, -0.45], [0.46, -0.3], 0.92, [
      [
        [0.5, -0.6],
        [0.6, -0.18],
      ],
      [
        [0.58, -0.6],
        [0.68, -0.2],
      ],
    ]);
    const jib = new Path2D();
    jib.moveTo(0.73, -0.557);
    jib.quadraticCurveTo(1.0 + belly, -0.48, 1.086, -0.232);
    jib.quadraticCurveTo(0.96, -0.26, 0.847, -0.203);
    jib.quadraticCurveTo(0.78, -0.38, 0.73, -0.557);
    sail(g, jib, [1.02, -0.4], [0.78, -0.35], 0.9, [
      [
        [0.82, -0.48],
        [0.93, -0.22],
      ],
    ]);
    // Mast, gaff band, boom and bowsprit.
    g.strokeStyle = 'rgba(230,230,235,0.95)';
    g.lineWidth = 0.009;
    g.beginPath();
    g.moveTo(0.397, -0.07);
    g.lineTo(0.397, -0.99);
    g.stroke();
    g.lineWidth = 0.006;
    g.beginPath();
    g.moveTo(-0.09, -0.146);
    g.lineTo(0.39, -0.146);
    g.moveTo(0.95, -0.145);
    g.lineTo(1.17, -0.23);
    g.stroke();
    g.fillStyle = 'rgba(230,230,235,0.95)';
    g.fillRect(0.385, -0.765, 0.024, 0.03);
    // Pennant streaming aft from the masthead.
    g.beginPath();
    for (let i = 0; i <= 16; i++) {
      const t = i / 16;
      g.lineTo(0.397 - t * 0.34, -0.975 + Math.sin(t * 9 - time * 5) * 0.014 * t);
    }
    for (let i = 16; i >= 0; i--) {
      const t = i / 16;
      g.lineTo(
        0.397 - t * 0.34,
        -0.975 + 0.034 * (1 - 0.65 * t) + Math.sin(t * 9 - time * 5) * 0.014 * t,
      );
    }
    g.closePath();
    g.fillStyle = 'rgba(242,242,246,0.92)';
    g.fill();
    // Hull: black, its edge and wale caught by the light; a cabin aft with lit windows.
    const hull = new Path2D();
    hull.moveTo(0.0, -0.06);
    hull.quadraticCurveTo(0.5, -0.06, 0.96, -0.15);
    hull.quadraticCurveTo(0.92, -0.02, 0.82, 0.04);
    hull.quadraticCurveTo(0.5, 0.075, 0.08, 0.05);
    hull.quadraticCurveTo(0.0, 0.03, 0.0, -0.06);
    const dark = g.createLinearGradient(0, -0.15, 0, 0.07);
    dark.addColorStop(0, '#141415');
    dark.addColorStop(1, '#000');
    g.fillStyle = dark;
    g.fill(hull);
    g.strokeStyle = 'rgba(225,225,230,0.75)';
    g.lineWidth = 0.005;
    g.stroke(hull);
    g.beginPath();
    g.moveTo(0.02, -0.03);
    g.quadraticCurveTo(0.5, -0.03, 0.91, -0.105);
    g.strokeStyle = 'rgba(210,210,215,0.4)';
    g.lineWidth = 0.004;
    g.stroke();
    g.beginPath();
    g.moveTo(0.46, -0.1);
    g.lineTo(0.66, -0.115);
    for (let i = 0; i <= 5; i++) {
      g.moveTo(0.46 + i * 0.04, -0.1 - i * 0.003);
      g.lineTo(0.46 + i * 0.04, -0.075 - i * 0.006);
    }
    g.strokeStyle = 'rgba(210,210,215,0.55)';
    g.lineWidth = 0.003;
    g.stroke();
    g.fillStyle = '#0a0a0b';
    g.fillRect(0.1, -0.118, 0.21, 0.06);
    g.strokeStyle = 'rgba(215,215,220,0.6)';
    g.lineWidth = 0.004;
    g.strokeRect(0.1, -0.118, 0.21, 0.06);
    g.beginPath();
    g.moveTo(0.08, -0.124);
    g.lineTo(0.33, -0.124);
    g.stroke();
    g.fillStyle = 'rgba(225,225,230,0.6)';
    for (const left of [0.125, 0.19, 0.255]) g.fillRect(left, -0.105, 0.028, 0.02);
    // White water at the bow.
    g.beginPath();
    g.moveTo(0.84, 0.03);
    g.quadraticCurveTo(0.93, 0.01, 1.0, 0.03);
    g.strokeStyle = 'rgba(240,240,245,0.6)';
    g.lineWidth = 0.006;
    g.stroke();
    g.restore();
  }

  // The two near waves: their crest at rest, how bright their edge is along the band, and how
  // they swell.
  function waves(waterline) {
    // prettier-ignore
    return [
      {
        crest: curve([[-0.02, 0.785], [0.08, 0.735], [0.16, 0.71], [0.25, 0.705], [0.37, 0.77], [0.46, 0.79], [0.56, 0.745], [SHIP_X - 0.06, 0.665], [SHIP_X, waterline], [SHIP_X + 0.12, waterline + 0.03], [1.02, waterline + 0.035]]),
        glow: levels([[0, 0], [0.06, 0.55], [0.3, 0.9], [SHIP_X - 0.05, 1], [SHIP_X, 0.7], [SHIP_X + 0.03, 0.08], [1, 0.08]]),
        light: levels([[0, 0.55], [SHIP_X + 0.02, 0.55], [SHIP_X + 0.1, 0.3], [1, 0.3]]),
        amp: 0.008,
        speed: 0.55,
      },
      {
        crest: curve([[-0.02, 0.935], [0.11, 0.91], [0.22, 0.87], [0.3, 0.85], [0.42, 0.895], [0.55, 0.95], [0.65, 0.91], [0.74, 0.85], [0.85, 0.75], [0.93, 0.7], [1.02, 0.665]]),
        glow: levels([[0, 0.2], [0.08, 0.6], [0.3, 0.95], [0.6, 0.7], [0.85, 1], [1, 0.6]]),
        light: () => 0.55,
        amp: 0.012,
        speed: 0.42,
      },
    ];
  }

  function paint(time) {
    if (!size || !base) return;
    const { width, height } = size;
    const { length, waterline, near } = scene;
    context.drawImage(base, 0, 0, width, height);
    ship(context, width * SHIP_X, height * waterline, length, time);
    // The near waves: each lit below its crest, then its bright edge, swelling as it rolls.
    for (const wave of near) {
      const y = (x) => {
        const u = x / width;
        const calm = wave === near[0] ? Math.min(1, Math.abs(u - SHIP_X) / 0.15) : 1;
        const swell =
          Math.sin(u * 9 - time * wave.speed) + 0.5 * Math.sin(u * 17 + time * wave.speed * 1.4);
        return (wave.crest(u) + wave.amp * calm * swell) * height;
      };
      litBelow(context, width, height, y, wave.light, height * 0.11);
      const thick = Math.max(2.2, height * 0.012);
      context.save();
      context.fillStyle = 'rgba(255,255,255,0.95)';
      context.shadowColor = 'rgba(255,255,255,0.9)';
      context.shadowBlur = 14;
      context.fill(ribbon(width, y, (u) => thick * wave.glow(u)));
      context.restore();
    }
    // Film grain, moving.
    const grain = grains[Math.floor(time * 12) % grains.length];
    if (grain) {
      context.save();
      context.globalAlpha = 0.3;
      context.globalCompositeOperation = 'overlay';
      context.drawImage(grain, 0, 0, width, height);
      context.restore();
    }
  }

  function measure() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return false;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    size = { width, height };
    // The artwork is five times as wide as it is high: the island and the ship keep its scale,
    // the ship a little larger on a narrow screen so it still reads.
    const unit = Math.min(width, 5 * height);
    const waterline = HORIZON + 0.025;
    const rocks = Math.max(unit, height * 3);
    scene = {
      length: Math.max(unit * 0.105, Math.min(height * 0.4, width * 0.2)),
      waterline,
      near: waves(waterline + 0.004),
      rock: {
        size: rocks,
        x: (u) => width * 0.025 + (u - 0.025) * rocks,
        u: (x) => 0.025 + (x - width * 0.025) / rocks,
      },
    };
    base = paintBase(width, height, ratio);
    grains.length = 0;
    seed = 3;
    for (let i = 0; i < 6; i++) grains.push(noise(Math.ceil(width / 1.5), Math.ceil(height / 1.5)));
    return true;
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
      // Drawn again when the band changes width, not when a phone's address bar moves.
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
