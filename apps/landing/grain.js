// Grains: the ship, the sky and the sea are drawn from grains of light, and the ship becomes solid with
// the deployment under it. Each floor of the server has its own cloud of grains. The pictures are the ones
// the style sheet shows: where WebGL is missing, they simply stay as they are.
(() => {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;

  const VERTEX = `#version 300 es
in vec2 at; void main(){ gl_Position=vec4(at,0.,1.); }`;
  const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uPicture,uLamps,uShip;
uniform vec2 uSize; uniform vec4 uFit; uniform float uTime,uEdge,uHorizon,uPx,uDay,uLit; uniform vec4 uWords[8];
out vec4 color;
vec4 rnd(vec2 p){ vec4 q=fract(vec4(p.xyxy)*vec4(.1031,.1030,.0973,.1099)); q+=dot(q,q.wzxy+33.33); return fract((q.xxyz+q.yzzw)*q.zywx); }
float lum(vec3 c){ return dot(c,vec3(.2126,.7152,.0722)); }
vec2 place(vec2 p){ return p*uFit.xy+uFit.zw; }
// How solid the ship is there: the edge moves from stern to bow, each grain a little before or after it.
float solid(vec2 u,float r){ return smoothstep(.035,-.035,u.x+(r-.5)*.13-uEdge); }
vec3 picture(vec2 u,float on){ vec3 c=texture(uPicture,u).rgb; return uLit>.5 ? 1.-(1.-c)*(1.-texture(uLamps,u).rgb*on) : c; }
// Near the words the grains settle into the smooth picture, so that they stay easy to read.
float calm(vec2 p){ float c=1.; for(int i=0;i<8;i++){ vec4 b=uWords[i]; c*=smoothstep(4.*uPx,120.*uPx,length(max(max(b.xy-p,p-b.zw),0.))); } return 1.-c; }
float disc(float d,float r){ return smoothstep(r+.6,r-.6,d)*step(.22,r); }
void main(){
  vec2 p=vec2(gl_FragCoord.x,uSize.y-gl_FragCoord.y), u=place(p);
  float ship=texture(uShip,u).r; vec3 o=vec3(0.);
  if(ship<.98){ // the sky in round grains, the sea in flat ones that glitter
    bool sea=u.y>uHorizon; vec2 cell=uPx*(sea?vec2(6.2,2.7):vec2(3.5)); float s=uPx*(sea?2.7:3.5);
    vec3 here=picture(u,solid(u,.5)); o=uDay>.5 ? mix(vec3(1.),here,.72) : here*.42;
    vec2 k=floor(p/cell-.5);
    for(int j=0;j<2;j++) for(int i=0;i<2;i++){
      vec2 id=k+vec2(i,j); vec4 r=rnd(id+(sea?71.:0.)); vec2 c=(id+.5+(r.xy-.5)*.42)*cell, q=place(c);
      vec3 g=picture(q,solid(q,r.z)); float l=lum(g), v=uDay>.5 ? (1.-l)*.85 : l*.8;
      float beat=.5+.5*sin(uTime*(.5+r.z*1.7)+r.w*6.283);
      if(sea) v*=mix(.6,1.3,beat*beat); else if(uDay<.5&&r.w>.9965) v+=.42*beat;
      vec2 d=p-c; if(sea) d.x*=.46;
      float a=disc(length(d),s*.62*sqrt(clamp(v,0.,1.1)));
      vec3 ink=uDay>.5 ? g*.7 : g/max(l,.03)*pow(l,.62)*.94;
      o=uDay>.5 ? mix(o,ink,a*.62) : max(o,ink*a);
    }
    o=mix(o,uDay>.5?here:here*.74,calm(p)*.9);
  }
  if(ship>.02){ // the ship: a cloud of grains first, then itself
    float s=uPx*2.5; vec2 k=floor(p/s-.5); vec3 cloud=uDay>.5?vec3(.97):texture(uPicture,u).rgb*.55;
    for(int j=0;j<2;j++) for(int i=0;i<2;i++){
      vec2 id=k+vec2(i,j); vec4 r=rnd(id+13.); vec2 c=(id+.5+(r.xy-.5)*.5)*s, q=place(c); vec3 g=picture(q,1.); float l=lum(g);
      float beat=.86+.14*sin(uTime*(.8+r.z)+r.w*6.283);
      if(uDay>.5) cloud=mix(cloud,g*.7,disc(distance(p,c),s*.60*sqrt(clamp(1.02-l,0.,1.))*beat));
      else cloud=max(cloud,mix(vec3(l),g,.55)*disc(distance(p,c),s*.60*sqrt(min(1.,pow(l,.7)*.95))*beat));
    }
    vec4 r=rnd(floor(p/s)+13.); float on=solid(u,r.z); vec3 real=picture(u,1.);
    real*=1.+.13*(rnd(p+floor(uTime*8.)*17.).x-.5);
    o=mix(o,mix(cloud,real,on),smoothstep(.02,.98,ship));
  }
  color=vec4(o,1.);
}`;

  // Where the light has reached, in part of the picture's width, at each step of the deployment.
  const EDGES = [0.3, 0.45, 0.56, 0.72];

  const load = async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  };

  /** Draws `host`'s own background picture in grains, on a canvas over it, calmer behind `words`. */
  const scene = (host, horizon, words) => {
    const canvas = document.createElement('canvas');
    // Without a graphics chip the processor would draw: the pictures alone are better there.
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      failIfMajorPerformanceCaveat: true,
    });
    if (!gl) return;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'at');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const uniform = (name) => gl.getUniformLocation(program, name);
    const at = Object.fromEntries(
      ['uSize', 'uFit', 'uTime', 'uEdge', 'uHorizon', 'uPx', 'uDay', 'uLit', 'uWords'].map((n) => [
        n,
        uniform(n),
      ]),
    );
    const textures = ['uPicture', 'uLamps', 'uShip'].map((name, unit) => {
      gl.uniform1i(uniform(name), unit);
      return gl.createTexture();
    });
    const fill = (unit, image) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, textures[unit]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };

    let shown = '';
    let size = null;
    let edge = EDGES[0];
    let seen = false;
    let stopped = false;
    let frame = 0;
    let last = 0;
    // The first pictures are timed: a machine that takes too long over one keeps the plain picture.
    let timed = 0;
    let quickest = Infinity;

    const draw = (now) => {
      const box = host.getBoundingClientRect();
      const density = Math.min(devicePixelRatio || 1, box.width > 700 ? 1.5 : 2);
      const [w, h] = [box.width, box.height].map((v) => Math.max(1, Math.round(v * density)));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
      // The picture covers the box as the style sheet says.
      const scale = Math.max(w / size.width, h / size.height);
      const [fw, fh] = [size.width * scale, size.height * scale];
      const left = (w - fw) * (parseFloat(getComputedStyle(host).backgroundPositionX) / 100);
      gl.uniform2f(at.uSize, w, h);
      gl.uniform4f(at.uFit, 1 / fw, 1 / fh, -left / fw, -(h - fh) / fh);
      gl.uniform1f(at.uTime, motion.matches ? 0 : (now / 1000) % 1000);
      gl.uniform1f(at.uEdge, edge);
      gl.uniform1f(at.uHorizon, horizon());
      gl.uniform1f(at.uPx, density * (box.width > 700 ? 1 : 0.86));
      const places = [];
      for (const word of words) {
        const range = document.createRange();
        range.selectNodeContents(word);
        const r = range.getBoundingClientRect();
        places.push(r.left - box.left, r.top - box.top, r.right - box.left, r.bottom - box.top);
      }
      const none = new Float32Array(32).fill(-1e4);
      none.set(places.map((v) => v * density));
      gl.uniform4fv(at.uWords, none);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    /** Whether the graphics chip draws one picture in little enough time. */
    const quick = (began) => {
      if (timed === 6) return true;
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      quickest = Math.min(quickest, performance.now() - began);
      timed += 1;
      return timed < 6 || quickest < 30;
    };
    const tick = (now) => {
      frame = 0;
      if (stopped || !seen || document.hidden || !size) return;
      const goal = motion.matches ? 1.2 : (EDGES[host.dataset.step] ?? 1.2);
      // About 24 pictures a second are enough for grains, fewer where one of them takes long.
      if (now - last > Math.max(40, timed === 6 ? quickest * 4 : 0) || motion.matches) {
        const step = Math.min(0.2, (now - last) / 1000);
        edge = motion.matches ? goal : edge + (goal - edge) * (1 - Math.exp(-step * 2.4));
        last = now;
        const began = performance.now();
        draw(now);
        if (!quick(began)) {
          stopped = true;
          canvas.remove();
          return;
        }
        if (!canvas.isConnected) host.append(canvas);
      }
      if (!motion.matches) wake();
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };

    // The pictures follow the theme and the width of the screen.
    const dress = async () => {
      const url = getComputedStyle(host).backgroundImage.match(/url\("?([^")]+)"?\)/)?.[1];
      if (!url || url === shown) return wake();
      shown = url;
      // Until the new picture is ready, the style sheet shows it.
      size = null;
      canvas.remove();
      const day = /-day[^/]*$/.test(url);
      const lit = !day && host.id === 'sk-scene';
      try {
        const [picture, ship, lamps] = await Promise.all([
          load(url),
          load(url.replace(/-(night|day)(?=[^/]*$)/, '-ship')),
          lit ? load(url.replace('.webp', '-lamps.webp')) : null,
        ]);
        if (shown !== url) return;
        fill(0, picture);
        fill(1, lamps ?? ship);
        fill(2, ship);
        size = picture;
        gl.uniform1f(at.uDay, day ? 1 : 0);
        gl.uniform1f(at.uLit, lit ? 1 : 0);
        wake();
      } catch {
        // A picture did not come: the page keeps the one it shows.
      }
    };
    canvas.addEventListener('webglcontextlost', () => {
      canvas.remove();
      size = null;
    });
    new IntersectionObserver(
      (entries) => {
        seen = entries.at(-1).isIntersecting;
        if (seen) dress();
      },
      { rootMargin: '200px' },
    ).observe(host);
    new MutationObserver(dress).observe(root, { attributeFilter: ['data-theme'] });
    addEventListener('resize', dress);
    document.addEventListener('visibilitychange', wake);
    motion.addEventListener('change', wake);
    // The words move once their font is there.
    document.fonts.ready.then(wake);
  };

  const narrow = matchMedia('(max-width: 760px)');
  const hero = document.querySelector('#sk-scene');
  const all = (selector) => [...document.querySelectorAll(selector)];
  if (hero)
    scene(
      hero,
      () => (narrow.matches ? 0.8125 : 0.7805),
      all('.hb .pill,.hb h1,.hb .lead,.hb .ctas,.hb .hsp'),
    );
  const sea = document.querySelector('.sea');
  if (sea) scene(sea, () => 0.554, all('.fc ul,.fb .word,.fb .dim').slice(0, 8));

  // The server: beside each floor's picture, the same floor in grains, shown while another one is chosen.
  const cloud = async (floor) => {
    // A few milliseconds at a time leave the page free to scroll.
    let since = performance.now();
    const breathe = async () => {
      if (performance.now() - since < 6) return;
      await new Promise((done) => setTimeout(done));
      since = performance.now();
    };
    const image = floor.querySelector('img');
    await image.decode();
    const [w, h] = [image.naturalWidth, image.naturalHeight];
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const pen = canvas.getContext('2d', { willReadFrequently: true });
    pen.drawImage(image, 0, 0);
    const sharp = pen.getImageData(0, 0, w, h).data;
    // Around each place, how bright it is on the whole: what differs from it is a detail to keep.
    const small = document.createElement('canvas');
    small.width = w / 20;
    small.height = h / 20;
    small.getContext('2d').drawImage(image, 0, 0, small.width, small.height);
    pen.clearRect(0, 0, w, h);
    pen.drawImage(small, 0, 0, w, h);
    const soft = pen.getImageData(0, 0, w, h).data;
    const light = (d, i) =>
      ((0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255) * (d[i + 3] / 255);
    // A dark body first, so that what stands behind a floor does not show through it.
    const body = pen.createImageData(w, h);
    for (let i = 0; i < sharp.length; i += 4) {
      if (i % (w * 64) === 0) await breathe();
      body.data.fill(light(sharp, i) * 62, i, i + 3);
      body.data[i + 3] = sharp[i + 3];
    }
    pen.putImageData(body, 0, 0);
    pen.globalCompositeOperation = 'source-atop';
    const step = 4.4;
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let y = step / 2; y < h; y += step) {
      await breathe();
      for (let x = step / 2; x < w; x += step) {
        const [gx, gy] = [x + (random() - 0.5) * 2.4, y + (random() - 0.5) * 2.4];
        const i = 4 * (Math.min(h - 1, Math.max(0, gy | 0)) * w + Math.min(w - 1, gx | 0));
        if (sharp[i + 3] < 128) continue;
        const l = light(sharp, i);
        const value = Math.min(1, Math.max(0.03, 0.3 * l + 1.9 * (l - light(soft, i)) + 0.04));
        const tone = Math.round(64 + 116 * Math.min(1, value * 1.5));
        pen.fillStyle = `rgb(${tone},${tone},${tone})`;
        pen.beginPath();
        pen.arc(gx, gy, step * 0.6 * Math.sqrt(value), 0, 7);
        pen.fill();
      }
    }
    floor.append(canvas);
    floor.classList.add('grained');
  };
  const stack = document.querySelector('.stack');
  if (stack)
    new IntersectionObserver(
      async (entries, watch) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        watch.disconnect();
        for (const floor of stack.children) await cloud(floor).catch(() => {});
      },
      { rootMargin: '600px' },
    ).observe(stack);
})();
