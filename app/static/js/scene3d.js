// 3D 관제 뷰 (three.js, 로컬 vendor). 3D 탭을 처음 열 때만 불러온다.
// 방 · 기기는 store 에 있는 것만으로 자동 배치한다 (방 이름 · 개수 · 기기 구성을 적어 두지 않음).
// 실제 데이터: 온도 → 바닥색, CO2 → 안개, 재실 인원 → 사람 수, 문 열림, 환기 ON(팬 · 공기 흐름), 전력 → 화면 밝기,
//             imu 낙상 경보 → 착용자가 쓰러짐, 기기 상태 → LED 색.
// 연출(데이터 아님): 사람이 걷는 위치 · 경로. 방 모양 · 기기 위치는 종류별로 정한 자리.
import * as THREE from "three";
import { OrbitControls } from "/vendor/three/OrbitControls.js";
import { store, serverNow, levelOf } from "./store.js";

const ROOM_W = 12, ROOM_D = 9, WALL_H = 2.6, GAP = 3.5;
const MAX_PEOPLE = 40;                 // 방 하나에 그릴 최대 인원 (넘으면 라벨에만 실제 수)
const FALL_HOT_MS = 2 * 60 * 1000;     // 낙상 경보 뒤 2분 동안 쓰러진 모습
const SYNC_MS = 250;                   // store → 장면 반영 주기
const HEAT_R = 3.9;                    // 온도 원 최대 반지름 (방 크기 12×9 기준)
const CO2_PARTICLES = 420;             // 방마다 CO2 입자 최대 수 (임계 농도일 때 전부)
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sortDevices = (a, b) => a.room.localeCompare(b.room) || a.device_id.localeCompare(b.device_id);

/**
 * opts: describe(id) → 툴팁 문자열 · onVentClick(id) · canControl() · ventPending(id) · tipEl(툴팁 요소)
 */
