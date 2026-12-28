export type Vec3 = [number, number, number];

export interface Scene3DPart {
  name?: string;
  shape: "box" | "cylinder" | "sphere" | "cone" | "plane" | "torus" | "mesh";
  /** [width, height, depth] for box or [width, depth] for plane */
  size?: [number, number, number] | [number, number];
  radius?: number;
  tubeRadius?: number;
  height?: number;
  segments?: number;
  position?: Vec3;
  /** Euler rotation in degrees [rx, ry, rz] */
  rotation?: Vec3;
  scale?: Vec3;
  /** Hex color like #325FCE */
  color?: string;
  metallic?: number;
  roughness?: number;
  /** Custom mesh vertices & triangle faces (for shape: "mesh") */
  vertices?: Vec3[];
  faces?: [number, number, number][];
}

export interface Scene3DInput {
  parts: Scene3DPart[];
}

export interface Cad2DEntity {
  type: "line" | "circle" | "rect" | "polyline" | "text";
  layer?: string;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  cx?: number;
  cy?: number;
  radius?: number;
  width?: number;
  height?: number;
  points?: [number, number][];
  closed?: boolean;
  text?: string;
  textHeight?: number;
}

export interface Cad2DInput {
  entities: Cad2DEntity[];
}

interface BuiltMesh {
  name: string;
  positions: number[];
  normals: number[];
  indices: number[];
  rgba: [number, number, number, number];
  metallic: number;
  roughness: number;
}

function parseHexRgba(hex?: string): [number, number, number, number] {
  const clean = (hex ?? "#4F75D8").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
      1
    ];
  }
  return [0.31, 0.46, 0.85, 1];
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function transformPoint(p: Vec3, pos: Vec3, rotDeg: Vec3, scale: Vec3): Vec3 {
  let x = p[0] * scale[0];
  let y = p[1] * scale[1];
  let z = p[2] * scale[2];
  const rx = (rotDeg[0] * Math.PI) / 180;
  const ry = (rotDeg[1] * Math.PI) / 180;
  const rz = (rotDeg[2] * Math.PI) / 180;
  if (rx) {
    const c = Math.cos(rx), s = Math.sin(rx);
    [y, z] = [y * c - z * s, y * s + z * c];
  }
  if (ry) {
    const c = Math.cos(ry), s = Math.sin(ry);
    [x, z] = [x * c + z * s, -x * s + z * c];
  }
  if (rz) {
    const c = Math.cos(rz), s = Math.sin(rz);
    [x, y] = [x * c - y * s, x * s + y * c];
  }
  return [x + pos[0], y + pos[1], z + pos[2]];
}

function transformNormal(n: Vec3, rotDeg: Vec3, scale: Vec3): Vec3 {
  const invScale: Vec3 = [scale[0] ? 1 / scale[0] : 1, scale[1] ? 1 / scale[1] : 1, scale[2] ? 1 / scale[2] : 1];
  return normalize3(transformPoint(n, [0, 0, 0], rotDeg, invScale));
}

