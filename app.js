// ZONZI Market — free-walk web walkthrough (three.js).
// Data produced by the export pipeline:
//   models/shop.glb        geometry + PBR materials (metres, Y up; plan x -> X, plan y -> -Z)
//   models/lightmaps.json  { "<mesh name>": "lm_0.jpg", ... }  baked lighting, second UV set (optional)
//   models/collision.json  { x0, y0, cell, w, h, rows:[ "0101…" ] } walkable grid in plan metres (optional)
//   models/places.json     [ {id, label, at:[x,y], look:[x,y]} ] jump points + zone names (optional)
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';
const ASSET_V = 'r63b';                       // bump when models/ is rebuilt, so browsers fetch the new files

const $ = s => document.querySelector(s);
const EYE = 1.6, RADIUS = 0.24, WALK = 1.5, RUN = 2.8;
// Touch device: any touch screen, including an iPad with a keyboard / trackpad attached (its main pointer is then 'fine').
const touch = matchMedia('(pointer:coarse)').matches || navigator.maxTouchPoints > 0;
const pause = () => new Promise(r => setTimeout(r, 30));   // let the page repaint (timers also run in a background tab)

// Phones and tablets run a light profile: no post passes, cheaper shading on matte surfaces, fewer pixels.
const query = new URLSearchParams(location.search);
const lite = query.has('lite') ? query.get('lite') !== '0' : touch;
const renderer = new THREE.WebGLRenderer({antialias: lite, powerPreference: 'high-performance'});
renderer.setPixelRatio(Math.min(devicePixelRatio, lite ? 1.3 : 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;
$('#viewport').append(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1b2536);   // dusk sky outside the shop
const camera = new THREE.PerspectiveCamera(touch ? 78 : 68, innerWidth / innerHeight, 0.05, 80);

// Plan coordinates (x, y) in metres <-> three.js world.
const toWorld = (x, y, h = EYE) => new THREE.Vector3(x, h, -y);
const state = {x: 2.7, y: 1.2, yaw: 0, pitch: -0.04, tx: 2.7, ty: 1.2, fly: null, started: false};
// yaw 0 looks toward +y in plan (into the shop).

let grid = null, places = [], ready = false;
const fetchJSON = (u, fallback) => fetch(u, {cache: 'no-cache'}).then(r => r.ok ? r.json() : fallback).catch(() => fallback);

function blocked(x, y) {
  if (!grid) return false;
  const i = Math.floor((x - grid.x0) / grid.cell), j = Math.floor((y - grid.y0) / grid.cell);
  if (i < 0 || j < 0 || i >= grid.w || j >= grid.h) return true;
  return grid.rows[j].charCodeAt(i) === 49;
}
function free(x, y) {
  for (let a = 0; a < 8; a++) {
    const t = a * Math.PI / 4;
    if (blocked(x + Math.cos(t) * RADIUS, y + Math.sin(t) * RADIUS)) return false;
  }
  return !blocked(x, y);
}
function move(dx, dy) {
  // Slide along obstacles: try full move, then each axis.
  if (free(state.x + dx, state.y + dy)) { state.x += dx; state.y += dy; }
  else if (free(state.x + dx, state.y)) state.x += dx;
  else if (free(state.x, state.y + dy)) state.y += dy;
}

// ---------- post: HDR target, bloom on the light sources, film tone curve, warm grade ----------
const post = (() => {
  if (lite) return null;
  if (!renderer.extensions.has('EXT_color_buffer_float') && !renderer.extensions.has('EXT_color_buffer_half_float')) return null;
  const target = (samples = 0) => new THREE.WebGLRenderTarget(2, 2, {type: THREE.HalfFloatType, samples, depthBuffer: samples > 0,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter});
  const main = target(touch ? 2 : 4), a1 = target(), b1 = target(), a2 = target(), b2 = target();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const vs = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }';
  const mat = (fs, uniforms) => new THREE.ShaderMaterial({vertexShader: vs, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, toneMapped: false});
  const bright = mat(`uniform sampler2D t; uniform vec2 px; uniform float exposure, threshold; varying vec2 vUv;
    void main() {
      vec3 c = ( texture2D( t, vUv + px * vec2( -1.0, -1.0 ) ).rgb + texture2D( t, vUv + px * vec2( 1.0, -1.0 ) ).rgb
               + texture2D( t, vUv + px * vec2( -1.0, 1.0 ) ).rgb + texture2D( t, vUv + px * vec2( 1.0, 1.0 ) ).rgb ) * 0.25 * exposure;
      float l = max( c.r, max( c.g, c.b ) );
      gl_FragColor = vec4( min( c * smoothstep( threshold, threshold * 2.0, l ), vec3( 6.0 ) ), 1.0 );
    }`, {t: {value: null}, px: {value: new THREE.Vector2()}, exposure: {value: 1}, threshold: {value: 1}});
  const blur = mat(`uniform sampler2D t; uniform vec2 dir; varying vec2 vUv;
    void main() {
      vec3 c = texture2D( t, vUv ).rgb * 0.227027;
      c += ( texture2D( t, vUv + dir * 1.384615 ).rgb + texture2D( t, vUv - dir * 1.384615 ).rgb ) * 0.316216;
      c += ( texture2D( t, vUv + dir * 3.230769 ).rgb + texture2D( t, vUv - dir * 3.230769 ).rgb ) * 0.070270;
      gl_FragColor = vec4( c, 1.0 );
    }`, {t: {value: null}, dir: {value: new THREE.Vector2()}});
  const final = mat(`#include <tonemapping_pars_fragment>
    uniform sampler2D tScene, tB1, tB2; uniform float bloom, vignette, contrast, saturation; uniform vec3 tint; varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tScene, vUv ).rgb;
      c += ( texture2D( tB1, vUv ).rgb * 0.55 + texture2D( tB2, vUv ).rgb * 0.45 ) * bloom / toneMappingExposure;
      c = ACESFilmicToneMapping( c * tint );
      c = mix( vec3( dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) ), c, saturation );
      c = mix( c, c * c * ( 3.0 - 2.0 * c ), contrast );
      vec2 q = vUv - 0.5; c *= 1.0 - vignette * dot( q, q ) * 2.0;
      gl_FragColor = sRGBTransferOETF( vec4( clamp( c, 0.0, 1.0 ), 1.0 ) );
      gl_FragColor.rgb += ( fract( sin( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) - 0.5 ) / 255.0;
    }`, {tScene: {value: main.texture}, tB1: {value: a1.texture}, tB2: {value: a2.texture}, toneMappingExposure: {value: 1},
    bloom: {value: 0.5}, vignette: {value: 0.2}, contrast: {value: 0.2}, saturation: {value: 1.06}, tint: {value: new THREE.Vector3(1.05, 1, 0.9)}});
  const size = new THREE.Vector2(); let W = 0, H = 0;
  const pass = (m, to) => { quad.material = m; renderer.setRenderTarget(to); renderer.render(quad, cam); };
  return {
    enabled: true,
    configure(c = {}) {
      const u = final.uniforms;
      for (const k of ['bloom', 'vignette', 'contrast', 'saturation']) if (c[k] !== undefined) u[k].value = c[k];
      if (c.tint) u.tint.value.fromArray(c.tint);
      if (c.threshold !== undefined) bright.uniforms.threshold.value = c.threshold;
    },
    render() {
      renderer.getDrawingBufferSize(size);
      if (size.x !== W || size.y !== H) {
        W = size.x; H = size.y; main.setSize(W, H);
        const w1 = Math.max(2, W >> 2), h1 = Math.max(2, H >> 2), w2 = Math.max(2, W >> 3), h2 = Math.max(2, H >> 3);
        a1.setSize(w1, h1); b1.setSize(w1, h1); a2.setSize(w2, h2); b2.setSize(w2, h2);
      }
      renderer.setRenderTarget(main); renderer.render(scene, camera);
      const e = renderer.toneMappingExposure;
      bright.uniforms.t.value = main.texture; bright.uniforms.px.value.set(1 / W, 1 / H); bright.uniforms.exposure.value = e; pass(bright, a1);
      blur.uniforms.t.value = a1.texture; blur.uniforms.dir.value.set(1 / a1.width, 0); pass(blur, b1);
      blur.uniforms.t.value = b1.texture; blur.uniforms.dir.value.set(0, 1 / a1.height); pass(blur, a1);
      blur.uniforms.t.value = a1.texture; blur.uniforms.dir.value.set(1 / a2.width, 0); pass(blur, b2);
      blur.uniforms.t.value = b2.texture; blur.uniforms.dir.value.set(0, 1 / a2.height); pass(blur, a2);
      final.uniforms.toneMappingExposure.value = e; pass(final, null);
    },
  };
})();

// ---------- loading ----------
const bar = $('#bar span'), note = $('#loading em');
async function load() {
  const [lm, col, pl] = await Promise.all([
    fetchJSON('models/lightmaps.json?v=' + ASSET_V, {}), fetchJSON('models/collision.json?v=' + ASSET_V, null), fetchJSON('models/places.json?v=' + ASSET_V, [])]);
  grid = col; places = pl;
  const texLoader = new THREE.TextureLoader(), maps = {};
  // Phones get half-size lightmaps to save memory.
  const lightmap = file => maps[file] ??= (() => {
    const t = texLoader.load((touch ? 'models/m/' : 'models/') + file + '?v=' + ASSET_V); t.flipY = false; t.channel = 1; t.colorSpace = THREE.SRGBColorSpace; return t; })();
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const cfg = await fetchJSON('models/view.json?v=' + ASSET_V, {});
  // The server may send the model compressed, so the reported total can be smaller than the real size.
  const gltf = await new Promise((ok, fail) => loader.load('models/shop.glb?v=' + ASSET_V, ok, e => {
    const total = Math.max(e.total || 0, cfg.glbBytes || 0, e.loaded), p = Math.min(1, e.loaded / total);
    bar.style.width = (90 * p).toFixed(0) + '%';
    note.textContent = p < 1 ? `تنزيل المحل… ${(e.loaded / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB` : 'تجهيز المحل…';
  }, fail));
  note.textContent = 'تجهيز الخامات والإضاءة…'; await pause();
  const K = (cfg.range ?? 4) * Math.PI;           // baked values are stored as lighting / range
  renderer.toneMappingExposure = cfg.exposure ?? 1; post?.configure(cfg.post);
  scene.environmentRotation.y = cfg.envYaw ?? Math.PI / 2;
  if (location.search.includes('debug')) window.__az = {renderer, scene, post, state, THREE};
  // Baked lighting only: the lightmap (uv1) is the irradiance; the environment map is kept for
  // reflections, its diffuse part is switched off so nothing is lit twice. Reflections are
  // box-projected onto the shop's walls so they stay anchored while walking, and are dimmed
  // where the baked lighting is dark.
  const box = cfg.box ?? {min: [0, 0, -9.9], max: [7.62, 3.3, 0], probe: [3.2, 1.6, -4.6]};
  const v3 = a => `vec3(${a.map(n => n.toFixed(3)).join(',')})`;
  const ENV_LINE = 'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );';
  const envChunk = THREE.ShaderChunk.envmap_physical_pars_fragment.replace(ENV_LINE, `${ENV_LINE}
			{
				vec3 azA = ( ${v3(box.max)} - vAzWorld ) / reflectVec, azB = ( ${v3(box.min)} - vAzWorld ) / reflectVec, azF = max( azA, azB );
				float azD = min( min( azF.x, azF.y ), azF.z );
				if ( azD > 0.0 && azD < 1000.0 ) reflectVec = normalize( vAzWorld + reflectVec * azD - ${v3(box.probe)} );
			}`);
  const spec = (cfg.specFromLight ?? 5).toFixed(3), g = cfg.post ?? {};
  const patched = new WeakSet();
  const patch = m => {
    if (patched.has(m)) return; patched.add(m);
    m.onBeforeCompile = sh => {
      sh.vertexShader = 'varying vec3 vAzWorld;\n' + sh.vertexShader.replace('#include <worldpos_vertex>',
        '#include <worldpos_vertex>\nvAzWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
      sh.fragmentShader = 'varying vec3 vAzWorld;\n' + sh.fragmentShader
        .replace('#include <envmap_physical_pars_fragment>', envChunk)
        .replace('#include <color_fragment>', m.userData.vlit ? '' : '#include <color_fragment>')
        .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
#if defined( RE_IndirectDiffuse )
iblIrradiance = vec3( 0.0 );
#endif
${m.userData.vlit ? `irradiance += vColor.rgb * vColor.rgb * ${K.toFixed(4)};
#if defined( RE_IndirectSpecular )
radiance *= clamp( dot( vColor.rgb * vColor.rgb, vec3( 0.3333 ) ) * ${spec}, 0.12, 2.2 );
#endif` : ''}
#if defined( USE_LIGHTMAP ) && defined( RE_IndirectDiffuse ) && defined( RE_IndirectSpecular )
radiance *= clamp( dot( lightMapTexel.rgb, vec3( 0.3333 ) ) * ${spec}, 0.12, 2.2 );
#endif`);
      if (lite) sh.fragmentShader = sh.fragmentShader.replace('#include <tonemapping_fragment>', `gl_FragColor.rgb *= ${v3(g.tint ?? [1, 1, 1])};
#include <tonemapping_fragment>
gl_FragColor.rgb = clamp( mix( vec3( dot( gl_FragColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) ), gl_FragColor.rgb, ${(g.saturation ?? 1).toFixed(3)} ), 0.0, 1.0 );
gl_FragColor.rgb = mix( gl_FragColor.rgb, gl_FragColor.rgb * gl_FragColor.rgb * ( 3.0 - 2.0 * gl_FragColor.rgb ), ${(g.contrast ?? 0).toFixed(3)} );`);
    };
    m.customProgramCacheKey = () => (lite ? 'az-lite' : 'az-lm3') + (m.userData.vlit ? '-vc' : '');
  };
  // Light profile: matte, non-metal surfaces do not need reflections, so they get the cheapest lit material.
  const matte = new Map();
  const simplify = m => {
    if (!lite || m.transparent || m.metalness > 0.5 || m.roughness < 0.4) return m;
    if (!matte.has(m)) matte.set(m, new THREE.MeshLambertMaterial({name: m.name, color: m.color, map: m.map, emissive: m.emissive,
      emissiveMap: m.emissiveMap, emissiveIntensity: m.emissiveIntensity, side: m.side, alphaTest: m.alphaTest}));
    return matte.get(m);
  };
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  let tris = 0;
  gltf.scene.traverse(o => {
    if (!o.isMesh) return;
    const g = o.geometry; let m = o.material = simplify(o.material); tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    const file = lm[o.name] || lm[o.parent?.name];
    // glTF materials are shared between meshes, but each lightmapped mesh has its own atlas.
    if (file && g.attributes.uv1) { m = o.material = m.clone(); m.lightMap = lightmap(file); m.lightMapIntensity = K; }
    // Products: baked light per vertex (COLOR_0 = sqrt(light / range)) is their diffuse light, not a tint.
    else if (g.attributes.color) { m = o.material = m.clone(); m.userData.vlit = true; m.vertexColors = true; m.roughness = Math.max(0.45, m.roughness ?? 1); }
    patch(m);
    const metal = m.metalness > 0.5; if (metal) { m.metalness = 1; m.roughness = /mirror/i.test(m.name) ? 0.02 : Math.max(0.22, m.roughness); }
    m.envMapIntensity = metal ? (cfg.envMetal ?? 1.6) : (cfg.envDielectric ?? 0.8);
    if (m.map) m.map.anisotropy = maxAniso;
    if (m.transparent) { m.depthWrite = false; m.envMapIntensity = 2.5; m.side = THREE.DoubleSide; o.renderOrder = 2; }
  });
  console.info('triangles', Math.round(tris));
  scene.add(gltf.scene);
  gltf.scene.updateMatrixWorld(true); gltf.scene.traverse(o => { o.matrixAutoUpdate = false; o.matrixWorldAutoUpdate = false; });
  const pm = new THREE.PMREMGenerator(renderer);
  const envTex = await new Promise(ok => texLoader.load('models/env.jpg?v=' + ASSET_V, ok, undefined, () => ok(null)));
  if (envTex) { envTex.mapping = THREE.EquirectangularReflectionMapping; envTex.colorSpace = THREE.SRGBColorSpace; scene.environment = pm.fromEquirectangular(envTex).texture; scene.environmentIntensity = cfg.env ?? 2; }
  else { const env = new THREE.Scene(); env.add(new THREE.HemisphereLight(0xfff1dc, 0x3a2f26, 2.2)); env.background = new THREE.Color(0x8a7f72); scene.environment = pm.fromScene(env, 0.04).texture; }
  buildPlaces(); initNav();
  const first = places[0];
  if (first) { state.x = state.tx = first.at[0]; state.y = state.ty = first.at[1]; state.yaw = yawTo(first.at, first.look); }
  bar.style.width = '95%'; note.textContent = 'تجهيز العرض…'; await pause();
  camera.position.copy(toWorld(state.x, state.y)); camera.updateMatrixWorld();
  try { await renderer.compileAsync(scene, camera); } catch (e) { console.warn(e); }
  ready = true; bar.style.width = '100%'; note.textContent = 'جاهز'; $('#start').disabled = false;
}
const yawTo = (a, b) => Math.atan2(b[0] - a[0], b[1] - a[1]);

function buildPlaces() {
  const nav = $('#places');
  for (const p of places) {
    if (p.jump === false) continue;
    const b = document.createElement('button'); b.textContent = p.label; b.dataset.id = p.id;
    b.onclick = () => goPlace(p);
    nav.append(b);
  }
}

// ---------- navigation grid: tap-to-walk and guided routes ----------
let walk = null;                       // Uint8Array, 1 where the visitor's body fits
let nav = null;                        // {pts, k, v, vmax, endYaw, steer}
function initNav() {
  if (!grid) return;
  const {w, h, cell, x0, y0} = grid; walk = new Uint8Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) walk[j * w + i] = free(x0 + (i + .5) * cell, y0 + (j + .5) * cell) ? 1 : 0;
  buildMap();
}
const cellOf = (x, y) => [Math.floor((x - grid.x0) / grid.cell), Math.floor((y - grid.y0) / grid.cell)];
const centre = (i, j) => [grid.x0 + (i + .5) * grid.cell, grid.y0 + (j + .5) * grid.cell];
const ok = (i, j) => i >= 0 && j >= 0 && i < grid.w && j < grid.h && walk[j * grid.w + i] === 1;
function nearestWalk(x, y, maxR = 30) {
  const [ci, cj] = cellOf(x, y); if (ok(ci, cj)) return [ci, cj];
  for (let r = 1; r <= maxR; r++) {
    let best = null, bd = 1e9;
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r || !ok(ci + di, cj + dj)) continue;
      const d = di * di + dj * dj; if (d < bd) { bd = d; best = [ci + di, cj + dj]; }
    }
    if (best) return best;
  }
  return null;
}
function clearLine(a, b) {
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.ceil(d / (grid.cell * .5));
  for (let k = 0; k <= n; k++) {
    const t = n ? k / n : 0, [i, j] = cellOf(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (!ok(i, j)) return false;
  }
  return true;
}
function findPath(sx, sy, tx, ty) {
  const s = nearestWalk(sx, sy), t = nearestWalk(tx, ty); if (!s || !t) return null;
  const {w, h} = grid, N = w * h, g = new Float32Array(N).fill(Infinity), from = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
  const si = s[1] * w + s[0], ti = t[1] * w + t[0], heap = [];
  const push = (f, i) => {
    heap.push([f, i]); let c = heap.length - 1;
    while (c > 0) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last; let p = 0;
      for (;;) {
        const l = 2 * p + 1, r = l + 1; let m = p;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === p) break; [heap[p], heap[m]] = [heap[m], heap[p]]; p = m;
      }
    }
    return top;
  };
  const est = i => { const dx = Math.abs(i % w - t[0]), dy = Math.abs((i / w | 0) - t[1]); return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy); };
  g[si] = 0; push(est(si), si);
  while (heap.length) {
    const c = pop()[1]; if (closed[c]) continue; closed[c] = 1; if (c === ti) break;
    const ci = c % w, cj = c / w | 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      if (!di && !dj) continue;
      const ni = ci + di, nj = cj + dj;
      if (!ok(ni, nj) || (di && dj && !(ok(ci + di, cj) && ok(ci, cj + dj)))) continue;
      const n = nj * w + ni, ng = g[c] + (di && dj ? 1.4142 : 1);
      if (ng < g[n]) { g[n] = ng; from[n] = c; push(ng + est(n), n); }
    }
  }
  if (!closed[ti]) return null;
  const pts = []; for (let c = ti; c !== -1; c = from[c]) pts.push(centre(c % w, c / w | 0));
  pts.reverse();
  // Straighten: keep only the corners that are really needed.
  const out = [pts[0]]; let a = 0;
  while (a < pts.length - 1) {
    let b = a + 1; while (b + 1 < pts.length && clearLine(pts[a], pts[b + 1])) b++;
    out.push(pts[b]); a = b;
  }
  return out;
}
const pathLength = p => p.reduce((s, q, i) => i ? s + Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1]) : 0, 0);

