const stage = document.querySelector("#stage");
const loading = document.querySelector("#loading");
const backdrop = document.querySelector("#backdrop");
function updateBackdrop() {
  stage.dataset.backdrop = backdrop.value;
}
backdrop.addEventListener("change", updateBackdrop);
updateBackdrop();

try {
  const THREE = await import("https://cdn.jsdelivr.net/npm/three@0.160.1/build/three.module.js");
  startPreview(THREE);
} catch (error) {
  console.error(error);
  loading.textContent = "Không tải được 3D. Kiểm tra kết nối và thử mở lại bằng trình duyệt hỗ trợ WebGL.";
}

function startPreview(THREE) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 60);
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  stage.append(renderer.domElement);

  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const sphere = new THREE.SphereGeometry(1, 40, 28);
  const metal = (color, roughness = 0.48) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness: 0.38 });
  function oval(parent, material, x, y, z, sx, sy, sz) {
    const mesh = new THREE.Mesh(sphere, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
    parent.add(mesh);
    return mesh;
  }

  function carving(parent, material, points, radius) {
    const spine = new THREE.CatmullRomCurve3(points.map(point => new THREE.Vector3(...point)));
    const sections = 32;
    const sides = 12;
    const frames = spine.computeFrenetFrames(sections, false);
    const vertices = [];
    const indices = [];
    for (let i = 0; i <= sections; i++) {
      const t = i / sections;
      const center = spine.getPointAt(t);
      const width = radius(t);
      for (let j = 0; j < sides; j++) {
        const angle = j * Math.PI * 2 / sides;
        const point = center.clone()
          .addScaledVector(frames.normals[i], Math.cos(angle) * width)
          .addScaledVector(frames.binormals[i], Math.sin(angle) * width);
        vertices.push(point.x, point.y, point.z);
        if (i === sections) continue;
        const current = i * sides + j;
        const next = i * sides + (j + 1) % sides;
        indices.push(current, next, current + sides, next, next + sides, current + sides);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material);
    parent.add(mesh);
    return mesh;
  }

  function buildHead(style) {
    const original = style === "bronze";
    const vajra = style === "vajra";
    const king = style === "yan";
    const yaksha = style === "yaksha";
    const bull = style === "bull";
    const variants = {
      yan: { skin: 0x684347, trim: 0xc59458, skull: 0.96, jaw: 0.58,
        eyeX: 0.46, eyeY: 0.29, eyeWidth: 0.37, eyeHeight: 0.13, irisWidth: 0.107, irisHeight: 0.095,
        pupilWidth: 0.058, pupilHeight: 0.062, glare: 0.22, mouthWidth: 0.35, mouthHeight: 0.10, sneer: 0.035 },
      yaksha: { skin: 0x27564d, trim: 0x92b480, skull: 0.91, jaw: 0.65,
        eyeX: 0.46, eyeY: 0.34, eyeWidth: 0.33, eyeHeight: 0.26, irisWidth: 0.145, irisHeight: 0.135,
        pupilWidth: 0.039, pupilHeight: 0.094, glare: 0.34, mouthWidth: 0.53, mouthHeight: 0.26, sneer: 0.15 },
      bull: { skin: 0x51403b, trim: 0xb7a688, skull: 1.14, jaw: 0.91,
        eyeX: 0.54, eyeY: 0.32, eyeWidth: 0.38, eyeHeight: 0.19, irisWidth: 0.12, irisHeight: 0.10,
        pupilWidth: 0.088, pupilHeight: 0.037, glare: 0.17, mouthWidth: 0.59, mouthHeight: 0.15, sneer: 0.07 },
    };
    const variant = variants[style];
    const features = variant ?? (original
      ? { eyeX: 0.49, eyeY: 0.25, eyeWidth: 0.40, eyeHeight: 0.17, irisWidth: 0.113, irisHeight: 0.112,
          pupilWidth: 0.046, pupilHeight: 0.079, glare: 0.31, mouthWidth: 0.48, mouthHeight: 0.13, sneer: 0.15 }
      : vajra
        ? { eyeX: 0.47, eyeY: 0.29, eyeWidth: 0.345, eyeHeight: 0.30, irisWidth: 0.154, irisHeight: 0.154,
            pupilWidth: 0.066, pupilHeight: 0.066, glare: 0.09, mouthWidth: 0.40, mouthHeight: 0.22, sneer: 0.09 }
        : { eyeX: 0.51, eyeY: 0.30, eyeWidth: 0.37, eyeHeight: 0.205, irisWidth: 0.13, irisHeight: 0.125,
            pupilWidth: 0.067, pupilHeight: 0.067, glare: 0.19, mouthWidth: 0.61, mouthHeight: 0.28, sneer: 0.17 });
    const head = new THREE.Group();
    scene.add(head);
    const bronze = metal(variant?.skin ?? (original ? 0x65402c : vajra ? 0x253875 : 0x813e30));
    const shadow = metal(variant ? 0x171419 : 0x291917);
    const gold = metal(variant?.trim ?? (original ? 0xad7645 : vajra ? 0xdaa950 : 0x69271e), 0.36);
    const beard = metal(vajra ? 0x9e3c17 : 0x3b2920);
    const black = new THREE.MeshBasicMaterial({ color: 0x0b0708 });
    const sclera = new THREE.MeshStandardMaterial({ color: 0xffe0b5, emissive: 0xaf5025, emissiveIntensity: 0.25, roughness: 0.32 });
    const iris = new THREE.MeshStandardMaterial({ color: 0xfab752, emissive: 0xc86a13, emissiveIntensity: 0.8 });
    const fang = metal(0xcdad7e);

    oval(head, bronze, 0, 0.31, -0.15, variant?.skull ?? (vajra ? 1.13 : 1.02), 1.25, 0.84);
    oval(head, bronze, 0, -0.46, 0.05, 0.76, 0.64, 0.69);
    oval(head, bronze, 0, 0.08, 0.63, 0.21, 0.49, 0.27);
    oval(head, bronze, 0, -0.18, 0.79, 0.23, 0.22, 0.22);
    oval(head, black, 0, -0.64, 0.70, features.mouthWidth, features.mouthHeight, 0.16);
    const mouthEdge = features.mouthWidth;
    const upperLip = king ? -0.59 : bull ? -0.55 : original ? -0.59 : vajra ? -0.48 : -0.42;
    const mouthCorner = original ? -0.54 : vajra ? -0.66 : -0.64;
    carving(head, bronze, [[-mouthEdge,mouthCorner,0.69],[-mouthEdge*0.50,upperLip,0.85],
      [0,upperLip-0.038,0.92],[mouthEdge*0.50,upperLip,0.85],[mouthEdge,mouthCorner,0.69]],
      t => 0.008 + 0.071 * Math.sin(Math.PI * t));

    const jaw = new THREE.Group();
    jaw.position.y = -0.73;
    head.add(jaw);
    oval(jaw, bronze, 0, -0.18, 0.21, variant?.jaw ?? (original ? 0.62 : vajra ? 0.70 : 0.84), vajra ? 0.32 : 0.38, 0.58);
    carving(jaw, bronze, [[-0.47,0.06,0.64],[-0.26,0,0.81],[0,-0.03,0.88],[0.26,0,0.81],[0.47,0.06,0.64]], t => 0.012 + 0.064 * Math.sin(Math.PI * t));

    const eyes = [];
    const upperLips = [];
    for (const side of [-1, 1]) {
      if (original) carving(head, gold, [[side*0.64,0.91,-0.06],[side*0.98,1.36,-0.07],[side*1.16,1.78,-0.13],[side*1.04,2.15,-0.26],[side*0.82,2.40,-0.44]],
        t => 0.007 + 0.34 * (1 - t) ** 1.24 * (1 + 0.12 * Math.sin(69 * t)));
      if (original) carving(head, shadow, [[side*0.89,0.42,-0.19],[side*1.15,0.32,-0.18],[side*1.28,0.61,-0.32]], t => 0.01 + 0.16 * (1 - t));
      oval(head, bronze, side*0.65, -0.26, 0.36, 0.36, 0.36, 0.24).rotation.z = side * 0.55;
      carving(head, bronze, [[side*0.90,0.12,0.42],[side*0.73,-0.13,0.65],[side*0.48,-0.36,0.65]],
        t => 0.012 + 0.14 * Math.sin(Math.PI * t));
      oval(head, black, side*0.16, -0.29, 0.91, 0.080, 0.038, 0.046).rotation.z = side * 0.4;

      for (let strand = 0; strand < (original ? 8 : vajra ? 5 : 0); strand++) {
        const x = 0.07 + strand * 0.074;
        carving(jaw, strand % 3 === 0 ? bronze : beard,
          [[side*x,-0.18,0.75-x*0.35],[side*x*0.88,-0.37,0.77-x*0.32],[side*x*0.50,-0.66+x*0.25,0.62-x*0.15],[side*x*0.49,-0.91+x*0.66,0.52]],
          t => 0.004 + 0.084 * (1 - t) ** 0.65);
      }
      carving(head, beard, [[side*0.69,-0.32,0.62],[side*0.60,-0.47,0.74],[side*0.49,-0.59,0.80],[side*0.41,-0.71,0.80]], t => 0.004 + 0.105 * Math.sin(Math.PI * t));
      const lip = new THREE.Group();
      head.add(lip);
      carving(lip, bronze, [[side*0.07,upperLip-0.038,0.91],[side*mouthEdge*0.50,upperLip,0.87],[side*mouthEdge,mouthCorner,0.76]],
        t => 0.006 + 0.063 * Math.sin(Math.PI * t));
      if (original || vajra || yaksha) {
        const fangX = yaksha ? 0.39 : original ? 0.30 : 0.24;
        carving(lip, fang, [[side*fangX,upperLip,0.86],[side*(fangX+0.02),upperLip-0.11,0.89],
          [side*(fangX-0.02),upperLip-(yaksha ? 0.36 : vajra ? 0.26 : 0.17),0.87]], t => 0.003 + 0.056 * (1 - t));
      } else if (!king) {
        for (let tooth = 0; tooth < 4; tooth++) {
          oval(lip, fang, side*(0.065 + tooth*0.106), upperLip-0.10-tooth*0.025,
            0.86-tooth*0.024, 0.054, 0.066, 0.05);
        }
      }
      upperLips.push(lip);
      if (!original && !king) carving(jaw, fang, [[side*0.39,0.01,0.76],[side*0.45,0.10,0.81],[side*0.45,0.19,0.83]], t => 0.003 + 0.053 * (1 - t));

      const socket = new THREE.Group();
      socket.position.set(side * features.eyeX, features.eyeY, 0.66);
      head.add(socket);
      oval(socket, shadow, 0, 0, 0, 0.46, variant ? 0.34 : 0.31, 0.18);
      const eye = new THREE.Group();
      eye.position.z = 0.135;
      socket.add(eye);
      oval(eye, sclera, 0, 0, 0, features.eyeWidth, features.eyeHeight, 0.17);
      const globe = new THREE.Group();
      eye.add(globe);
      oval(globe, iris, 0, 0, 0.157, features.irisWidth, features.irisHeight, 0.036);
      const pupil = oval(globe, black, 0, 0, 0.188, features.pupilWidth, features.pupilHeight, 0.014);
      if (variant) {
        carving(socket, shadow, [[side*-0.34,-0.10,0.13],[side*-0.16,-0.20,0.19],
          [side*0.12,-0.22,0.18],[side*0.39,-0.08,0.08]],
          t => 0.012 + 0.066 * Math.sin(Math.PI * t));
        carving(head, bronze, [[side*0.96,0.14,0.45],[side*0.75,-0.11,0.71],[side*0.49,-0.30,0.77]],
          t => 0.012 + 0.105 * Math.sin(Math.PI * t));
      }
      const brow = new THREE.Group();
      socket.add(brow);
      for (let ridge = 0; ridge < 4; ridge++) {
        const offset = ridge * 0.043;
        carving(brow, ridge === 1 ? gold : bronze,
          [[side*-0.36,0.09+offset,0.22],[side*-0.10,0.16+offset,0.24],[side*0.20,0.23+offset,0.13],[side*0.42,0.36+offset,-0.04]],
          t => 0.006 + (ridge === 0 ? 0.148 : 0.069) * Math.sin(Math.PI * t) ** 0.7);
      }
      eyes.push({ side, eye, globe, brow, pupil });

      if (original) carving(head, gold, [[0,0.64,0.68],[side*0.23,0.87,0.68],[side*0.13,1.01,0.59],[0,1.18,0.50]], t => 0.008 + 0.066 * Math.sin(Math.PI * t));
    }

    if (vajra) {
      const crown = metal(0xbe812c, 0.34);
      const jewel = metal(0x972337, 0.29);
      oval(head, crown, 0, 1.13, 0, 1.02, 0.19, 0.86);
      for (let leaf = -2; leaf <= 2; leaf++) {
        const x = leaf * 0.36;
        const z = 0.77 - Math.abs(leaf) * 0.10;
        const y = 1.55 - Math.abs(leaf) * 0.11;
        oval(head, crown, x, y, z, 0.19, 0.46, 0.11).rotation.z = -leaf * 0.24;
        oval(head, jewel, x, y - 0.02, z + 0.09, 0.08, 0.16, 0.05);
      }
      for (let lock = -4; lock <= 4; lock++) {
        const x = lock * 0.23;
        carving(head, beard, [[x,1.02,-0.60],[x*1.14,1.65,-0.58],[x*0.87,2.02,-0.53],[x*1.32,2.35-Math.abs(lock)*0.12,-0.49]],
          t => 0.006 + 0.22 * (1 - t) ** 0.74);
      }
      const thirdEye = new THREE.Group();
      thirdEye.position.set(0, 0.87, 0.62);
      head.add(thirdEye);
      oval(thirdEye, crown, 0, 0, 0, 0.16, 0.24, 0.11);
      oval(thirdEye, sclera, 0, 0, 0.08, 0.10, 0.16, 0.06);
      const globe = new THREE.Group();
      thirdEye.add(globe);
      oval(globe, iris, 0, 0, 0.13, 0.047, 0.079, 0.025);
      eyes.push({ eye: thirdEye, globe });
    }

    if (style === "nio") {
      const hair = metal(0x2f1b20, 0.7);
      oval(head, hair, 0, 0.78, -0.60, 1.03, 0.88, 0.47);
      oval(head, hair, 0, 1.63, -0.44, 0.48, 0.62, 0.46);
      oval(head, gold, 0, 1.62, -0.39, 0.49, 0.095, 0.48);
      for (const side of [-1, 1]) {
        oval(head, bronze, side * 0.93, 0.04, 0.05, 0.23, 0.42, 0.22);
        for (let lock = 0; lock < 5; lock++) {
          const shift = lock * 0.14;
          carving(head, hair, [[side*(0.24+shift),1.55-shift*0.4,0.10],[side*(0.32+shift),1.30-shift*0.32,0.41],[side*(0.66+shift*0.46),0.86-shift*0.32,0.37]],
            t => 0.008 + 0.14 * Math.sin(Math.PI * t) ** 0.6);
        }
      }
    }
    if (king) {
      head.scale.setScalar(0.93);
      const lacquer = metal(0x251424);
      const jade = metal(0x497f76);
      oval(head, lacquer, 0, 1.25, -0.13, 0.89, 0.46, 0.79);
      oval(head, gold, 0, 1.26, 0.66, 0.20, 0.24, 0.10);
      oval(head, jade, 0, 1.26, 0.75, 0.115, 0.147, 0.045);
      const crownPlate = new THREE.BoxGeometry(2.64, 0.14, 1.45);
      for (const [material, y] of [[gold, 1.77], [lacquer, 1.87]]) {
        const plate = new THREE.Mesh(crownPlate, material);
        plate.position.set(0, y, -0.12);
        head.add(plate);
      }
      for (let strand = -4; strand <= 4; strand++) {
        const x = strand * 0.27;
        for (let bead = 0; bead < 5; bead++) {
          oval(head, bead % 2 ? jade : gold, x, 1.73 - bead * 0.104, 0.61, 0.043, 0.052, 0.043);
        }
      }
      for (const side of [-1, 1]) {
        for (let lock = 0; lock < 3; lock++) {
          const x = 0.49 + lock * 0.12;
          carving(head, lacquer, [[side*x,-0.38,0.73],[side*(x+0.07),-0.85,0.61],
            [side*(x-0.16),-1.43+lock*0.11,0.53]], t => 0.009 + 0.13 * (1 - t));
        }
        carving(head, lacquer, [[side*0.09,-0.40,1.01],[side*0.40,-0.43,0.97],[side*0.73,-0.55,0.80],[side*0.91,-0.80,0.58]],
          t => 0.008 + 0.083 * Math.sin(Math.PI * t) ** 0.65);
        carving(jaw, lacquer, [[side*0.31,-0.18,0.66],[side*0.30,-0.51,0.66],[side*0.20,-0.91,0.57],[0,-1.22,0.48]],
          t => 0.012 + 0.23 * (1 - t));
      }
    }

    if (yaksha) {
      const mane = metal(0x38242b);
      carving(head, gold, [[0,0.64,0.78],[-0.15,0.92,0.76],[0,1.20,0.62],
        [0.15,0.92,0.76],[0,0.64,0.78]], () => 0.027);
      oval(head, shadow, 0, 0.91, 0.75, 0.095, 0.16, 0.043);
      oval(head, mane, 0, 0.70, -0.61, 1.11, 0.93, 0.49);
      for (const side of [-1, 1]) {
        carving(head, bronze, [[side*0.85,0.10,-0.12],[side*1.14,0.38,-0.21],[side*1.44,0.84,-0.42]],
          t => 0.009 + 0.24 * (1 - t));
        for (let spike = 0; spike < 4; spike++) {
          const x = 0.25 + spike * 0.19;
          carving(head, spike === 1 ? gold : mane,
            [[side*x,1.00,0.2],[side*x*1.18,1.46,0],[side*x*1.44,2.06-spike*0.16,-0.33]],
            t => 0.008 + 0.165 * (1 - t));
        }
      }
    }

    if (bull) {
      const muzzle = metal(0x62504b);
      const mane = metal(0x2a2020);
      oval(head, mane, 0, 0.78, -0.61, 1.16, 0.95, 0.47);
      for (let lock = -3; lock <= 3; lock++) {
        const x = lock * 0.23;
        carving(head, mane, [[x,0.99,0.47],[x+0.12,1.32,0.40],[x+0.08,1.58-Math.abs(lock)*0.08,0.02]],
          t => 0.009 + 0.15 * (1 - t));
      }
      oval(head, muzzle, 0, -0.30, 0.73, 0.68, 0.25, 0.34);
      for (const side of [-1, 1]) {
        oval(head, black, side*0.34, -0.27, 1.02, 0.127, 0.065, 0.035).rotation.z = side * 0.29;
        oval(head, bronze, side*1.02, 0.45, -0.2, 0.42, 0.17, 0.19).rotation.z = side * 0.14;
        carving(head, gold, [[side*0.69,0.94,-0.29],[side*1.21,1.10,-0.30],[side*1.57,1.51,-0.33],[side*1.52,2.00,-0.29]],
          t => 0.008 + 0.28 * (1 - t) ** 0.85);
      }
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.036, 12, 32), gold);
      ring.position.set(0, -0.49, 1.00);
      head.add(ring);
    }
    return { head, eyes, jaw, iris, upperLips, features, style };
  }

  scene.add(new THREE.HemisphereLight(0xffe4ce, 0x443047, 1.3));
  const key = new THREE.DirectionalLight(0xffd2a2, 3.2);
  key.position.set(-3, 5, 5);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xff6c2c, 4.6);
  rim.position.set(4, 1, -3);
  scene.add(rim);
  const underlight = new THREE.SpotLight(0xff925f, 0, 8, 0.70, 0.65, 2);
  underlight.position.set(0.38, -2.1, 1.48);
  underlight.target.position.set(0, 0.12, 0.56);
  scene.add(underlight, underlight.target);

  const mistToggle = document.querySelector("#effect-mist");
  const dustToggle = document.querySelector("#effect-dust");
  const echoToggle = document.querySelector("#effect-echo");
  const sweepToggle = document.querySelector("#effect-sweep");
  const pulseToggle = document.querySelector("#effect-pulse");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const mist = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { time: { value: 0 }, opacity: { value: 0 }, mistOn: { value: 1 }, dustOn: { value: 0 }, echoOn: { value: 0 } },
    vertexShader: `
      varying vec2 positionOnPlane;
      void main() {
        positionOnPlane = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float time;
      uniform float opacity;
      uniform float mistOn;
      uniform float dustOn;
      uniform float echoOn;
      varying vec2 positionOnPlane;

      float hash(vec2 cell) {
        return fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
      }

      float noise(vec2 p) {
        vec2 cell = floor(p);
        vec2 f = fract(p);
        f = f*f*(3.0-2.0*f);
        return mix(mix(hash(cell), hash(cell+vec2(1,0)), f.x),
                   mix(hash(cell+vec2(0,1)), hash(cell+vec2(1,1)), f.x), f.y);
      }

      void main() {
        vec2 p = positionOnPlane;
        vec2 q = (p - vec2(0.5, 0.47)) * vec2(1.0, 0.82);
        float angle = atan(q.y, q.x);
        float radius = length(q);
        float orbit = angle - time * 0.36;
        vec2 flow = vec2(cos(orbit), sin(orbit)) * 3.7 + vec2(radius * 9.0, 0);
        float wisps = noise(flow) * 0.67 + noise(flow * 2.8) * 0.33;
        float band = 1.0 - smoothstep(0.025, 0.15, abs(radius - 0.31 + (wisps - 0.5) * 0.13));
        float edges = smoothstep(0.0, 0.14, min(min(p.x, 1.0-p.x), min(p.y, 1.0-p.y)));
        float density = smoothstep(0.33, 0.76, wisps) * band * edges;
        vec3 color = mix(vec3(0.17, 0.13, 0.24), vec3(0.46, 0.42, 0.59), wisps);
        vec2 grid = p * 27.0 - vec2(0.25, 0.65) * time;
        vec2 cell = floor(grid);
        float seed = hash(cell);
        vec2 mote = vec2(seed, hash(cell + vec2(17.0))) * 0.64 + 0.18;
        float dust = (1.0-smoothstep(0.02, 0.09, length(fract(grid)-mote)))
                   * step(0.63, seed) * edges * dustOn;
        float wave = fract(time * 0.31);
        float echo = (1.0-smoothstep(0.003, 0.030, abs(radius - 0.20 - wave * 0.25)))
                   * sin(wave * 3.14159) * edges * echoOn * 0.31;
        float mistAlpha = density * mistOn * 0.82;
        float alpha = mistAlpha + dust + echo;
        vec3 tint = (color * mistAlpha + vec3(0.72, 0.71, 0.85) * dust
                    + vec3(0.50, 0.29, 0.39) * echo) / max(alpha, 0.001);
        gl_FragColor = vec4(tint, min(alpha, 1.0) * opacity);
      }
    `,
  });
  const haze = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 5.0), mist);
  haze.position.set(0, 0.55, -1.35);
  scene.add(haze);
  const gaze = new THREE.Vector2();

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.position.set(0, 0.41, Math.max(8.15, 5.8 / camera.aspect));
    camera.lookAt(0, 0.41, 0);
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  };
  new ResizeObserver(resize).observe(stage);
  resize();

  const target = new THREE.Vector2();
  const headAim = new THREE.Vector2();
  let cameraTarget = null;
  let cameraTargetAt = 0;
  let lastAim = -Infinity;
  let aiming = false;
  let stare = 0;
  const clamp = THREE.MathUtils.clamp;
  function aim(event) {
    aiming = true;
    lastAim = performance.now();
    const bounds = stage.getBoundingClientRect();
    target.set(clamp(2 * (event.clientX - bounds.left) / bounds.width - 1, -1, 1),
      clamp(1 - 2 * (event.clientY - bounds.top) / bounds.height, -1, 1));
  }
  stage.addEventListener("pointermove", aim);
  stage.addEventListener("pointerdown", aim);
  function releaseAim() {
    aiming = false;
    const point = performance.now() - cameraTargetAt < 2500 ? cameraTarget : null;
    target.set(point ? 2 * point.x - 1 : 0, point ? 1 - 2 * point.y : 0);
  }
  stage.addEventListener("pointerleave", releaseAim);
  stage.addEventListener("pointercancel", releaseAim);
  stage.addEventListener("blur", releaseAim);
  stage.addEventListener("keydown", event => {
    const movement = { ArrowLeft: [-0.3, 0], ArrowRight: [0.3, 0], ArrowUp: [0, 0.3], ArrowDown: [0, -0.3] }[event.key];
    if (!movement) return;
    event.preventDefault();
    aiming = true;
    lastAim = performance.now();
    target.set(clamp(target.x + movement[0], -1, 1), clamp(target.y + movement[1], -1, 1));
  });

  const models = new Map([["bronze", buildHead("bronze")]]);
  let active = models.get("bronze");
  document.querySelector("#model").addEventListener("change", event => {
    const style = event.target.value;
    active.head.visible = false;
    if (!models.has(style)) models.set(style, buildHead(style));
    active = models.get(style);
    active.head.visible = true;
  });

  const friendlyButton = document.querySelector("#friendly");
  const securityButton = document.querySelector("#security");
  const inspectButton = document.querySelector("#inspect");
  const idleMotionButton = document.querySelector("#idle-motion");
  inspectButton.addEventListener("click", () => {
    inspectButton.setAttribute("aria-pressed", String(inspectButton.getAttribute("aria-pressed") !== "true"));
  });
  idleMotionButton.addEventListener("click", () => {
    idleMotionButton.setAttribute("aria-pressed", String(idleMotionButton.getAttribute("aria-pressed") !== "true"));
  });
  const speech = document.querySelector("#speech");
  let security = true;
  let severity = 1;
  let speechStart = 0;
  let speechEnd = 0;
  let utterance;
  function selectMode(enabled) {
    security = enabled;
    friendlyButton.setAttribute("aria-pressed", String(!enabled));
    securityButton.setAttribute("aria-pressed", String(enabled));
  }
  friendlyButton.addEventListener("click", () => selectMode(false));
  securityButton.addEventListener("click", () => selectMode(true));
  const trackingButton = document.querySelector("#camera-tracking");
  const trackingStatus = document.querySelector("#tracking-status");
  const params = new URLSearchParams(location.search);
  const site = params.get("site");
  const cameraId = params.get("camera");
  const deviceMode = params.get("display") === "1";
  const pairing = document.querySelector("#display-pairing");
  const sleepCurtain = document.querySelector("#display-sleep");
  let lastSeen = -Infinity;
  let sleepMs = 120000;
  if (deviceMode) {
    document.body.classList.add("display-mode");
    pairing.hidden = false;
    pairing.style.display = "grid";
    pairing.textContent = "Đang kết nối…";
  }
  if (deviceMode || (site && cameraId)) {
    const endpoint = deviceMode ? "/api/displays/device" : `/api/cameras/${encodeURIComponent(site)}/${encodeURIComponent(cameraId)}/display-targets`;
    trackingButton.hidden = deviceMode;
    trackingStatus.hidden = deviceMode;
    let trackingSession;
    let nextPoll;
    function stopTracking(message) {
      trackingSession?.abort();
      trackingSession = null;
      clearTimeout(nextPoll);
      trackingButton.setAttribute("aria-pressed", "false");
      friendlyButton.disabled = false;
      securityButton.disabled = false;
      trackingStatus.textContent = message;
      cameraTarget = null;
      if (!aiming) releaseAim();
    }
    async function poll(session) {
      if (session.signal.aborted) return;
      let token = localStorage.getItem(deviceMode ? "cameraai_display" : "cameraaiwork_logged_in");
      if (!token && !deviceMode) {
        stopTracking("Đăng nhập CameraAIWork trên màn hình này để theo dõi camera.");
        return;
      }
      let delay = 550;
      try {
        if (deviceMode && !token) {
          const response = await fetch(endpoint, { method: "POST", signal: session.signal });
          const issued = await response.json();
          if (!response.ok) throw new Error(issued.error);
          token = issued.token;
          localStorage.setItem("cameraai_display", token);
        }
        const response = await fetch(endpoint, {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal: session.signal,
        });
        if (session.signal.aborted) return;
        if (deviceMode && response.status === 404) {
          localStorage.removeItem("cameraai_display");
          nextPoll = setTimeout(() => poll(session), 2500);
          return;
        }
        if ([401, 403, 404].includes(response.status)) {
          stopTracking("Phiên đăng nhập hết hạn hoặc tài khoản không có quyền xem camera này.");
          return;
        }
        const result = await response.json();
        if (session.signal.aborted) return;
        if (!response.ok) throw new Error(result.error || "Camera chưa phản hồi");
        if (deviceMode && result.code) {
          pairing.style.display = "grid";
          pairing.textContent = `Mã ghép màn hình: ${result.code}`;
          sleepCurtain.hidden = true;
          nextPoll = setTimeout(() => poll(session), 1800);
          return;
        }
        if (deviceMode) {
          pairing.style.display = "none";
          sleepMs = result.sleepMinutes * 60000;
          if (result.targets.length) lastSeen = performance.now();
          if (performance.now() - lastSeen >= sleepMs) delay = 1200;
        }
        selectMode(result.securityLevel === "high");
        const previous = performance.now() - cameraTargetAt < 2500 ? cameraTarget : null;
        let next = result.targets[0] ?? null;
        if (previous) {
          let closestDistance = 0.2;
          for (const point of result.targets) {
            const distance = Math.hypot(point.x - previous.x, point.y - previous.y);
            if (distance >= closestDistance) continue;
            closestDistance = distance;
            next = point;
          }
        }
        if (next) {
          cameraTarget = next;
          cameraTargetAt = performance.now();
          if (!aiming) releaseAim();
        }
        trackingStatus.textContent = next ? "Đang theo dõi vị trí người" : "Camera đã kết nối · đang chờ người";
      } catch (error) {
        if (session.signal.aborted) return;
        if (deviceMode && pairing.style.display !== "none") pairing.textContent = "Đang kết nối lại…";
        trackingStatus.textContent = `${error.message} · đang thử lại`;
        delay = 2500;
      }
      nextPoll = setTimeout(() => poll(session), delay);
    }
    trackingButton.addEventListener("click", () => {
      if (trackingSession) {
        stopTracking("Đã tắt theo dõi camera.");
        return;
      }
      trackingSession = new AbortController();
      trackingButton.setAttribute("aria-pressed", "true");
      friendlyButton.disabled = true;
      securityButton.disabled = true;
      trackingStatus.textContent = "Đang kết nối camera…";
      void poll(trackingSession);
    });
    if (deviceMode) trackingButton.click();
  }
  document.querySelector("#speak").addEventListener("click", () => {
    const line = security ? "Đây là khu vực hạn chế. Vui lòng rời khỏi khu vực." : "Xin chào! Bạn cần tôi hỗ trợ gì?";
    speech.textContent = line;
    speechStart = performance.now();
    speechEnd = speechStart + (security ? 5000 : 3100);
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    const next = new SpeechSynthesisUtterance(line);
    const voice = speechSynthesis.getVoices().find(candidate => candidate.lang.toLowerCase().startsWith("vi"));
    if (voice) next.voice = voice;
    next.lang = "vi-VN";
    next.rate = security ? 0.87 : 1;
    next.pitch = security ? 0.75 : 1.1;
    utterance = next;
    speechSynthesis.cancel();
    next.onstart = () => {
      if (utterance !== next) return;
      speechStart = performance.now();
      speechEnd = speechStart + 12000;
    };
    next.onend = () => {
      if (utterance === next) speechEnd = performance.now();
    };
    speechSynthesis.speak(next);
  });

  let lastFrame = performance.now();
  let mouthMotion = 0;
  let spin = 0;
  let idleStrength = 0;
  let idleTime = 0;
  renderer.setAnimationLoop(now => {
    const delta = Math.min(50, Math.max(0, now - lastFrame));
    const smoothing = 1 - Math.exp(-delta / 87);
    lastFrame = now;
    if (deviceMode) {
      const sleeping = pairing.style.display === "none" && now - lastSeen >= sleepMs;
      sleepCurtain.hidden = !sleeping;
      if (sleeping || pairing.style.display !== "none") return;
    }
    if (aiming && trackingButton.getAttribute("aria-pressed") === "true" && now - lastAim >= 1200) {
      releaseAim();
    }
    if (cameraTarget && now - cameraTargetAt >= 2500) {
      cameraTarget = null;
      if (!aiming) releaseAim();
    }
    gaze.lerp(target, 1 - Math.exp(-delta / 42));
    headAim.lerp(target, 1 - Math.exp(-delta / 290));
    severity += (Number(security) - severity) * smoothing;
    haze.visible = severity > 0.015 && (mistToggle.checked || dustToggle.checked || echoToggle.checked);
    mist.uniforms.time.value = reducedMotion.matches ? 1.4 : now / 1000;
    mist.uniforms.mistOn.value = Number(mistToggle.checked);
    mist.uniforms.dustOn.value = Number(dustToggle.checked);
    mist.uniforms.echoOn.value = Number(echoToggle.checked);
    mist.uniforms.opacity.value = severity;
    const { head, eyes, jaw, iris, upperLips, features, style } = active;
    const turning = inspectButton.getAttribute("aria-pressed") === "true";
    const idleEnabled = !turning && idleMotionButton.getAttribute("aria-pressed") === "true";
    const idleTarget = idleEnabled ? (aiming ? 0.35 : 1) : 0;
    idleStrength += (idleTarget - idleStrength) * (1 - Math.exp(-delta / 240));
    if (idleStrength > 0.001) idleTime += delta / 1000;
    const motion = turning ? 0 : idleStrength;
    const breath = Math.sin(idleTime * 1.55);
    const sway = 0.74 * Math.sin(idleTime * 1.08) + 0.26 * Math.sin(idleTime * 1.91 + 0.4);
    spin = turning ? (spin + delta / 1350) % (Math.PI * 2) : 0;
    const hold = aiming && !turning ? clamp((now - lastAim - 230) / 540, 0, 1) : 0;
    stare += (hold * severity - stare) * smoothing;
    const bronze = style === "bronze";
    const vajra = style === "vajra";
    const nio = style === "nio";
    const king = style === "yan";
    const yaksha = style === "yaksha";
    const bull = style === "bull";
    head.position.y = breath * 0.043 * motion;
    head.rotation.y = turning ? spin : headAim.x * 0.32 + sway * 0.14 * motion;
    head.rotation.x = turning ? 0 : severity * 0.12 - headAim.y * 0.13 + ((nio || king ? 0.12 : bull ? -0.09 : 0) * stare) + breath * 0.055 * motion;
    head.rotation.z = turning ? 0 : (bronze ? -0.10 : yaksha ? 0.16 : 0) * stare + Math.sin(idleTime * 0.82 + 0.7) * 0.07 * motion;
    const blinkPhase = now % 4200;
    const blink = blinkPhase < 175 ? Math.sin(Math.PI * blinkPhase / 175) * (1 - 0.85 * stare) : 0;
    for (const { side, eye, globe, brow, pupil } of eyes) {
      eye.scale.y = (1 - severity * 0.08 + stare * (vajra || yaksha ? 0.22 : king ? -0.26 : bronze ? -0.19 : -0.10)) * (1 - blink * 0.94);
      globe.rotation.y = gaze.x * 0.92 - (turning ? 0 : head.rotation.y);
      globe.rotation.x = -gaze.y * 0.67 - (turning ? 0 : head.rotation.x * 0.65);
      if (brow) {
        eye.rotation.z = side * features.glare * severity;
        pupil.scale.x = features.pupilWidth * (1 - severity * (features.glare > 0.25 ? 0.62 : 0.18));
        const heavyBrow = king || yaksha || bull;
        brow.rotation.z = side * ((heavyBrow ? 0.55 : 0.42) * severity - 0.12);
        brow.position.y = 0.22 - 0.19 * severity - stare * (vajra || heavyBrow ? 0.095 : 0.035);
      }
    }
    key.intensity = 3.2 - 2.2 * severity;
    const pulse = pulseToggle.checked && !reducedMotion.matches ? Math.sin(now / 530) * 3.5 : 0;
    underlight.position.x = 0.38 + (sweepToggle.checked
      ? severity * (1.55 * headAim.x + (reducedMotion.matches ? 0 : 0.45 * Math.sin(now / 1450)))
      : 0);
    underlight.intensity = (16 + pulse) * severity;
    rim.intensity = 2 + 2.1 * severity;
    upperLips[0].position.y = features.sneer * severity + ((bronze || yaksha ? 0.12 : 0) * stare);
    upperLips[1].position.y = features.sneer * 0.65 * severity;
    iris.color.set(security ? 0xff571f : 0xa1dfbc);
    iris.emissive.set(security ? 0xff430b : 0x286547);

    const elapsed = (now - speechStart) / 1000;
    const syllable = Math.pow(Math.max(0, Math.sin(elapsed * 25)), 0.8);
    const cadence = 0.55 + 0.45 * Math.sin(elapsed * 7) ** 2;
    const talking = now < speechEnd ? syllable * cadence : 0;
    mouthMotion += (talking - mouthMotion) * smoothing;
    jaw.position.y = -0.73 - 0.10 * severity - 0.26 * mouthMotion + ((nio || bull ? 0.10 : 0) * stare * (1 - mouthMotion));
    jaw.rotation.x = 0.15 * mouthMotion;
    renderer.render(scene, camera);
  });
  loading.hidden = true;
}
