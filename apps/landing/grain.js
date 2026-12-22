// Grains: the ship, the sky and the sea are drawn from grains of light, and the ship becomes solid with
// the deployment under it. The hand that keeps the keys is made of grains too. The pictures are the ones the
// page shows: where WebGL is missing, they simply stay as they are.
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
// Light as grains: an even background, and on each cell a grain as large as the light there.
vec3 grains(vec2 p,vec3 here,bool sea){
  vec2 cell=uPx*(sea?vec2(6.2,2.7):vec2(3.5)); float s=uPx*(sea?2.7:3.5);
  vec3 o=uDay>.5 ? mix(vec3(1.),here,.72) : here*.42;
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
  return o;
}
void main(){
  vec2 p=vec2(gl_FragCoord.x,uSize.y-gl_FragCoord.y), u=place(p);
  float ship=texture(uShip,u).r; vec3 o=vec3(0.);
  if(ship<.98){ // round grains in the sky, flat ones that glitter on the sea, and both where they meet
    vec3 here=picture(u,solid(u,.5)); float sea=smoothstep(uHorizon-.05,uHorizon+.13,u.y);
    if(sea<1.) o=grains(p,here,false);
    if(sea>0.) o=mix(o,grains(p,here,true),sea);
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

  const link = (gl, vertex, fragment) => {
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    return program;
  };
  const places = (gl, program, names) =>
    Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)]));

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
    const program = link(gl, VERTEX, FRAGMENT);
    if (!program) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'at');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const at = places(gl, program, [
      'uSize',
      'uFit',
      'uTime',
      'uEdge',
      'uHorizon',
      'uPx',
      'uDay',
      'uLit',
      'uWords',
    ]);
    const textures = ['uPicture', 'uLamps', 'uShip'].map((name, unit) => {
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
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
  const deck = document.querySelector('.deck');
  if (deck) scene(deck, () => (narrow.matches ? 0.655 : 0.38), all('.ab>*'));
  const sea = document.querySelector('.sea');
  if (sea) scene(sea, () => 0.554, all('.fc ul,.fb .word,.fb .dim').slice(0, 8));

  // The hand that keeps the keys: its grains rise from the wrist and gather, then stay still.
  const HAND = `#version 300 es
in vec3 at; uniform vec2 uSize; uniform float uTime,uStep,uPx,uDay; out float radius; out vec3 ink; out float shown;
vec4 rnd(vec2 p){ vec4 q=fract(vec4(p.xyxy)*vec4(.1031,.1030,.0973,.1099)); q+=dot(q,q.wzxy+33.33); return fract((q.xxyz+q.yzzw)*q.zywx); }
void main(){
  vec4 r=rnd(at.xy*7.); vec2 p=at.xy, part=p/uSize; float away=clamp(distance(part,vec2(1.))/1.05,0.,1.);
  float t=clamp((uTime-away*.75-r.x*.3)/.95,0.,1.), left=pow(1.-t,3.);
  p+=left*(vec2(cos(r.y*6.283),sin(r.y*6.283))*(14.+80.*r.z*r.z)+vec2(46.,74.)*(.5+r.w));
  float v=at.z, dense=uDay>.5 ? pow(1.-v,1.15)*.94+.05 : pow(v,1.25)*1.02;
  radius=uStep*.56*sqrt(clamp(dense,0.,1.))*uPx; shown=smoothstep(0.,.35,t)*step(uDay>.5?-1.:.06,v);
  // The brass throws a little of its colour on the fingers that hold it.
  float warm=exp(-pow(distance(part*vec2(.72,1.),vec2(.455,.31))/.17,2.));
  ink=uDay>.5 ? mix(vec3(.09,.09,.1),vec3(.3,.19,.05),warm*.8) : (.42+.6*v)*mix(vec3(1.),vec3(1.,.83,.52),warm*.75);
  gl_Position=vec4(p.x/uSize.x*2.-1.,1.-p.y/uSize.y*2.,0.,1.); gl_PointSize=2.*radius+2.;
}`;
  const DOT = `#version 300 es
precision highp float; in float radius; in vec3 ink; in float shown; out vec4 color;
void main(){ float a=smoothstep(radius+.6,radius-.6,length(gl_PointCoord-.5)*(2.*radius+2.))*shown; color=vec4(min(ink,1.)*a,a); }`;
  const hand = async (host, section) => {
    const image = host.querySelector('.hand');
    await image.decode();
    const [w, h] = [image.naturalWidth, image.naturalHeight];
    const pen = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext(
      '2d',
    );
    pen.drawImage(image, 0, 0);
    const { data } = pen.getImageData(0, 0, w, h);
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: false });
    const program = gl && link(gl, HAND, DOT);
    if (!program) return;
    const at = places(gl, program, ['uSize', 'uTime', 'uStep', 'uPx', 'uDay']);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    const corner = gl.getAttribLocation(program, 'at');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 3, gl.FLOAT, false, 0, 0);
    let count = 0;
    let time = 0;
    host.append(canvas);
    // One grain per cell of a grid, every other row shifted, each a little out of place.
    const sow = () => {
      const [wide, high] = [canvas.clientWidth, canvas.clientHeight];
      const [left, top] = [-canvas.offsetLeft + host.clientWidth * 0.1163, -canvas.offsetTop];
      const [width, height] = [host.clientWidth * 0.8818, host.clientHeight];
      const step = width > 260 ? 2.6 : 2.2;
      const density = Math.min(devicePixelRatio || 1, 2);
      const grains = [];
      let seed = 7;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let y = step / 2, row = 0; y < height; y += step * 0.88, row += 1)
        for (let x = (step * (1 + (row % 2))) / 2; x < width; x += step) {
          const [gx, gy] = [x + (random() - 0.5) * step * 0.3, y + (random() - 0.5) * step * 0.3];
          const [px, py] = [Math.floor((gx / width) * w), Math.floor((gy / height) * h)];
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          const i = 4 * (py * w + px);
          if (data[i + 3] > 127) grains.push(left + gx, top + gy, data[i] / 255);
        }
      count = grains.length / 3;
      canvas.width = Math.round(wide * density);
      canvas.height = Math.round(high * density);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(grains), gl.STATIC_DRAW);
      gl.uniform2f(at.uSize, wide, high);
      gl.uniform1f(at.uStep, step);
      gl.uniform1f(at.uPx, density);
    };
    const draw = () => {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(at.uTime, time);
      gl.uniform1f(at.uDay, root.dataset.theme === 'light' ? 1 : 0);
      gl.drawArrays(gl.POINTS, 0, count);
    };
    const gather = () => {
      let from = 0;
      const rise = (now) => {
        from ||= now;
        time = (now - from) / 1000;
        draw();
        if (time < 2.1) requestAnimationFrame(rise);
      };
      requestAnimationFrame(rise);
    };
    sow();
    host.classList.add('grained');
    // site.js marks the section when it comes into view, only where motion is allowed.
    if (section.classList.contains('reveal') && !section.classList.contains('shown')) {
      const seen = new MutationObserver(() => {
        if (!section.classList.contains('shown')) return;
        seen.disconnect();
        gather();
      });
      seen.observe(section, { attributeFilter: ['class'] });
    } else time = 9;
    draw();
    new ResizeObserver(() => {
      sow();
      draw();
    }).observe(host);
    new MutationObserver(draw).observe(root, { attributeFilter: ['data-theme'] });
    canvas.addEventListener('webglcontextlost', () => {
      host.classList.remove('grained');
      canvas.remove();
    });
  };
  const keyart = document.querySelector('.keyart');
  if (keyart)
    new IntersectionObserver(
      (entries, watch) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        watch.disconnect();
        // Without its picture, there is nothing to draw it from.
        hand(keyart, keyart.closest('.card')).catch(() => {});
      },
      { rootMargin: '900px' },
    ).observe(keyart);
})();