// Destination marker on the floor.
const marker = new THREE.Mesh(new THREE.RingGeometry(0.15, 0.21, 48),
  new THREE.MeshBasicMaterial({color: 0xe8792f, transparent: true, opacity: 0, depthWrite: false, toneMapped: false, side: THREE.DoubleSide}));
marker.rotation.x = -Math.PI / 2; marker.visible = false; marker.renderOrder = 3; scene.add(marker);
let markerT = 0;

function goTo(x, y, endYaw = null, vmax = 2.1) {
  if (!walk) return false;
  const pts = findPath(state.x, state.y, x, y);
  if (!pts || pathLength(pts) < 0.2) return false;
  pts[0] = [state.x, state.y];
  nav = {pts, k: 1, v: Math.hypot(vel.x, vel.y), vmax, endYaw, steer: true};
  state.fly = null;
  const end = pts[pts.length - 1]; marker.position.set(end[0], 0.03, -end[1]); marker.visible = true; markerT = 0;
  return true;
}
function goPlace(p) {
  const yaw = yawTo(p.at, p.look);
  if (walk) {
    const pts = findPath(state.x, state.y, p.at[0], p.at[1]);
    if (pts && goTo(p.at[0], p.at[1], yaw, Math.max(2.6, Math.min(6, pathLength(pts) / 2.4)))) return;
    if (Math.hypot(p.at[0] - state.x, p.at[1] - state.y) < 0.25) { nav = null; turn = {yaw}; return; }
  }
  nav = null; state.fly = {t: 0, x0: state.x, y0: state.y, yaw0: state.yaw, x1: p.at[0], y1: p.at[1], yaw1: yaw};
}
let turn = null;                       // {yaw}: finish by turning toward a view

