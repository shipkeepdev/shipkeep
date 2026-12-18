// Footer drawing: the midnight sea of the chosen artwork (sea.webp), brought to life on the GPU.
// The swell lifts the bright waves as it runs, light glides along their crests, the far sea
// shimmers, the schooner rocks about its waterline, its pennant streams, and a film grain moves
// over it all. sea-mask.png marks the ship in red and the pennant in green. Without WebGL the
// artwork stays still, as it does for visitors who ask for reduced motion, and nothing is drawn
// while the band is out of sight or the page hidden. No dependency and no network beyond the two
// images.
(() => {
  const canvas = document.querySelector('.sea-art');
  const art = document.querySelector('.sea-img');
  if (!canvas || !art) return;
  const host = canvas.parentElement;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const TICK = 1000 / 24; // about twenty-four frames a second
  const ART = [1828, 360]; // the artwork's size, in its own pixels

  const VERTEX = 'attribute vec2 corner; void main() { gl_Position = vec4(corner, 0.0, 1.0); }';
  // Positions are in the artwork's pixels, y down; the ship's waterline is near y = 214.
  const FRAGMENT = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #else
    precision mediump float;
    #endif
    uniform sampler2D scene;
    uniform sampler2D marks;
    uniform vec2 size;
    uniform vec3 place;
    uniform float time;
    uniform float seed;
    uniform float cell;
    const vec2 ART = vec2(1828.0, 360.0);
    const vec2 PIVOT = vec2(1372.0, 214.0);

    float hash(vec2 v) { return fract(sin(dot(v, vec2(12.9898, 78.233))) * 43758.5453); }

    void main() {
      vec2 frag = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
      vec2 p = vec2(frag.x - place.x, frag.y) / place.y;
      vec3 mark = texture2D(marks, p / ART).rgb;
      float ship = mark.r;
      // The schooner rocks about its waterline and rises a little on the swell.
      float angle = 0.006 * sin(time * 1.1);
      vec2 d = p - PIVOT;
      vec2 rocked = PIVOT + vec2(d.x * cos(angle) - d.y * sin(angle), d.x * sin(angle) + d.y * cos(angle));
      rocked.y += 0.8 * sin(time * 1.1 + 0.9);
      vec2 q = mix(p, rocked, ship);
      // Its pennant streams: the wave grows from the mast to the tip.
      float along = clamp((1346.0 - p.x) / 70.0, 0.0, 1.0);
      q.y += mark.g * along * 2.4 * sin(along * 8.0 - time * 5.0);
      // The swell lifts the near waves as it runs; the far sea shimmers.
      float near = smoothstep(222.0, 262.0, p.y) * (1.0 - ship);
      q.y += near * (2.6 * sin(p.x * 0.011 - time * 0.8) + 1.1 * sin(p.x * 0.029 + time * 1.2));
      float far = smoothstep(199.0, 205.0, p.y) * (1.0 - smoothstep(218.0, 232.0, p.y)) * (1.0 - ship);
      q.x += far * 0.9 * sin(p.y * 1.3 + time * 1.6);
      vec3 color = texture2D(scene, q / ART).rgb;
      // Light glides along the bright crests.
      float crest = smoothstep(0.42, 0.85, dot(color, vec3(0.3333))) * smoothstep(205.0, 228.0, p.y) * (1.0 - ship);
      float run = mod(time * 110.0, 2600.0) - 400.0;
      color += crest * 0.38 * exp(-pow((p.x - run) / 110.0, 2.0));
      // On screens wider than the artwork, its ends fade to black.
      if (place.z > 0.0) color *= smoothstep(0.0, place.z, p.x) * smoothstep(0.0, place.z, ART.x - p.x);
      // Film grain, laid over the light: black stays black.
      float n = hash(floor(frag / cell) + seed);
      vec3 laid = mix(2.0 * color * n, 1.0 - 2.0 * (1.0 - color) * (1.0 - n), step(0.5, color));
      gl_FragColor = vec4(clamp(mix(color, laid, 0.2), 0.0, 1.0), 1.0);
    }
  `;

  const loaded = (image) =>
    image.complete && image.naturalWidth
      ? Promise.resolve(image)
      : new Promise((resolve, reject) => {
          image.addEventListener('load', () => resolve(image), { once: true });
          image.addEventListener('error', reject, { once: true });
        });

  let gl = null;
  const uniforms = {};

  // Sets WebGL up with the artwork and its marks; false when the browser cannot.
  function setup(scene, marks) {
    gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return false;
    const shader = (type, source) => {
      const unit = gl.createShader(type);
      gl.shaderSource(unit, source);
      gl.compileShader(unit);
      return gl.getShaderParameter(unit, gl.COMPILE_STATUS) ? unit : null;
    };
    const vertex = shader(gl.VERTEX_SHADER, VERTEX);
    const fragment = shader(gl.FRAGMENT_SHADER, FRAGMENT);
    if (!vertex || !fragment) return false;
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);
    // One triangle that covers the whole canvas.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'corner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    for (const [unit, name, image] of [
      [0, 'scene', scene],
      [1, 'marks', marks],
    ]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
    }
    for (const name of ['size', 'place', 'time', 'seed', 'cell'])
      uniforms[name] = gl.getUniformLocation(program, name);
    return true;
  }

  let ready = false;
  function measure() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return false;
    // Device pixels per CSS pixel of the band, counting any zoom on the page (phones use one).
    const zoom = host.getBoundingClientRect().width / width || 1;
    const ratio = Math.min(2, window.devicePixelRatio || 1) * zoom;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    // The artwork fills the band's height. A narrow screen keeps the ship in view; a screen wider
    // than the artwork centres it and lets its ends fade.
    const scale = height / ART[1];
    const drawn = ART[0] * scale;
    let left = 0;
    let fade = 0;
    if (drawn > width + 1) left = Math.min(0, Math.max(width - drawn, width * 0.62 - drawn * 0.75));
    else if (drawn < width - 1) {
      left = (width - drawn) / 2;
      fade = ART[0] * 0.08;
    }
    gl.uniform2f(uniforms.size, canvas.width, canvas.height);
    gl.uniform3f(uniforms.place, left * ratio, scale * ratio, fade);
    gl.uniform1f(uniforms.cell, ratio);
    return true;
  }

  function paint(time) {
    if (!ready) return;
    gl.uniform1f(uniforms.time, time);
    gl.uniform1f(uniforms.seed, Math.floor(time * 12) % 64);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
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
    const moving = ready && visible && !document.hidden && !motion.matches;
    if (moving && !running) {
      running = true;
      requestAnimationFrame(frame);
    } else if (!moving) {
      running = false;
    }
  }

  const marks = new Image();
  marks.src = '/sea-mask.png';
  Promise.all([loaded(art), loaded(marks)])
    .then(([scene]) => {
      if (!setup(scene, marks) || !measure()) return;
      ready = true;
      paint(now());
      update();
      let pending = 0;
      let measured = host.clientWidth;
      new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => {
          // Drawn again when the band changes width, not when a phone's address bar moves.
          if (host.clientWidth === measured) return;
          measured = host.clientWidth;
          if (measure()) paint(now());
        });
      }).observe(host);
      // If the GPU drops the drawing, the still artwork under the canvas shows instead.
      canvas.addEventListener('webglcontextlost', () => {
        ready = false;
        update();
        canvas.remove();
      });
    })
    .catch(() => {});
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