function buildBox(w: number, h: number, d: number): { positions: number[]; normals: number[]; indices: number[] } {
  const hw = w / 2, hh = h / 2, hd = d / 2;
  const faces: Array<{ n: Vec3; verts: Vec3[] }> = [
    { n: [0, 0, 1], verts: [[-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd]] },
    { n: [0, 0, -1], verts: [[hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd]] },
    { n: [0, 1, 0], verts: [[-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd], [-hw, hh, -hd]] },
    { n: [0, -1, 0], verts: [[-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]] },
    { n: [1, 0, 0], verts: [[hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd]] },
    { n: [-1, 0, 0], verts: [[-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd]] }
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const face of faces) {
    const base = positions.length / 3;
    for (const v of face.verts) {
      positions.push(v[0], v[1], v[2]);
      normals.push(face.n[0], face.n[1], face.n[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, indices };
}

function buildPlane(w: number, d: number): { positions: number[]; normals: number[]; indices: number[] } {
  const hw = w / 2, hd = d / 2;
  return {
    positions: [-hw, 0, hd, hw, 0, hd, hw, 0, -hd, -hw, 0, -hd],
    normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    indices: [0, 1, 2, 0, 2, 3]
  };
}

function buildCylinder(radius: number, height: number, segs: number): { positions: number[]; normals: number[]; indices: number[] } {
  const n = Math.max(8, Math.min(64, Math.round(segs)));
  const hh = height / 2;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // Side surface
  for (let i = 0; i <= n; i++) {
    const theta = (i / n) * Math.PI * 2;
    const c = Math.cos(theta), s = Math.sin(theta);
    positions.push(c * radius, -hh, s * radius, c * radius, hh, s * radius);
    normals.push(c, 0, s, c, 0, s);
  }
  for (let i = 0; i < n; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, b, d, a, d, c);
  }
  // Top cap
  const topCenter = positions.length / 3;
  positions.push(0, hh, 0);
  normals.push(0, 1, 0);
  for (let i = 0; i <= n; i++) {
    const theta = (i / n) * Math.PI * 2;
    positions.push(Math.cos(theta) * radius, hh, Math.sin(theta) * radius);
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < n; i++) indices.push(topCenter, topCenter + 1 + i + 1, topCenter + 1 + i);

  // Bottom cap
  const botCenter = positions.length / 3;
  positions.push(0, -hh, 0);
  normals.push(0, -1, 0);
  for (let i = 0; i <= n; i++) {
    const theta = (i / n) * Math.PI * 2;
    positions.push(Math.cos(theta) * radius, -hh, Math.sin(theta) * radius);
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < n; i++) indices.push(botCenter, botCenter + 1 + i, botCenter + 1 + i + 1);

  return { positions, normals, indices };
}

function buildCone(radius: number, height: number, segs: number): { positions: number[]; normals: number[]; indices: number[] } {
  const n = Math.max(8, Math.min(64, Math.round(segs)));
  const hh = height / 2;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const slope = radius / Math.max(height, 1e-4);

  for (let i = 0; i < n; i++) {
    const t1 = (i / n) * Math.PI * 2;
    const t2 = ((i + 1) / n) * Math.PI * 2;
    const tm = (t1 + t2) / 2;
    const base = positions.length / 3;
    const n1 = normalize3([Math.cos(t1), slope, Math.sin(t1)]);
    const n2 = normalize3([Math.cos(t2), slope, Math.sin(t2)]);
    const nm = normalize3([Math.cos(tm), slope, Math.sin(tm)]);
    positions.push(
      Math.cos(t1) * radius, -hh, Math.sin(t1) * radius,
      0, hh, 0,
      Math.cos(t2) * radius, -hh, Math.sin(t2) * radius
    );
    normals.push(...n1, ...nm, ...n2);
    indices.push(base, base + 1, base + 2);
  }
  const botCenter = positions.length / 3;
  positions.push(0, -hh, 0);
  normals.push(0, -1, 0);
  for (let i = 0; i <= n; i++) {
    const theta = (i / n) * Math.PI * 2;
    positions.push(Math.cos(theta) * radius, -hh, Math.sin(theta) * radius);
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < n; i++) indices.push(botCenter, botCenter + 1 + i, botCenter + 1 + i + 1);

  return { positions, normals, indices };
}

function buildSphere(radius: number, segs: number): { positions: number[]; normals: number[]; indices: number[] } {
  const wSeg = Math.max(8, Math.min(48, Math.round(segs)));
  const hSeg = Math.max(6, Math.round(wSeg / 2));
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let y = 0; y <= hSeg; y++) {
    const v = y / hSeg;
    const phi = v * Math.PI;
    for (let x = 0; x <= wSeg; x++) {
      const u = x / wSeg;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * Math.sin(phi);
      const ny = Math.cos(phi);
      const nz = Math.sin(theta) * Math.sin(phi);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
    }
  }
  const stride = wSeg + 1;
  for (let y = 0; y < hSeg; y++) {
    for (let x = 0; x < wSeg; x++) {
      const a = y * stride + x;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      if (y !== 0) indices.push(a, b, d);
      if (y !== hSeg - 1) indices.push(b, c, d);
    }
  }
  return { positions, normals, indices };
}

function buildTorus(radius: number, tube: number, segs: number): { positions: number[]; normals: number[]; indices: number[] } {
  const radial = Math.max(8, Math.min(32, Math.round(segs / 2)));
  const tubular = Math.max(12, Math.min(48, Math.round(segs)));
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let j = 0; j <= radial; j++) {
    const v = (j / radial) * Math.PI * 2;
    const cv = Math.cos(v), sv = Math.sin(v);
    for (let i = 0; i <= tubular; i++) {
      const u = (i / tubular) * Math.PI * 2;
      const cu = Math.cos(u), su = Math.sin(u);
      const cx = radius * cu, cy = radius * su;
      const x = (radius + tube * cv) * cu;
      const y = (radius + tube * cv) * su;
      const z = tube * sv;
      const n = normalize3([x - cx, y - cy, z]);
      positions.push(x, y, z);
      normals.push(...n);
    }
  }
  const stride = tubular + 1;
  for (let j = 1; j <= radial; j++) {
    for (let i = 1; i <= tubular; i++) {
      const a = stride * j + i - 1;
      const b = stride * (j - 1) + i - 1;
      const c = stride * (j - 1) + i;
      const d = stride * j + i;
      indices.push(a, b, d, b, c, d);
    }
  }
  return { positions, normals, indices };
}

