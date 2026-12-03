// Free the GPU resources (geometry, materials, textures) held by an object tree.
// Shared, cached resources are safe to dispose too: three.js re-uploads them
// the next time something that is still alive renders with them.

import * as THREE from 'three';

export function disposeObject(root: THREE.Object3D) {
  const textures = new Set<THREE.Texture>();
  const materials = new Set<THREE.Material>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    if (!m.material) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) materials.add(mat);
  });
  for (const mat of materials) {
    for (const v of Object.values(mat)) if (v instanceof THREE.Texture) textures.add(v);
    if (mat instanceof THREE.ShaderMaterial) {
      for (const u of Object.values(mat.uniforms)) if (u.value instanceof THREE.Texture) textures.add(u.value);
    }
    mat.dispose();
  }
  for (const t of textures) t.dispose();
}