export function createScene3D(container, opts) {
  const probe = document.createElement("canvas");
  if (!(probe.getContext("webgl2") || probe.getContext("webgl"))) throw new Error("이 브라우저에서 WebGL 을 사용할 수 없습니다");
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 600);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.46;     // 바닥 아래로 못 내려가게
  controls.minDistance = 5;
  controls.maxDistance = 160;

  const hemi = new THREE.HemisphereLight(0xffffff, 0x334455, 1.6);
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  scene.add(hemi, sun, sun.target);

  // 공유 지오메트리
  const G = {
    box: new THREE.BoxGeometry(1, 1, 1),
    body: new THREE.CapsuleGeometry(0.22, 0.72, 4, 10),
    head: new THREE.SphereGeometry(0.17, 16, 12),
    led: new THREE.SphereGeometry(0.07, 12, 8),
    ring: new THREE.RingGeometry(0.55, 0.8, 40),
    blade: new THREE.BoxGeometry(0.14, 0.62, 0.03),
  };
  const shared = {
    skin: new THREE.MeshStandardMaterial({ color: 0xe0c3a8, roughness: 0.8 }),
    wearer: new THREE.MeshStandardMaterial({ color: 0xf08a24, roughness: 0.6 }),
  };

  let theme = {};
  let world = new THREE.Group();
  scene.add(world);
  let rooms = new Map();        // room → R
  let views = new Map();        // device_id → V
  let pickables = [];
  let sig = "";

  // ───────── 테마 ─────────
  function readTheme() {
    const dark = document.documentElement.dataset.theme !== "light";
    const c = (n) => new THREE.Color(cssVar(n) || "#888");
    theme = {
      dark, bg: c("--bg"), ok: c("--ok"), warn: c("--warn"), bad: c("--bad"), idle: c("--idle"), accent: c("--accent"),
      ink: cssVar("--ink"), panel: cssVar("--panel"), line: cssVar("--line"),
      floor: new THREE.Color(dark ? 0x3b4552 : 0xd5dbe2),
      wall: new THREE.Color(dark ? 0x4a5668 : 0xc5ced8),
      device: new THREE.Color(dark ? 0x9aa7b6 : 0x7d8a99),
      person: new THREE.Color(dark ? 0x8fa3bd : 0x5d7391),
    };
    scene.background = theme.bg;
    scene.fog = new THREE.Fog(theme.bg, 60, 220);
    hemi.groundColor.set(dark ? 0x223040 : 0x9aa6b4);
  }

  // ───────── 온도 원 텍스처 (흰색 방사형 그라데이션 → 재질 색을 곱해 온도 색으로) ─────────
  let heatTex = null;
  function heatTexture() {
    if (heatTex) return heatTex;
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const ctx = c.getContext("2d");
    const gr = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
    gr.addColorStop(0, "rgba(255,255,255,1)");
    gr.addColorStop(0.45, "rgba(255,255,255,0.78)");
    gr.addColorStop(0.8, "rgba(255,255,255,0.32)");
    gr.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gr;
    ctx.fillRect(0, 0, 256, 256);
    heatTex = new THREE.CanvasTexture(c);
    heatTex.colorSpace = THREE.SRGBColorSpace;
    return heatTex;
  }

  // ───────── 라벨 (캔버스 텍스처 스프라이트) ─────────
  function makeLabel() {
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 150;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
    sprite.scale.set(8.6, 2.02, 1);
    sprite.userData = { canvas, tex, text: "" };
    return sprite;
  }
  function drawLabel(sprite, title, line, level) {
    const key = `${title}|${line}|${level}|${theme.dark}`;
    if (sprite.userData.text === key) return;
    sprite.userData.text = key;
    const { canvas, tex } = sprite.userData;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = theme.panel; ctx.globalAlpha = 0.88;
    roundRect(ctx, 4, 4, canvas.width - 8, canvas.height - 8, 22); ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = level === "bad" ? `#${theme.bad.getHexString()}` : level === "warn" ? `#${theme.warn.getHexString()}` : theme.line;
    ctx.lineWidth = level ? 6 : 3; roundRect(ctx, 4, 4, canvas.width - 8, canvas.height - 8, 22); ctx.stroke();
    ctx.fillStyle = theme.ink; ctx.textBaseline = "middle"; ctx.textAlign = "center";
    ctx.font = '700 46px ui-monospace, "Cascadia Mono", Consolas, monospace';
    ctx.fillText(title, canvas.width / 2, 48);
    ctx.font = '500 34px system-ui, "Malgun Gothic", sans-serif';
    ctx.fillText(line, canvas.width / 2, 106);
    tex.needsUpdate = true;
  }
  // 원 가운데에 띄우는 온도 숫자
  function makeValueSprite() {
    const canvas = document.createElement("canvas");
    canvas.width = 256; canvas.height = 96;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
    sprite.scale.set(2.4, 0.9, 1);
    sprite.renderOrder = 4;
    sprite.userData = { canvas, tex, text: "" };
    return sprite;
  }
  function drawValue(sprite, text, color) {
    const key = `${text}|${color}|${theme.dark}`;
    if (sprite.userData.text === key) return;
    sprite.userData.text = key;
    const { canvas, tex } = sprite.userData;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = theme.panel; ctx.globalAlpha = 0.85;
    roundRect(ctx, 8, 8, canvas.width - 16, canvas.height - 16, 30); ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 6; ctx.strokeStyle = color || theme.line;
    roundRect(ctx, 8, 8, canvas.width - 16, canvas.height - 16, 30); ctx.stroke();
    ctx.fillStyle = theme.ink; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = '700 50px ui-monospace, "Cascadia Mono", Consolas, monospace';
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 2);
    tex.needsUpdate = true;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  // ───────── 만들기 ─────────
  function boxMesh(mat, sx, sy, sz, x, y, z) {
    const m = new THREE.Mesh(G.box, mat);
    m.scale.set(sx, sy, sz); m.position.set(x, y, z);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  const deviceMat = () => new THREE.MeshStandardMaterial({ color: theme.device.clone(), roughness: 0.55, metalness: 0.1 });
  const randPoint = () => new THREE.Vector3((Math.random() - 0.5) * (ROOM_W - 1.8), 0, -ROOM_D / 2 + 1.4 + Math.random() * (ROOM_D - 2.4));

  function makePerson(R, wearer = false) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(G.body, wearer ? shared.wearer : R.personMat);
    body.position.y = 0.6; body.castShadow = true;
    const head = new THREE.Mesh(G.head, shared.skin);
    head.position.y = 1.18; head.castShadow = true;
    g.add(body, head);
    const start = R.doorPos && !wearer ? R.doorPos.clone().add(new THREE.Vector3(0, 0, -0.8)) : randPoint();
    g.position.copy(start);
    g.userData = { target: randPoint(), speed: 0.45 + Math.random() * 0.5, wait: Math.random() * 2 };
    R.group.add(g);
    return g;
  }

  function makeRoom(name, list) {
    const g = new THREE.Group();
    const floorMat = new THREE.MeshStandardMaterial({ color: theme.floor.clone(), roughness: 0.9 });
    const floor = boxMesh(floorMat, ROOM_W, 0.2, ROOM_D, 0, -0.1, 0);
    floor.castShadow = false;
    const grid = new THREE.GridHelper(Math.max(ROOM_W, ROOM_D), Math.max(ROOM_W, ROOM_D), 0x000000, 0x000000);
    grid.scale.set(ROOM_W / Math.max(ROOM_W, ROOM_D), 1, ROOM_D / Math.max(ROOM_W, ROOM_D));
    grid.material.transparent = true; grid.material.opacity = 0.18; grid.position.y = 0.012;
    g.add(grid);
    const wallMat = new THREE.MeshStandardMaterial({ color: theme.wall.clone(), roughness: 0.85, transparent: true, opacity: 0.92 });
    g.add(floor,
      boxMesh(wallMat, ROOM_W, WALL_H, 0.15, 0, WALL_H / 2, -ROOM_D / 2),          // 뒤 벽
      boxMesh(wallMat, 0.15, WALL_H, ROOM_D, -ROOM_W / 2, WALL_H / 2, 0),          // 왼쪽 벽
      boxMesh(wallMat, ROOM_W, 0.28, 0.12, 0, 0.14, ROOM_D / 2),                   // 앞 · 오른쪽은 낮은 턱 (안이 보이게)
      boxMesh(wallMat, 0.12, 0.28, ROOM_D, ROOM_W / 2, 0.14, 0));
    // CO2 안개
    const haze = new THREE.Mesh(G.box, new THREE.MeshBasicMaterial({ color: 0xa0a4a8, transparent: true, opacity: 0, depthWrite: false }));
    haze.scale.set(ROOM_W - 0.4, WALL_H - 0.1, ROOM_D - 0.4); haze.position.y = WALL_H / 2;
    haze.renderOrder = 2;
    g.add(haze);
    // CO2 입자 구름: 농도에 비례해 보이는 입자 수가 늘어난다
    const cn = CO2_PARTICLES, cpos = new Float32Array(cn * 3);
    for (let k = 0; k < cn; k++) {
      cpos[k * 3] = (Math.random() - 0.5) * (ROOM_W - 0.8);
      cpos[k * 3 + 1] = 0.3 + Math.random() * (WALL_H - 0.5);
      cpos[k * 3 + 2] = (Math.random() - 0.5) * (ROOM_D - 0.8);
    }
    const cgeo = new THREE.BufferGeometry();
    cgeo.setAttribute("position", new THREE.BufferAttribute(cpos, 3));
    cgeo.setDrawRange(0, 0);
    const co2Pts = new THREE.Points(cgeo, new THREE.PointsMaterial({ color: 0xbfc3c7, size: 0.13, transparent: true, opacity: 0.85, depthWrite: false }));
    co2Pts.renderOrder = 3;
    g.add(co2Pts);
    // 정원 초과 테두리
    const capLine = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(ROOM_W - 0.3, ROOM_D - 0.3)),
      new THREE.LineBasicMaterial({ color: theme.bad }));
    capLine.rotation.x = -Math.PI / 2; capLine.position.y = 0.03; capLine.visible = false;
    g.add(capLine);
    const label = makeLabel();
    label.position.set(0, WALL_H + 1.25, -ROOM_D / 2);
    g.add(label);

    const R = { envCount: Math.max(1, list.filter((d) => d.type === "env").length), name, group: g, floorMat, wallMat, haze, co2Pts, capLine, label, people: [], wearer: null, wearerDev: null,
                personMat: new THREE.MeshStandardMaterial({ color: theme.person.clone(), roughness: 0.7 }), devices: list,
                doorPos: null, fallRing: null };
    const idx = {};
    for (const d of list) {
      const i = (idx[d.type] = (idx[d.type] ?? -1) + 1);
      makeDevice(d, R, i);
    }
    return R;
  }

  function addLed(V, parent, x, y, z) {
    const led = new THREE.Mesh(G.led, new THREE.MeshBasicMaterial({ color: theme.ok }));
    led.position.set(x, y, z);
    parent.add(led);
    V.led = led;
  }

  function makeDevice(d, R, i) {
    const V = { d, type: d.type, group: new THREE.Group(), mats: [] };
    const back = -ROOM_D / 2 + 0.16;
    const g = V.group;
    const mat = deviceMat();
    V.mats.push(mat);
    switch (d.type) {
      case "env": {
        g.add(boxMesh(mat, 0.5, 0.36, 0.12, 0, 0, 0)); addLed(V, g, 0.17, 0.1, 0.07);
        // 온도 원: 방 한가운데(센서가 여러 대면 방을 나눠) 크게. 가운데가 진하고 바깥으로 옅어진다. 색 = 온도
        const n = R.envCount, slot = ROOM_W / n;
        const r = Math.min(HEAT_R, slot / 2 - 0.3, ROOM_D / 2 - 0.5);
        const cx = -ROOM_W / 2 + slot * (i + 0.5), cz = 0.3;
        g.position.set(cx, 1.6, back);                                   // 센서는 원 바로 뒤 벽에
        const heatMat = new THREE.MeshBasicMaterial({ map: heatTexture(), color: theme.floor.clone(), transparent: true, depthWrite: false });
        const heat = new THREE.Mesh(new THREE.PlaneGeometry(r * 2, r * 2), heatMat);
        heat.rotation.x = -Math.PI / 2;
        heat.position.set(cx, 0.02, cz);
        heat.renderOrder = 1;
        const ringMat = new THREE.MeshBasicMaterial({ color: theme.bad, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false });
        const ring = new THREE.Mesh(new THREE.RingGeometry(r * 0.94, r, 72), ringMat);
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(cx, 0.025, cz);
        const value = makeValueSprite();
        value.position.set(cx, 0.55, cz);
        R.group.add(heat, ring, value);
        V.value = value;
        Object.assign(V, { heatMat, ringMat });
        break;
      }
      case "co2":
        g.add(boxMesh(mat, 0.46, 0.46, 0.12, 0, 0, 0)); addLed(V, g, 0.15, 0.15, 0.07);
        g.position.set(-ROOM_W / 2 + 0.9 + i * 0.8, 1.6, back);         // 왼쪽 구석 (가운데는 온도 센서 · 원)
        break;
      case "occupancy":
        g.add(boxMesh(mat, 0.12, 0.3, 0.42, 0, 0, 0)); addLed(V, g, 0.07, -0.08, 0);
        g.position.set(-ROOM_W / 2 + 0.16, 2.2, -1.5 + i * 1.3);
        break;
      case "vent": {
        g.add(boxMesh(mat, 2.0, 1.5, 0.4, 0, 0, 0));
        // ON 이면 빛나는 테두리
        const glowMat = new THREE.MeshBasicMaterial({ color: theme.ok, transparent: true, opacity: 0 });
        const glow = new THREE.Mesh(new THREE.RingGeometry(0.62, 0.74, 48), glowMat);
        glow.position.set(0, 0, 0.215);
        g.add(glow);
        const fan = new THREE.Group();
        const bladeMat = new THREE.MeshStandardMaterial({ color: theme.accent.clone(), emissive: theme.accent.clone(), emissiveIntensity: 0.25, roughness: 0.4 });
        V.mats.push(bladeMat);
        for (let k = 0; k < 4; k++) {
          const b = new THREE.Mesh(G.blade, bladeMat);
          b.scale.set(1.6, 0.95, 1); b.position.y = 0.3;
          const arm = new THREE.Group(); arm.add(b); arm.rotation.z = (k * Math.PI) / 2; fan.add(arm);
        }
        fan.position.set(0, 0, 0.23);
        g.add(fan);
        addLed(V, g, 0.86, 0.6, 0.21);
        // 공기 흐름 입자 (방 안쪽으로 퍼져 나간다)
        const n = 160, pos = new Float32Array(n * 3);
        for (let k = 0; k < n; k++) { pos[k * 3] = (Math.random() - 0.5) * 1.6; pos[k * 3 + 1] = (Math.random() - 0.5) * 1.1; pos[k * 3 + 2] = Math.random() * 5; }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        const pts = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0x9fd3ff, size: 0.12, transparent: true, opacity: 0.9, depthWrite: false }));
        pts.position.z = 0.28; pts.visible = false;
        g.add(pts);
        Object.assign(V, { fan, pts, glowMat, bladeMat, spin: 0 });
        g.position.set(ROOM_W / 2 - 1.8 - i * 2.6, 1.6, back + 0.06);
        break;
      }
      case "power": {
        const deskMat = new THREE.MeshStandardMaterial({ color: theme.dark ? 0x56606d : 0x9aa4b0, roughness: 0.7 });
        const screenMat = new THREE.MeshStandardMaterial({ color: 0x111418, emissive: theme.accent.clone(), emissiveIntensity: 0.6 });
        V.mats.push(deskMat, screenMat);
        g.add(boxMesh(deskMat, 2.0, 0.08, 1.0, 0, 0.75, 0), boxMesh(deskMat, 1.9, 0.7, 0.08, 0, 0.36, -0.42),
              boxMesh(mat, 0.08, 0.35, 0.08, 0, 0.97, -0.25));
        const screen = boxMesh(screenMat, 1.1, 0.62, 0.05, 0, 1.45, -0.25);
        g.add(screen);
        addLed(V, g, 0.85, 0.83, 0.35);
        Object.assign(V, { screenMat });
        g.position.set(ROOM_W / 2 - 2.0 - i * 2.6, 0, ROOM_D / 2 - 1.5);
        break;
      }
      case "door": {
        const frameMat = mat;
        const panelMat = new THREE.MeshStandardMaterial({ color: theme.dark ? 0x8a6a4a : 0xa07a52, roughness: 0.7, emissive: 0x000000 });
        V.mats.push(panelMat);
        g.add(boxMesh(frameMat, 0.12, 2.2, 0.16, -0.6, 1.1, 0), boxMesh(frameMat, 0.12, 2.2, 0.16, 0.6, 1.1, 0),
              boxMesh(frameMat, 1.32, 0.12, 0.16, 0, 2.2, 0));
        const pivot = new THREE.Group();
        pivot.position.set(-0.54, 0, 0);
        pivot.add(boxMesh(panelMat, 1.06, 2.1, 0.06, 0.53, 1.05, 0));
        g.add(pivot);
        addLed(V, g, 0.6, 2.34, 0.1);
        Object.assign(V, { pivot, panelMat, angle: 0, openSince: null, lastState: null });
        g.position.set(-ROOM_W / 2 + 1.7 + i * 2.4, 0, ROOM_D / 2);
        R.doorPos = g.position.clone();
        break;
      }
      case "imu": {
        V.person = makePerson(R, true);
        R.wearer = V.person; R.wearerDev = d;
        const ring = new THREE.Mesh(G.ring, new THREE.MeshBasicMaterial({ color: theme.bad, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
        ring.rotation.x = -Math.PI / 2; ring.position.y = 0.04; ring.visible = false;
        R.group.add(ring);
        R.fallRing = ring;
        V.group = V.person;          // 툴팁은 사람을 가리키면 나온다
        break;
      }
      default:
        g.add(boxMesh(mat, 0.4, 0.4, 0.12, 0, 0, 0)); addLed(V, g, 0.12, 0.12, 0.07);
        g.position.set(0, 1.6, back);
    }
    if (d.type !== "imu") R.group.add(g);
    V.group.traverse((o) => { if (o.isMesh) { o.userData.deviceId = d.device_id; pickables.push(o); } });
    views.set(d.device_id, V);
  }

  function disposeWorld() {
    world.traverse((o) => {
      if (o.geometry && !Object.values(G).includes(o.geometry)) o.geometry.dispose();
      const ms = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of ms) { if (Object.values(shared).includes(m)) continue; if (m.map && m.map !== heatTex) m.map.dispose(); m.dispose(); }
    });
    scene.remove(world);
    world = new THREE.Group();
    scene.add(world);
    rooms = new Map(); views = new Map(); pickables = [];
  }

  function build() {
    disposeWorld();
    const devs = [...store.devices.values()].sort(sortDevices);
    const byRoom = new Map();
    for (const d of devs) { if (!byRoom.has(d.room)) byRoom.set(d.room, []); byRoom.get(d.room).push(d); }
    const names = [...byRoom.keys()].sort();
    const cols = names.length <= 4 ? Math.max(1, names.length) : Math.ceil(Math.sqrt(names.length));   // 4개까지는 한 줄
    names.forEach((name, k) => {
      const R = makeRoom(name, byRoom.get(name));
      R.group.position.set((k % cols) * (ROOM_W + GAP), 0, Math.floor(k / cols) * (ROOM_D + GAP));
      world.add(R.group);
      rooms.set(name, R);
    });
    const box = new THREE.Box3().setFromObject(world);
    const c = box.getCenter(new THREE.Vector3());
    world.position.set(-c.x, 0, -c.z);
    fitCamera();
  }

  function fitCamera() {
    const box = new THREE.Box3().setFromObject(world);
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z, 10);
    // 화면 비율에 맞춰 장면 가로 폭 · 깊이가 들어오는 거리 (비스듬히 내려다보므로 깊이는 줄여 본다)
    const vfov = THREE.MathUtils.degToRad(camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
    const dist = Math.max((size.x / 2) / Math.tan(hfov / 2), (size.z * 0.75) / Math.tan(vfov / 2)) * 1.22 + 2;
    const dir = new THREE.Vector3(0.18, 0.72, 1).normalize();
    controls.target.set(0, 0.8, 0);
    camera.position.copy(dir.multiplyScalar(dist)).add(controls.target);
    controls.update();
    sun.position.set(span * 0.6, span + 10, span * 0.4);
    const s = sun.shadow.camera;
    s.left = s.bottom = -span; s.right = s.top = span; s.far = span * 4; s.updateProjectionMatrix();
  }

  // ───────── store → 장면 ─────────
  const signature = () => [...store.devices.values()].sort(sortDevices).map((d) => `${d.device_id}|${d.type}|${d.room}`).join(",");
  const thr = () => (store.info && store.info.thresholds) || {};
  const C = (hex) => new THREE.Color(hex);

  function tempColor(t) {
    const hot = thr().temperature ?? 30;
    // 임계 30℃ 기준: 18℃ 파랑 · 22℃ 청록 · 25℃ 초록(쾌적) · 28℃ 주황 · 30℃ 빨강
    const stops = [[hot - 12, C(0x2f6fd1)], [hot - 8, C(0x18a999)], [hot - 5, C(0x3fae4f)], [hot - 2, C(0xe08a1e)], [hot, theme.bad]];
    if (t <= stops[0][0]) return stops[0][1].clone();
    for (let k = 1; k < stops.length; k++) {
      if (t <= stops[k][0]) return stops[k - 1][1].clone().lerp(stops[k][1], (t - stops[k - 1][0]) / (stops[k][0] - stops[k - 1][0]));
    }
    return theme.bad.clone();
  }
  const statusColor = (st) => (st === "offline" ? theme.bad : st === "stale" ? theme.warn : theme.ok);

  function sync() {
    const s = signature();
    if (s !== sig) { sig = s; build(); }
    const now = serverNow();
    const th = thr();
    for (const R of rooms.values()) {
      const temps = [];
      let co2 = null, count = 0, cap = 0, hasOcc = false, roomLevel = "";
      const bump = (l) => { if (l === "bad" || (l === "warn" && roomLevel !== "bad")) roomLevel = l; };
      for (const d of R.devices) {
        const V = views.get(d.device_id);
        const x = d.data || {};
        const live = d.status !== "offline";
        if (V.led) V.led.material.color.copy(statusColor(d.status));
        for (const m of V.mats.slice(0, 1)) m.color.copy(d.status === "offline" ? theme.idle : theme.device);
        switch (d.type) {
          case "env": {
            const has = live && typeof x.temperature === "number";
            if (has) { temps.push(x.temperature); bump(levelOf("env", "temperature", x.temperature, x)); }
            V.heatMat.color.copy(has ? tempColor(x.temperature) : theme.idle);
            V.heatMat.opacity = has ? 1 : 0.35;
            V.hot = has && x.temperature >= (th.temperature ?? 30);
            drawValue(V.value, has ? `${x.temperature.toFixed(1)}°C` : d.status, has ? `#${tempColor(x.temperature).getHexString()}` : null);
            break;
          }
          case "co2": if (live && typeof x.co2 === "number") { co2 = Math.max(co2 ?? 0, x.co2); bump(levelOf("co2", "co2", x.co2, x)); } break;
          case "occupancy": if (typeof x.count === "number") { hasOcc = true; count += x.count; cap += x.capacity || 0; bump(levelOf("occupancy", "count", x.count, x)); } break;
          case "power": {
            const p = typeof x.power === "number" && live ? x.power : 0;
            const lvl = levelOf("power", "power", p, x); bump(lvl);
            V.screenMat.emissive.copy(lvl === "bad" ? theme.bad : lvl === "warn" ? theme.warn : theme.accent);
            V.screenMat.emissiveIntensity = live ? 0.25 + clamp(p / (th.power || 600), 0, 1.5) * 1.3 : 0.05;
            break;
          }
          case "vent":
            V.on = live && x.state === "on";
            V.pending = !!(opts.ventPending && opts.ventPending(d.device_id));
            break;
          case "door": {
            const open = x.state === "open";
            if (open && V.lastState !== "open") V.openSince = V.lastState == null ? d.last_seen || now : now;
            if (!open) V.openSince = null;
            V.lastState = x.state ?? null;
            V.open = open;
            V.longOpen = open && V.openSince != null && now - V.openSince >= (th.door_open_s || 120) * 1000;
            if (V.longOpen) bump("bad");
            break;
          }
          case "imu": {
            const t = store.lastFall.get(d.device_id);
            V.fallen = !!(t && now - t < FALL_HOT_MS);
            if (V.fallen) bump("bad");
            break;
          }
        }
      }
      const temp = temps.length ? temps.reduce((a, b) => a + b, 0) / temps.length : null;
      R.floorMat.color.copy(theme.floor);
      // CO2: 400ppm(바깥 공기)부터 임계까지 입자 수 · 안개가 늘고, 회색 → 노랑 → 빨강
      const co2Hi = th.co2 || 2500;
      const k = co2 == null ? 0 : clamp((co2 - 400) / (co2Hi - 400), 0, 1);
      const co2Col = co2 == null ? C(0xbfc3c7) : co2 >= co2Hi ? theme.bad.clone() : k < 0.5 ? C(0xbfc3c7).lerp(C(0xe3c341), k * 2) : C(0xe3c341).lerp(C(0xf08a24), (k - 0.5) * 2);
      R.co2Pts.geometry.setDrawRange(0, Math.round(CO2_PARTICLES * (co2 == null ? 0 : 0.06 + 0.94 * k)));
      R.co2Pts.material.color.copy(co2Col);
      R.haze.material.opacity = co2 == null ? 0 : 0.03 + k * 0.2 + (co2 >= co2Hi ? 0.08 : 0);
      R.haze.material.color.copy(co2Col);
      // 사람 수 = 재실 인원 (위치는 연출)
      const want = hasOcc ? Math.min(count, MAX_PEOPLE) : 0;
      while (R.people.length < want) R.people.push(makePerson(R));
      while (R.people.length > want) { const p = R.people.pop(); R.group.remove(p); }
      const over = hasOcc && count > cap;
      R.personMat.color.copy(over ? theme.bad.clone().lerp(theme.person, 0.35) : theme.person);
      R.capLine.visible = over;
      const parts = [];
      if (temp != null) parts.push(`${temp.toFixed(1)}°C`);
      if (co2 != null) parts.push(`${Math.round(co2)}ppm`);
      if (hasOcc) parts.push(`${count}/${cap}명`);
      drawLabel(R.label, R.name, parts.join("  ·  ") || "센서 값 없음", roomLevel);
    }
  }

  // ───────── 애니메이션 ─────────
  function walk(p, dt) {
    const u = p.userData;
    if (u.wait > 0) { u.wait -= dt; return; }
    const dx = u.target.x - p.position.x, dz = u.target.z - p.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.1) { u.target = randPoint(); u.wait = 0.5 + Math.random() * 2.5; return; }
    const step = Math.min(dist, u.speed * dt);
    p.position.x += (dx / dist) * step; p.position.z += (dz / dist) * step;
    p.rotation.y = Math.atan2(dx, dz);
  }

  function animate(dt, t) {
    for (const R of rooms.values()) {
      if (!reduceMotion) R.co2Pts.rotation.y += dt * 0.03;          // CO2 입자가 천천히 떠돈다
      if (!reduceMotion) for (const p of R.people) walk(p, dt);
      if (R.wearer) {
        const V = views.get(R.wearerDev.device_id);
        const w = R.wearer;
        const targetRot = V.fallen ? Math.PI / 2 : 0;
        w.rotation.z += (targetRot - w.rotation.z) * Math.min(1, dt * 6);
        w.position.y = V.fallen ? 0.22 * Math.min(1, w.rotation.z / (Math.PI / 2)) : 0;
        if (!V.fallen && !reduceMotion) walk(w, dt);
        R.fallRing.visible = V.fallen;
        if (V.fallen) {
          R.fallRing.position.set(w.position.x, 0.04, w.position.z);
          const s = 1 + 0.35 * (0.5 + 0.5 * Math.sin(t * 5));
          R.fallRing.scale.set(s, s, s);
          R.fallRing.material.opacity = 0.9 - 0.5 * (s - 1);
        }
      }
    }
    for (const V of views.values()) {
      if (V.type === "vent") {
        V.spin += ((V.on ? 9 : 0) - V.spin) * Math.min(1, dt * 1.5);
        if (!reduceMotion) V.fan.rotation.z -= V.spin * dt;
        V.pts.visible = V.on;
        if (V.on && !reduceMotion) {
          const a = V.pts.geometry.attributes.position;
          for (let k = 0; k < a.count; k++) {
            let z = a.getZ(k) + dt * 2.2, y = a.getY(k) - dt * 0.3;
            if (z > 5) { z = 0; y = (Math.random() - 0.5) * 1.1; }
            a.setZ(k, z); a.setY(k, y);
          }
          a.needsUpdate = true;
        }
        V.glowMat.opacity = clamp(V.spin / 9, 0, 1) * (0.6 + 0.3 * Math.sin(t * 4));
        V.bladeMat.emissiveIntensity = V.on ? 0.7 : 0.15;
        V.bladeMat.color.copy(V.on ? theme.accent : theme.idle);
        V.mats[0].emissive.copy(theme.warn);          // 명령 응답을 기다리는 동안 본체가 노랗게 깜빡인다
        V.mats[0].emissiveIntensity = V.pending ? 0.35 + 0.35 * Math.sin(t * 8) : 0;
      } else if (V.type === "env") {
        V.ringMat.opacity = V.hot ? 0.55 + 0.4 * Math.sin(t * 5) : 0;
      } else if (V.type === "door") {
        const target = V.open ? -1.35 : 0;
        V.angle += (target - V.angle) * Math.min(1, dt * 4);
        V.pivot.rotation.y = V.angle;
        V.panelMat.emissive.copy(theme.bad);
        V.panelMat.emissiveIntensity = V.longOpen ? 0.4 + 0.4 * Math.sin(t * 6) : 0;
      }
    }
  }

  // ───────── 상호작용: 툴팁 · 환기 클릭 ─────────
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let downAt = null, hover = null;      // hover: {id, x, y} — 값이 바뀌면 툴팁도 따라 갱신
  function pick(ev) {
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(pickables, false)[0];
    return hit ? hit.object.userData.deviceId : null;
  }
  function tipText(id) {
    const d = store.devices.get(id);
    return opts.describe(id) + (d && d.type === "vent" ? (opts.canControl() ? "  —  클릭: 켜기/끄기" : "  —  제어는 manager 만") : "");
  }
  function onMove(ev) {
    const id = pick(ev);
    const tip = opts.tipEl;
    hover = id ? { id } : null;
    if (!id) { tip.hidden = true; renderer.domElement.style.cursor = ""; return; }
    const d = store.devices.get(id);
    tip.textContent = tipText(id);
    const r = container.getBoundingClientRect();
    tip.style.left = `${ev.clientX - r.left + 14}px`;
    tip.style.top = `${ev.clientY - r.top + 14}px`;
    tip.hidden = false;
    renderer.domElement.style.cursor = d && d.type === "vent" && opts.canControl() ? "pointer" : "help";
  }
  function onLeave() { opts.tipEl.hidden = true; hover = null; }
  function onDown(ev) { downAt = [ev.clientX, ev.clientY]; }
  function onUp(ev) {
    if (!downAt || Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]) > 5) { downAt = null; return; }
    downAt = null;
    const id = pick(ev);
    const d = id && store.devices.get(id);
    if (d && d.type === "vent") opts.onVentClick(id);
  }
  const el = renderer.domElement;
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerleave", onLeave);
  el.addEventListener("pointerdown", onDown);
  el.addEventListener("pointerup", onUp);

  // ───────── 크기 · 루프 ─────────
  function resize() {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = "100%"; renderer.domElement.style.height = "100%";
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!fitted && rooms.size) { fitted = true; fitCamera(); }   // 처음 크기가 잡힌 뒤 한 번 맞춘다
  }
  let fitted = false;
  const ro = new ResizeObserver(resize);
  ro.observe(container);

  let active = false, raf = 0, last = 0, acc = SYNC_MS;
  function loop(ts) {
    raf = requestAnimationFrame(loop);
    if (document.hidden) { last = ts; return; }
    const dt = Math.min(0.1, (ts - last) / 1000 || 0);
    last = ts;
    acc += dt * 1000;
    if (acc >= SYNC_MS) { acc = 0; sync(); if (hover && !opts.tipEl.hidden) opts.tipEl.textContent = tipText(hover.id); }
    animate(dt, ts / 1000);
    controls.update();
    renderer.render(scene, camera);
  }

  readTheme();
  resize();

  return {
    setActive(on) {
      if (on && !active) { active = true; resize(); acc = SYNC_MS; last = performance.now(); raf = requestAnimationFrame(loop); }
      else if (!on && active) { active = false; cancelAnimationFrame(raf); opts.tipEl.hidden = true; }
    },
    refreshTheme() {
      readTheme();
      for (const R of rooms.values()) R.wallMat.color.copy(theme.wall);
      for (const V of views.values()) if (V.pts) V.pts.material.color.copy(theme.accent);
      sig = "";                                // 라벨 · 색을 새 테마로 다시 만든다
    },
    resetView: fitCamera,
    /** 점검용: 카메라를 기기 쪽으로 가까이 */
    focus(id, dist = 9) {
      const V = views.get(id);
      if (!V) return;
      const p = V.group.getWorldPosition(new THREE.Vector3());
      controls.target.copy(p).setY(0.6);
      camera.position.copy(p).add(new THREE.Vector3(dist * 0.35, dist * 0.7, dist));
      controls.update();
    },
    /** 점검용: 기기의 화면 좌표 (clientX, clientY) */
    screenPosOf(id) {
      const V = views.get(id);
      if (!V) return null;
      const p = V.group.getWorldPosition(new THREE.Vector3());
      if (V.type === "imu") p.y += 0.6;
      p.project(camera);
      const r = renderer.domElement.getBoundingClientRect();
      return { x: r.left + ((p.x + 1) / 2) * r.width, y: r.top + ((1 - p.y) / 2) * r.height };
    },
    stats: () => ({ rooms: rooms.size, devices: views.size,
                    people: [...rooms.values()].reduce((n, R) => n + R.people.length, 0),
                    draws: renderer.info.render.calls }),
    dispose() {
      this.setActive(false);
      ro.disconnect();
      el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("pointerdown", onDown); el.removeEventListener("pointerup", onUp);
      disposeWorld();
      for (const g of Object.values(G)) g.dispose();
      for (const m of Object.values(shared)) m.dispose();
      if (heatTex) heatTex.dispose();
      controls.dispose();
      renderer.dispose();
      el.remove();
    },
  };
}