function buildCustomMesh(vertices: Vec3[], faces: [number, number, number][]): { positions: number[]; normals: number[]; indices: number[] } {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const [ia, ib, ic] of faces) {
    const a = vertices[ia], b = vertices[ib], c = vertices[ic];
    if (!a || !b || !c) continue;
    const n = normalize3(cross3(sub3(b, a), sub3(c, a)));
    const base = positions.length / 3;
    positions.push(...a, ...b, ...c);
    normals.push(...n, ...n, ...n);
    indices.push(base, base + 1, base + 2);
  }
  return { positions, normals, indices };
}

function buildSceneMeshes(scene?: Scene3DInput): BuiltMesh[] {
  const parts: Scene3DPart[] = scene?.parts?.length
    ? scene.parts.slice(0, 48)
    : [{ name: "default_box", shape: "box", size: [1, 1, 1], color: "#325FCE" }];

  return parts.map((part, idx) => {
    const segs = part.segments ?? 24;
    let raw: { positions: number[]; normals: number[]; indices: number[] };
    switch (part.shape) {
      case "cylinder": raw = buildCylinder(part.radius ?? 0.5, part.height ?? 1, segs); break;
      case "sphere": raw = buildSphere(part.radius ?? 0.5, segs); break;
      case "cone": raw = buildCone(part.radius ?? 0.5, part.height ?? 1, segs); break;
      case "plane": raw = buildPlane(part.size?.[0] ?? 2, part.size?.[1] ?? 2); break;
      case "torus": raw = buildTorus(part.radius ?? 0.6, part.tubeRadius ?? 0.2, segs); break;
      case "mesh":
        raw = part.vertices?.length && part.faces?.length
          ? buildCustomMesh(part.vertices, part.faces)
          : buildBox(1, 1, 1);
        break;
      case "box":
      default: {
        const w = part.size?.[0] ?? 1;
        const h = part.size?.[1] ?? 1;
        const d = (part.size as Vec3 | undefined)?.[2] ?? 1;
        raw = buildBox(w, h, d);
        break;
      }
    }
    const pos: Vec3 = part.position ?? [0, 0, 0];
    const rot: Vec3 = part.rotation ?? [0, 0, 0];
    const scale: Vec3 = part.scale ?? [1, 1, 1];
    const positions: number[] = [];
    const normals: number[] = [];
    for (let i = 0; i < raw.positions.length; i += 3) {
      const tp = transformPoint([raw.positions[i], raw.positions[i + 1], raw.positions[i + 2]], pos, rot, scale);
      const tn = transformNormal([raw.normals[i], raw.normals[i + 1], raw.normals[i + 2]], rot, scale);
      positions.push(tp[0], tp[1], tp[2]);
      normals.push(tn[0], tn[1], tn[2]);
    }
    return {
      name: (part.name || `part_${idx + 1}`).replace(/[^\w.-]/g, "_"),
      positions,
      normals,
      indices: raw.indices,
      rgba: parseHexRgba(part.color),
      metallic: Math.min(1, Math.max(0, part.metallic ?? 0.15)),
      roughness: Math.min(1, Math.max(0, part.roughness ?? 0.65))
    };
  });
}

