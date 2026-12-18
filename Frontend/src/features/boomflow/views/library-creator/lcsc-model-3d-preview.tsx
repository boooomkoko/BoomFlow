import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SHADCN_CONTROL_RADIUS } from "@/features/boomflow/constants";
import type { LcscModel3dMesh } from "@/features/boomflow/types";
import { cn } from "@/lib/utils";

interface LcscModel3dPreviewProps {
  mesh: LcscModel3dMesh;
  rotationDeg?: [number, number, number];
  className?: string;
  compact?: boolean;
}

const VERT_SRC = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aColor;

uniform mat4 uMvp;
uniform mat4 uModel;

varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorldPos;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = mat3(uModel) * aNormal;
  vColor = aColor;
  gl_Position = uMvp * vec4(aPos, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;

varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorldPos;

uniform vec3 uEyePos;

void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) {
    n = -n;
  }

  vec3 l1 = normalize(vec3(0.55, -0.45, 0.72));
  vec3 l2 = normalize(vec3(-0.60, 0.55, 0.35));
  vec3 v = normalize(uEyePos - vWorldPos);

  float d1 = max(dot(n, l1), 0.0);
  float d2 = max(dot(n, l2), 0.0);
  float hemi = 0.5 + 0.5 * n.z;
  vec3 h1 = normalize(l1 + v);
  float spec = pow(max(dot(n, h1), 0.0), 28.0) * 0.22;

  float lit = 0.34 + 0.14 * hemi + 0.56 * d1 + 0.22 * d2;
  vec3 col = clamp(vColor * lit + vec3(spec), 0.0, 1.0);
  gl_FragColor = vec4(col, 1.0);
}
`;

type Mat4 = Float32Array;

function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function mat4RotateX(rad: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

function mat4RotateY(rad: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

function mat4RotateZ(rad: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number]
): Mat4 {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = yx;
  m[2] = zx;
  m[3] = 0;
  m[4] = xy;
  m[5] = yy;
  m[6] = zy;
  m[7] = 0;
  m[8] = xz;
  m[9] = yz;
  m[10] = zz;
  m[11] = 0;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function decodeBase64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function expandIndexedMesh(mesh: LcscModel3dMesh): {
  posArray: Float32Array;
  normArray: Float32Array;
  colArray: Uint8Array;
  vertexCount: number;
} {
  const verts = new Float32Array(decodeBase64ToBuffer(mesh.verticesB64));
  const indices = new Uint32Array(decodeBase64ToBuffer(mesh.indicesB64));
  const triMats = new Uint16Array(decodeBase64ToBuffer(mesh.triMaterialsB64));
  const triCount = Math.min(Math.floor(indices.length / 3), triMats.length);
  const vertLimit = Math.floor(verts.length / 3);
  const palette = mesh.palette;

  const posArray = new Float32Array(triCount * 9);
  const normArray = new Float32Array(triCount * 9);
  const colArray = new Uint8Array(triCount * 9);

  let out = 0;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= vertLimit || i1 >= vertLimit || i2 >= vertLimit) continue;

    const p0 = i0 * 3;
    const p1 = i1 * 3;
    const p2 = i2 * 3;
    const x0 = verts[p0];
    const y0 = verts[p0 + 1];
    const z0 = verts[p0 + 2];
    const x1 = verts[p1];
    const y1 = verts[p1 + 1];
    const z1 = verts[p1 + 2];
    const x2 = verts[p2];
    const y2 = verts[p2 + 1];
    const z2 = verts[p2 + 2];

    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    const e2z = z2 - z0;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nlen = Math.hypot(nx, ny, nz);
    if (nlen < 1e-10) continue;
    const invN = 1 / nlen;
    const fnx = nx * invN;
    const fny = ny * invN;
    const fnz = nz * invN;

    const rgb = palette[triMats[t]] ?? [190, 195, 205];
    const r = rgb[0];
    const g = rgb[1];
    const b = rgb[2];

    posArray[out] = x0;
    posArray[out + 1] = y0;
    posArray[out + 2] = z0;
    posArray[out + 3] = x1;
    posArray[out + 4] = y1;
    posArray[out + 5] = z1;
    posArray[out + 6] = x2;
    posArray[out + 7] = y2;
    posArray[out + 8] = z2;

    normArray[out] = fnx;
    normArray[out + 1] = fny;
    normArray[out + 2] = fnz;
    normArray[out + 3] = fnx;
    normArray[out + 4] = fny;
    normArray[out + 5] = fnz;
    normArray[out + 6] = fnx;
    normArray[out + 7] = fny;
    normArray[out + 8] = fnz;

    colArray[out] = r;
    colArray[out + 1] = g;
    colArray[out + 2] = b;
    colArray[out + 3] = r;
    colArray[out + 4] = g;
    colArray[out + 5] = b;
    colArray[out + 6] = r;
    colArray[out + 7] = g;
    colArray[out + 8] = b;

    out += 9;
  }

  return {
    posArray: out === posArray.length ? posArray : posArray.subarray(0, out),
    normArray: out === normArray.length ? normArray : normArray.subarray(0, out),
    colArray: out === colArray.length ? colArray : colArray.subarray(0, out),
    vertexCount: Math.floor(out / 3),
  };
}

export function LcscModel3dPreview({
  mesh,
  rotationDeg = [0, 0, 0],
  className,
  compact = false,
}: LcscModel3dPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [webglError, setWebglError] = useState(false);

  const orbitRef = useRef({
    azimuth: -Math.PI * 0.22,
    elevation: Math.PI * 0.23,
    zoom: 1.0,
    dragging: false,
    lastX: 0,
    lastY: 0,
  });
  const renderFnRef = useRef<(() => void) | null>(null);

  const rxDeg = rotationDeg[0];
  const ryDeg = rotationDeg[1];
  const rzDeg = rotationDeg[2];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl", {
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      queueMicrotask(() => setWebglError(true));
      return;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      queueMicrotask(() => setWebglError(true));
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      queueMicrotask(() => setWebglError(true));
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      queueMicrotask(() => setWebglError(true));
      return;
    }

    const posBuf = gl.createBuffer();
    const normBuf = gl.createBuffer();
    const colBuf = gl.createBuffer();

    const { posArray, normArray, colArray, vertexCount } = expandIndexedMesh(mesh);

    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, posArray, gl.STATIC_DRAW);

    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, normArray, gl.STATIC_DRAW);

    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colArray, gl.STATIC_DRAW);

    const aPos = gl.getAttribLocation(program, "aPos");
    const aNormal = gl.getAttribLocation(program, "aNormal");
    const aColor = gl.getAttribLocation(program, "aColor");
    const uMvp = gl.getUniformLocation(program, "uMvp");
    const uModel = gl.getUniformLocation(program, "uModel");
    const uEyePos = gl.getUniformLocation(program, "uEyePos");

    // Precompute component orientation matrix matching EasyEDA / Allegro Rz * Rx * Ry
    const modelMat = mat4Mul(
      mat4RotateZ((rzDeg * Math.PI) / 180),
      mat4Mul(
        mat4RotateX((rxDeg * Math.PI) / 180),
        mat4RotateY((ryDeg * Math.PI) / 180)
      )
    );

    const [sx, sy, sz] = mesh.bounds.size;
    const radius = Math.max(Math.hypot(sx, sy, sz) * 0.5, 0.5);

    // Reset default view when switching models
    orbitRef.current.azimuth = -Math.PI * 0.22;
    orbitRef.current.elevation = Math.PI * 0.23;
    orbitRef.current.zoom = 1.0;

    const render = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.max(canvas.clientWidth, 1);
      const cssH = Math.max(canvas.clientHeight, 1);
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);

      const { azimuth, elevation, zoom } = orbitRef.current;
      const dist = (radius * 2.55) / zoom;
      const eye: [number, number, number] = [
        dist * Math.cos(elevation) * Math.sin(azimuth),
        -dist * Math.cos(elevation) * Math.cos(azimuth),
        dist * Math.sin(elevation),
      ];

      const proj = mat4Perspective(
        (38 * Math.PI) / 180,
        canvas.width / Math.max(canvas.height, 1),
        Math.max(dist * 0.04, 0.01),
        dist + radius * 3.5
      );
      const view = mat4LookAt(eye, [0, 0, 0], [0, 0, 1]);
      const mvp = mat4Mul(proj, mat4Mul(view, modelMat));

      gl.useProgram(program);
      gl.uniformMatrix4fv(uMvp, false, mvp);
      gl.uniformMatrix4fv(uModel, false, modelMat);
      gl.uniform3f(uEyePos, eye[0], eye[1], eye[2]);

      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
      gl.enableVertexAttribArray(aNormal);
      gl.vertexAttribPointer(aNormal, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
      gl.enableVertexAttribArray(aColor);
      gl.vertexAttribPointer(aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0);

      gl.drawArrays(gl.TRIANGLES, 0, vertexCount);
    };

    renderFnRef.current = render;
    render();

    const ro = new ResizeObserver(() => render());
    ro.observe(canvas);

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 0.9 : 1.11;
      orbitRef.current.zoom = Math.max(0.45, Math.min(3.5, orbitRef.current.zoom * factor));
      render();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      canvas.removeEventListener("wheel", onWheel);
      ro.disconnect();
      renderFnRef.current = null;
      gl.deleteBuffer(posBuf);
      gl.deleteBuffer(normBuf);
      gl.deleteBuffer(colBuf);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [mesh, rxDeg, ryDeg, rzDeg]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    orbitRef.current.dragging = true;
    orbitRef.current.lastX = e.clientX;
    orbitRef.current.lastY = e.clientY;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!orbitRef.current.dragging) return;
    const dx = e.clientX - orbitRef.current.lastX;
    const dy = e.clientY - orbitRef.current.lastY;
    orbitRef.current.lastX = e.clientX;
    orbitRef.current.lastY = e.clientY;
    orbitRef.current.azimuth -= dx * 0.012;
    orbitRef.current.elevation = Math.max(
      -Math.PI * 0.47,
      Math.min(Math.PI * 0.47, orbitRef.current.elevation + dy * 0.012)
    );
    renderFnRef.current?.();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    orbitRef.current.dragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleResetView = () => {
    orbitRef.current.azimuth = -Math.PI * 0.22;
    orbitRef.current.elevation = Math.PI * 0.23;
    orbitRef.current.zoom = 1.0;
    renderFnRef.current?.();
  };

  if (webglError) {
    return (
      <div
        className={cn(
          "flex h-full w-full items-center justify-center bg-muted/20 text-[11px] text-muted-foreground",
          className
        )}
      >
        当前环境不支持 WebGL 3D 渲染
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative h-full w-full select-none overflow-hidden bg-gradient-to-b from-slate-100 to-slate-200/80 dark:from-zinc-900 dark:to-zinc-950",
        className
      )}
    >
      <canvas
        ref={canvasRef}
        className="h-full w-full cursor-grab active:cursor-grabbing block"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      />
      <div
        className={cn(
          "pointer-events-none absolute bottom-1 left-1 bg-black/55 px-1.5 py-0.5 text-[9px] text-zinc-100",
          SHADCN_CONTROL_RADIUS
        )}
      >
        {compact
          ? `拖拽旋转 · 高 ${mesh.heightMm.toFixed(2)}mm`
          : `拖拽旋转 · 滚轮缩放 · ${mesh.bounds.size[0].toFixed(2)}×${mesh.bounds.size[1].toFixed(2)}×${mesh.heightMm.toFixed(2)} mm`}
      </div>
      {!compact && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={handleResetView}
          className="absolute top-2 right-2 bg-background/80 px-2 text-[10px] backdrop-blur hover:bg-background"
        >
          重置视角
        </Button>
      )}
    </div>
  );
}