// Tap / click: walk to that spot on the floor (or up to whatever was tapped).
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
function tapAt(cx, cy) {
  if (!walk) return;
  ndc.set(cx / innerWidth * 2 - 1, -(cy / innerHeight) * 2 + 1); ray.setFromCamera(ndc, camera);
  const o = ray.ray.origin, d = ray.ray.direction, hl = Math.hypot(d.x, d.z); if (hl < 1e-4) return;
  const reach = d.y < -0.02 ? Math.min(14, -o.y / d.y * hl) : 7;      // plan distance to the floor hit
  const ux = d.x / hl, uy = -d.z / hl; let last = null;
  for (let s = 0; s <= reach; s += grid.cell * .5) {
    const x = state.x + ux * s, y = state.y + uy * s;
    if (blocked(x, y)) break;
    const [i, j] = cellOf(x, y); if (ok(i, j)) last = [x, y];
  }
  if (last) goTo(last[0], last[1]);
}

// ---------- input ----------
const keys = new Set();
addEventListener('keydown', e => { keys.add(e.code); if (e.code.startsWith('Arrow')) e.preventDefault(); });
addEventListener('keyup', e => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

let look = null;
const el = renderer.domElement;
el.addEventListener('pointerdown', e => {
  if (!state.started || look || (e.pointerType === 'mouse' && e.button !== 0)) return;
  look = {id: e.pointerId, x: e.clientX, y: e.clientY, travel: 0, t: performance.now()};
  el.setPointerCapture(e.pointerId);
});
el.addEventListener('pointermove', e => {
  if (!look || e.pointerId !== look.id) return;
  const dx = e.clientX - look.x, dy = e.clientY - look.y;
  look.travel += Math.abs(dx) + Math.abs(dy); look.x = e.clientX; look.y = e.clientY;
  if (look.travel < 6) return;                     // still a tap
  const k = (touch ? 0.0046 : 0.0028) * (camera.fov / 70);
  // Drag the view, like a street-view panorama: drag right turns left, drag down looks up.
  state.yaw -= dx * k;
  state.pitch = Math.max(-0.9, Math.min(0.7, state.pitch + dy * k));
  if (nav) nav.steer = false; turn = null; hideHint();
});
const endLook = e => {
  if (!look || e.pointerId !== look.id) return;
  const tap = e.type === 'pointerup' && look.travel < 8 && performance.now() - look.t < 450;
  look = null; if (tap) { tapAt(e.clientX, e.clientY); hideHint(); }
};
el.addEventListener('pointerup', endLook); el.addEventListener('pointercancel', endLook);
el.addEventListener('contextmenu', e => e.preventDefault());

// Touch joystick
const stick = $('#stick'), knob = $('#knob'), joy = {x: 0, y: 0, id: null};
stick.addEventListener('pointerdown', e => { joy.id = e.pointerId; stick.setPointerCapture(e.pointerId); joyMove(e); });
stick.addEventListener('pointermove', e => { if (e.pointerId === joy.id) joyMove(e); });
const joyEnd = e => { if (e.pointerId === joy.id) { joy.id = null; joy.x = joy.y = 0; knob.style.transform = ''; } };
stick.addEventListener('pointerup', joyEnd); stick.addEventListener('pointercancel', joyEnd);
function joyMove(e) {
  const r = stick.getBoundingClientRect(), R = r.width / 2;
  let dx = (e.clientX - r.left - R) / R, dy = (e.clientY - r.top - R) / R;
  const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; }
  const dead = 0.12, m = Math.hypot(dx, dy), g = m > dead ? (m - dead) / (1 - dead) / m : 0;   // dead zone, then smooth ramp
  joy.x = dx * g; joy.y = -dy * g; knob.style.transform = `translate(${dx * R * 0.6}px,${dy * R * 0.6}px)`; hideHint();
}