/** Generate Wavefront OBJ (.obj) 3D mesh file. */
export function makeObj(title: string, scene?: Scene3DInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim() && /^(?:v |o |#)/m.test(rawContent.trim())) {
    return new TextEncoder().encode(rawContent.trim() + "\n");
  }
  const meshes = buildSceneMeshes(scene);
  const lines: string[] = [`# ${title} - Generated by Ocira`];
  let vertexOffset = 1;
  for (const mesh of meshes) {
    lines.push(`o ${mesh.name}`);
    const vCount = mesh.positions.length / 3;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      lines.push(`v ${mesh.positions[i].toFixed(5)} ${mesh.positions[i + 1].toFixed(5)} ${mesh.positions[i + 2].toFixed(5)}`);
    }
    for (let i = 0; i < mesh.normals.length; i += 3) {
      lines.push(`vn ${mesh.normals[i].toFixed(5)} ${mesh.normals[i + 1].toFixed(5)} ${mesh.normals[i + 2].toFixed(5)}`);
    }
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const a = mesh.indices[i] + vertexOffset;
      const b = mesh.indices[i + 1] + vertexOffset;
      const c = mesh.indices[i + 2] + vertexOffset;
      lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`);
    }
    vertexOffset += vCount;
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

/** Generate IEEE-754 Binary STL (.stl) directly usable in 3D slicers, CAD, and macOS Preview. */
export function makeStl(title: string, scene?: Scene3DInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim().startsWith("solid ")) {
    return new TextEncoder().encode(rawContent.trim() + "\n");
  }
  const meshes = buildSceneMeshes(scene);
  const totalTriangles = meshes.reduce((sum, m) => sum + Math.floor(m.indices.length / 3), 0);
  const buffer = new ArrayBuffer(84 + totalTriangles * 50);
  const bytes = new Uint8Array(buffer);
  const header = new TextEncoder().encode(`Ocira Binary STL: ${title}`.slice(0, 79));
  bytes.set(header, 0);
  const view = new DataView(buffer);
  view.setUint32(80, totalTriangles, true);

  let offset = 84;
  for (const mesh of meshes) {
    for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
      const ia = mesh.indices[i] * 3;
      const ib = mesh.indices[i + 1] * 3;
      const ic = mesh.indices[i + 2] * 3;
      const a: Vec3 = [mesh.positions[ia], mesh.positions[ia + 1], mesh.positions[ia + 2]];
      const b: Vec3 = [mesh.positions[ib], mesh.positions[ib + 1], mesh.positions[ib + 2]];
      const c: Vec3 = [mesh.positions[ic], mesh.positions[ic + 1], mesh.positions[ic + 2]];
      const n = normalize3(cross3(sub3(b, a), sub3(c, a)));
      view.setFloat32(offset, n[0], true); offset += 4;
      view.setFloat32(offset, n[1], true); offset += 4;
      view.setFloat32(offset, n[2], true); offset += 4;
      for (const v of [a, b, c]) {
        view.setFloat32(offset, v[0], true); offset += 4;
        view.setFloat32(offset, v[1], true); offset += 4;
        view.setFloat32(offset, v[2], true); offset += 4;
      }
      view.setUint16(offset, 0, true); offset += 2;
    }
  }
  return bytes;
}

function buildGltfPackage(title: string, scene?: Scene3DInput): { json: Record<string, unknown>; bin: Uint8Array } {
  const meshes = buildSceneMeshes(scene);
  const chunks: Uint8Array[] = [];
  let byteOffset = 0;

  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const materials: Record<string, unknown>[] = [];
  const gltfMeshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];

  const appendAligned = (data: Uint8Array, target: number) => {
    const paddedLen = (data.byteLength + 3) & ~3;
    const chunk = new Uint8Array(paddedLen);
    chunk.set(data);
    const viewIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: data.byteLength, target });
    chunks.push(chunk);
    byteOffset += paddedLen;
    return viewIndex;
  };

  meshes.forEach((mesh, idx) => {
    const posArray = new Float32Array(mesh.positions);
    const normArray = new Float32Array(mesh.normals);
    const idxArray = new Uint32Array(mesh.indices);

    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < mesh.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const val = mesh.positions[i + k];
        if (val < min[k]) min[k] = val;
        if (val > max[k]) max[k] = val;
      }
    }

    const posView = appendAligned(new Uint8Array(posArray.buffer), 34962);
    const normView = appendAligned(new Uint8Array(normArray.buffer), 34962);
    const idxView = appendAligned(new Uint8Array(idxArray.buffer), 34963);

    const posAcc = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: posArray.length / 3, type: "VEC3", min, max });
    const normAcc = accessors.length;
    accessors.push({ bufferView: normView, componentType: 5126, count: normArray.length / 3, type: "VEC3" });
    const idxAcc = accessors.length;
    accessors.push({ bufferView: idxView, componentType: 5125, count: idxArray.length, type: "SCALAR" });

    const matIdx = materials.length;
    materials.push({
      name: `${mesh.name}_mat`,
      pbrMetallicRoughness: {
        baseColorFactor: mesh.rgba,
        metallicFactor: mesh.metallic,
        roughnessFactor: mesh.roughness
      }
    });

    gltfMeshes.push({
      name: mesh.name,
      primitives: [{
        attributes: { POSITION: posAcc, NORMAL: normAcc },
        indices: idxAcc,
        material: matIdx
      }]
    });
    nodes.push({ name: mesh.name, mesh: idx });
  });

  const bin = new Uint8Array(byteOffset);
  let cursor = 0;
  for (const chunk of chunks) {
    bin.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  const json: Record<string, unknown> = {
    asset: { version: "2.0", generator: "Ocira Parametric 3D Engine", copyright: title },
    scene: 0,
    scenes: [{ name: title, nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.byteLength }]
  };
  return { json, bin };
}

/** Generate glTF 2.0 JSON (.gltf) with embedded base64 data URI buffer. */
export function makeGltf(title: string, scene?: Scene3DInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim()) {
    try {
      const parsed = JSON.parse(rawContent.trim());
      if (parsed?.asset?.version) return new TextEncoder().encode(JSON.stringify(parsed, null, 2) + "\n");
    } catch { /* fall through */ }
  }
  const { json, bin } = buildGltfPackage(title, scene);
  (json.buffers as Array<Record<string, unknown>>)[0].uri =
    `data:application/octet-stream;base64,${Buffer.from(bin).toString("base64")}`;
  return new TextEncoder().encode(JSON.stringify(json, null, 2) + "\n");
}

/** Generate Binary glTF 2.0 (.glb) natively viewable in macOS Quick Look, Blender, Unity, Unreal & Three.js. */
export function makeGlb(title: string, scene?: Scene3DInput): Uint8Array {
  const { json, bin } = buildGltfPackage(title, scene);
  const rawJson = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonChunkLen = rawJson.byteLength + jsonPad;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binChunkLen = bin.byteLength + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;

  const out = new ArrayBuffer(totalLen);
  const bytes = new Uint8Array(out);
  const view = new DataView(out);

  // Header: magic "glTF", version 2, total byte length
  view.setUint32(0, 0x46546C67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);

  // JSON chunk (0x4E4F534A)
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4E4F534A, true);
  bytes.set(rawJson, 20);
  bytes.fill(0x20, 20 + rawJson.byteLength, 20 + jsonChunkLen);

  // BIN chunk (0x004E4942)
  const binHeaderOffset = 20 + jsonChunkLen;
  view.setUint32(binHeaderOffset, binChunkLen, true);
  view.setUint32(binHeaderOffset + 4, 0x004E4942, true);
  bytes.set(bin, binHeaderOffset + 8);
  // Zero padding is already initialized by ArrayBuffer

  return bytes;
}

/** Generate OpenSCAD (.scad) parametric 3D script. */
export function makeScad(title: string, scene?: Scene3DInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim()) return new TextEncoder().encode(rawContent.trim() + "\n");
  const parts = scene?.parts?.length ? scene.parts : [{ name: "box", shape: "box" as const, size: [10, 10, 10] as Vec3 }];
  const lines = [`// ${title} - OpenSCAD Parametric Model`, "$fn = 48;", ""];
  for (const part of parts) {
    const pos = part.position ?? [0, 0, 0];
    const rot = part.rotation ?? [0, 0, 0];
    const scale = part.scale ?? [1, 1, 1];
    let prim: string;
    switch (part.shape) {
      case "cylinder": prim = `cylinder(h=${part.height ?? 10}, r=${part.radius ?? 5}, center=true);`; break;
      case "sphere": prim = `sphere(r=${part.radius ?? 5});`; break;
      case "cone": prim = `cylinder(h=${part.height ?? 10}, r1=${part.radius ?? 5}, r2=0, center=true);`; break;
      case "plane": prim = `cube([${part.size?.[0] ?? 20}, ${part.size?.[1] ?? 20}, 0.2], center=true);`; break;
      case "torus": prim = `rotate_extrude() translate([${part.radius ?? 8}, 0, 0]) circle(r=${part.tubeRadius ?? 2});`; break;
      default: {
        const w = part.size?.[0] ?? 10;
        const h = part.size?.[1] ?? 10;
        const d = (part.size as Vec3 | undefined)?.[2] ?? 10;
        prim = `cube([${w}, ${h}, ${d}], center=true);`;
      }
    }
    if (part.name) lines.push(`// ${part.name}`);
    const color = part.color ? `color("${part.color}") ` : "";
    lines.push(`${color}translate([${pos.join(", ")}]) rotate([${rot.join(", ")}]) scale([${scale.join(", ")}]) ${prim}`);
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

/** Generate AutoCAD ASCII DXF (.dxf) 2D engineering drawing. */
export function makeDxf(title: string, cad2d?: Cad2DInput, rawContent?: string): Uint8Array {
  if (rawContent?.trim() && /\bENTITIES\b/u.test(rawContent) && /\bEOF\b/u.test(rawContent)) {
    return new TextEncoder().encode(rawContent.trim() + "\n");
  }
  const entities: Cad2DEntity[] = cad2d?.entities?.length
    ? cad2d.entities
    : [
        { type: "rect", x1: 0, y1: 0, width: 100, height: 60 },
        { type: "text", x1: 10, y1: 30, text: title, textHeight: 5 }
      ];
  const out: string[] = [
    "0", "SECTION", "2", "HEADER",
    "9", "$ACADVER", "1", "AC1015",
    "0", "ENDSEC",
    "0", "SECTION", "2", "ENTITIES"
  ];
  const pushLine = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    out.push("0", "LINE", "8", layer, "10", String(x1), "20", String(y1), "30", "0", "11", String(x2), "21", String(y2), "31", "0");
  };
  for (const entity of entities) {
    const layer = (entity.layer || "0").replace(/[\r\n]/g, "");
    switch (entity.type) {
      case "line":
        pushLine(layer, entity.x1 ?? 0, entity.y1 ?? 0, entity.x2 ?? 100, entity.y2 ?? 0);
        break;
      case "circle":
        out.push("0", "CIRCLE", "8", layer, "10", String(entity.cx ?? 0), "20", String(entity.cy ?? 0), "30", "0", "40", String(entity.radius ?? 10));
        break;
      case "rect": {
        const x = entity.x1 ?? 0, y = entity.y1 ?? 0, w = entity.width ?? 100, h = entity.height ?? 60;
        pushLine(layer, x, y, x + w, y);
        pushLine(layer, x + w, y, x + w, y + h);
        pushLine(layer, x + w, y + h, x, y + h);
        pushLine(layer, x, y + h, x, y);
        break;
      }
      case "polyline": {
        const pts = entity.points ?? [];
        for (let i = 0; i < pts.length - 1; i++) pushLine(layer, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
        if (entity.closed && pts.length > 2) pushLine(layer, pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1]);
        break;
      }
      case "text":
        out.push("0", "TEXT", "8", layer, "10", String(entity.x1 ?? 0), "20", String(entity.y1 ?? 0), "30", "0",
          "40", String(entity.textHeight ?? 4), "1", (entity.text || title).replace(/[\r\n]/g, " "));
        break;
    }
  }
  out.push("0", "ENDSEC", "0", "EOF");
  return new TextEncoder().encode(out.join("\n") + "\n");
}