// ---------- shop map: rendered top view, tap to enlarge, tap a spot to walk there ----------
const mapWrap = $('#mapwrap'), mapEl = $('#map');
let mapBase = null, mapExt = null, mapBig = false, mapKey = '';
async function buildMap() {
  // Preferred: the rendered top view. Fallback: a plain plan drawn from the walkable grid.
  const ext = await fetchJSON('models/top.json?v=' + ASSET_V, null);
  const img = ext && await new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = 'models/top.jpg?v=' + ASSET_V; });
  if (img) { mapBase = img; mapExt = ext; }
  else {
    const {w, h, cell, x0, y0} = grid; let i0 = w, i1 = 0, j0 = h, j1 = 0;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (walk[j * w + i]) { i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j); }
    if (i1 < i0) return;
    i0 = Math.max(0, i0 - 5); j0 = Math.max(0, j0 - 5); i1 = Math.min(w - 1, i1 + 5); j1 = Math.min(h - 1, j1 + 5);
    const bw = i1 - i0 + 1, bh = j1 - j0 + 1;
    mapBase = document.createElement('canvas'); mapBase.width = bw; mapBase.height = bh;
    const c = mapBase.getContext('2d'), d = c.createImageData(bw, bh);
    for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) {
      const on = walk[(j1 - j) * w + i0 + i], o = (j * bw + i) * 4;
      d.data[o] = 244; d.data[o + 1] = 234; d.data[o + 2] = 216; d.data[o + 3] = on ? 215 : 28;
    }
    c.putImageData(d, 0, 0);
    mapExt = {x0: x0 + i0 * cell, x1: x0 + (i1 + 1) * cell, y0: y0 + j0 * cell, y1: y0 + (j1 + 1) * cell};
  }
  sizeMap();
  if (state.started) mapWrap.hidden = false;
}
function sizeMap() {
  if (!mapBase) return;
  const ratio = (mapExt.y1 - mapExt.y0) / (mapExt.x1 - mapExt.x0);
  const cssW = mapBig ? Math.min(innerWidth * 0.86, (innerHeight * 0.72) / ratio, 560) : (touch ? 104 : 168);
  const cssH = cssW * ratio, pr = Math.min(devicePixelRatio, 2);
  mapEl.style.width = cssW + 'px'; mapEl.style.height = cssH + 'px';
  mapEl.width = Math.round(cssW * pr); mapEl.height = Math.round(cssH * pr); mapKey = '';
}
const mapXY = (x, y) => [(x - mapExt.x0) / (mapExt.x1 - mapExt.x0) * mapEl.width, (1 - (y - mapExt.y0) / (mapExt.y1 - mapExt.y0)) * mapEl.height];
function drawMapFrame() {
  if (!mapBase || mapWrap.hidden) return;
  const key = `${state.x.toFixed(2)},${state.y.toFixed(2)},${camYaw.toFixed(2)},${nav ? nav.k : -1},${zoneId}`;
  if (key === mapKey) return; mapKey = key;
  const c = mapEl.getContext('2d'), W = mapEl.width, H = mapEl.height, u = W / (mapBig ? 420 : 110);
  c.clearRect(0, 0, W, H); c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high'; c.drawImage(mapBase, 0, 0, W, H);
  if (mapBig && mapExt.labels) {
    // Section names on the enlarged map (the CAD plan carries its own labels).
    c.font = `600 ${13 * u}px "Segoe UI",Tahoma,sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
    for (const p of places) {
      if (p.jump === false) continue;
      const lx = p.look[0] - p.at[0], ly = p.look[1] - p.at[1], ld = Math.hypot(lx, ly) || 1, lk = Math.min(1.1, ld * 0.5) / ld;
      const [x, y] = mapXY(p.at[0] + lx * lk, p.at[1] + ly * lk), tw = c.measureText(p.label).width + 14 * u, th = 22 * u, on = p.id === zoneId;
      c.fillStyle = on ? '#e8792f' : 'rgba(22,20,18,.78)'; c.beginPath(); c.roundRect(x - tw / 2, y - th / 2, tw, th, th / 2); c.fill();
      c.fillStyle = on ? '#1a120b' : '#f4ead8'; c.fillText(p.label, x, y + u);
    }
  }
  if (nav) {
    c.strokeStyle = '#e8792f'; c.lineWidth = 2.2 * u; c.lineCap = 'round'; c.setLineDash([4 * u, 5 * u]); c.beginPath();
    c.moveTo(...mapXY(state.x, state.y)); for (let k = nav.k; k < nav.pts.length; k++) c.lineTo(...mapXY(...nav.pts[k]));
    c.stroke(); c.setLineDash([]);
  }
  const [px, py] = mapXY(state.x, state.y), r = (mapBig ? 7 : 5) * u;
  c.save(); c.translate(px, py); c.rotate(camYaw);
  const cone = c.createRadialGradient(0, 0, 0, 0, 0, r * 6); cone.addColorStop(0, 'rgba(232,121,47,.75)'); cone.addColorStop(1, 'rgba(232,121,47,0)');
  c.fillStyle = cone; c.beginPath(); c.moveTo(0, 0); c.arc(0, 0, r * 6, -Math.PI / 2 - 0.62, -Math.PI / 2 + 0.62); c.closePath(); c.fill();
  c.restore();
  c.fillStyle = '#e8792f'; c.strokeStyle = '#fff'; c.lineWidth = 1.6 * u; c.beginPath(); c.arc(px, py, r, 0, 7); c.fill(); c.stroke();
}
function setMapBig(on) { mapBig = on; mapWrap.classList.toggle('big', on); sizeMap(); }
mapEl.addEventListener('click', e => {
  if (!mapBase || !state.started) return;
  if (!mapBig) { setMapBig(true); return; }
  const r = mapEl.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
  goTo(mapExt.x0 + fx * (mapExt.x1 - mapExt.x0), mapExt.y0 + (1 - fy) * (mapExt.y1 - mapExt.y0), null, 3.2);
  setMapBig(false);
});
mapWrap.addEventListener('click', e => { if (mapBig && e.target !== mapEl) setMapBig(false); });

// ---------- UI ----------
const hint = $('#hint');
let hintGone = false;
function hideHint() { if (!hintGone && state.started) { hintGone = true; setTimeout(() => hint.hidden = true, 1600); } }
$('#start').onclick = () => {
  state.started = true; $('#intro').classList.add('gone'); $('#places').hidden = false;
  if (places[0]) turn = {yaw: yawTo(places[0].at, places[0].look)};   // undo the idle turn behind the intro
  hint.textContent = touch ? 'اضغط على الأرض لتمشي لها · اسحب للنظر · أو استعمل الدائرة' : 'اضغط على الأرض لتمشي لها · اسحب للنظر · أو W A S D';
  hint.hidden = false; if (touch) stick.hidden = false; if (mapBase) mapWrap.hidden = false;
};
$('#help').onclick = () => $('#guide').showModal();
$('#closeGuide').onclick = () => $('#guide').close();
$('#fullscreen').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.();
function resize() { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); sizeMap(); }
addEventListener('resize', resize); addEventListener('orientationchange', () => setTimeout(resize, 250));

const zone = $('#zone'); let zoneId = null;
function updateZone() {
  let best = null, bd = 1e9;
  for (const p of places) { const d = Math.hypot(p.at[0] - state.x, p.at[1] - state.y); if (d < (p.radius ?? 1.6) && d < bd) { bd = d; best = p; } }
  const id = best?.id ?? null;
  if (id !== zoneId) {
    zoneId = id; zone.textContent = best?.label ?? ''; zone.classList.toggle('on', !!best);
    document.querySelectorAll('#places button').forEach(b => b.classList.toggle('active', b.dataset.id === id));
  }
}

// ---------- loop ----------
const clock = new THREE.Clock();
const ease = t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
const vel = {x: 0, y: 0};
let camYaw = state.yaw, camPitch = state.pitch, camSynced = false;
// Resolution steps down on devices that cannot hold a smooth frame rate.
let dpr = renderer.getPixelRatio(), slowT = 0, slowN = 0;
function watchFrameRate(raw) {
  if (raw > 0.25) return;
  slowT += raw; slowN++;
  if (slowT < 1.5) return;
  const ms = slowT / slowN * 1000; slowT = slowN = 0;
  if (query.has('fps')) { hint.textContent = `${Math.round(1000 / ms)} fps · ${dpr.toFixed(2)}x · ${lite ? 'lite' : 'full'}`; hint.hidden = false; hintGone = true; }
  if (ms > 27 && dpr > 0.75) { dpr = Math.max(0.75, dpr * 0.82); renderer.setPixelRatio(dpr); renderer.setSize(innerWidth, innerHeight); }
}

function followPath(dt) {
  const n = nav, end = n.pts[n.pts.length - 1];
  let remaining = Math.hypot(n.pts[n.k][0] - state.x, n.pts[n.k][1] - state.y);
  for (let k = n.k + 1; k < n.pts.length; k++) remaining += Math.hypot(n.pts[k][0] - n.pts[k - 1][0], n.pts[k][1] - n.pts[k - 1][1]);
  const want = Math.min(n.vmax, 0.5 + remaining * 2.4);            // ease out near the end
  n.v += (want - n.v) * damp(want > n.v ? 4 : 9, dt);
  let step = n.v * dt, dirX = 0, dirY = 0;
  while (step > 0 && n.k < n.pts.length) {
    const tx = n.pts[n.k][0] - state.x, ty = n.pts[n.k][1] - state.y, d = Math.hypot(tx, ty);
    if (d <= step) { state.x = n.pts[n.k][0]; state.y = n.pts[n.k][1]; step -= d; n.k++; }
    else { dirX = tx / d; dirY = ty / d; state.x += dirX * step; state.y += dirY * step; step = 0; }
  }
  vel.x = dirX * n.v; vel.y = dirY * n.v;
  if (n.steer && !look) {
    // Face the way we are going; near the end swing to the requested view.
    let target = null;
    if (n.endYaw !== null && remaining < 1.2) target = n.endYaw;
    else if (dirX || dirY) target = Math.atan2(dirX, dirY);
    if (target !== null) state.yaw += wrap(target - state.yaw) * damp(3.2, dt);
    state.pitch += (-0.04 - state.pitch) * damp(2, dt);
  }
  if (n.k >= n.pts.length) {
    if (n.endYaw !== null && n.steer) turn = {yaw: n.endYaw};
    nav = null; vel.x = vel.y = 0; state.x = end[0]; state.y = end[1];
  }
}

function tick() {
  const raw = clock.getDelta(), dt = Math.min(raw, 0.05);
  if (state.started) {
    watchFrameRate(raw);
    let fwd = joy.y, side = joy.x;
    if (keys.has('KeyW') || keys.has('ArrowUp')) fwd += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) fwd -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) side += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) side -= 1;
    const l = Math.hypot(fwd, side), manual = l > 0.01;
    if (manual) { nav = null; state.fly = null; turn = null; hideHint(); }
    if (state.fly) {
      const f = state.fly; f.t = Math.min(1, f.t + dt / 1.1); const k = ease(f.t);
      state.x = f.x0 + (f.x1 - f.x0) * k; state.y = f.y0 + (f.y1 - f.y0) * k;
      state.yaw = f.yaw0 + wrap(f.yaw1 - f.yaw0) * k;
      state.pitch += (-0.04 - state.pitch) * Math.min(1, dt * 4);
      if (f.t >= 1) state.fly = null;
    } else if (nav) followPath(dt);
    else {
      let wx = 0, wy = 0;
      if (manual) {
        const sp = (keys.has('ShiftLeft') || keys.has('ShiftRight') ? RUN : WALK) * Math.min(1, l) / l;
        const s = Math.sin(state.yaw), c = Math.cos(state.yaw);
        wx = (s * fwd + c * side) * sp; wy = (c * fwd - s * side) * sp;
      }
      // Ease in and out instead of starting and stopping dead.
      const k = damp(manual ? 9 : 12, dt);
      vel.x += (wx - vel.x) * k; vel.y += (wy - vel.y) * k;
      if (Math.abs(vel.x) + Math.abs(vel.y) > 0.002) {
        const bx = state.x, by = state.y; move(vel.x * dt, vel.y * dt);
        if (state.x === bx) vel.x = 0; if (state.y === by) vel.y = 0;
      }
      if (turn) {
        const d = wrap(turn.yaw - state.yaw); state.yaw += d * damp(4, dt);
        if (Math.abs(d) < 0.01) turn = null;
      }
    }
    if (marker.visible) {
      markerT += dt; const live = !!nav;
      marker.material.opacity += ((live ? 0.9 : 0) - marker.material.opacity) * damp(live ? 10 : 6, dt);
      marker.scale.setScalar(1 + 0.12 * Math.sin(markerT * 5));
      if (!live && marker.material.opacity < 0.02) marker.visible = false;
    }
    updateZone();
  } else if (places.length) {
    state.yaw += dt * 0.05; // slow idle turn behind the intro
  }
  // The camera follows the view direction with a little smoothing.
  if (!camSynced || !state.started) { camYaw = state.yaw; camPitch = state.pitch; camSynced = state.started; }
  else { const k = damp(look ? 28 : 16, dt); camYaw += wrap(state.yaw - camYaw) * k; camPitch += (state.pitch - camPitch) * k; }
  camera.position.copy(toWorld(state.x, state.y));
  const cp = Math.cos(camPitch);
  camera.lookAt(state.x + Math.sin(camYaw) * cp, EYE + Math.sin(camPitch), -(state.y + Math.cos(camYaw) * cp));
  if (!ready) { requestAnimationFrame(tick); return; }
  if (post?.enabled) post.render(); else { renderer.setRenderTarget(null); renderer.render(scene, camera); }
  drawMapFrame();
  requestAnimationFrame(tick);
}

// Anything that goes wrong is written on screen, so a visitor can report it from a phone.
const report = msg => { const t = 'تعذّر العرض: ' + msg; if (state.started) { hint.textContent = t; hint.hidden = false; } else note.textContent = t; };
addEventListener('error', e => report(e.message || 'خطأ غير معروف'));
addEventListener('unhandledrejection', e => report(e.reason?.message || String(e.reason)));
renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); report('ذاكرة الجهاز ما كفّت. سكّر باقي التبويبات وجرّب مرة تانية.'); });
load().catch(e => { report(e?.message || String(e)); console.error(e); });
tick();
