// Versión de la app (como en Play Store): subir en cada publicación.
// versionCode Android = mayor*10000 + menor*100 + parche (1.0.0 -> 10000).
export const APP_VERSION = '1.1.5';
export const APP_VERSION_CODE = 10105;
// Sello de compilación: distingue republicaciones de la misma versión.
// Subirlo en CADA republicación aunque el número no cambie (petición
// de Yuri 2026-12-19: no sabía si tenía la última 1.1.5).
export const BUILD_STAMP = '20261229-1720';

export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

export function shouldShowUpdate(currentVersion, remote, currentBuild = '') {
  if (!remote || !remote.version) return false;
  if (compareVersions(remote.version, currentVersion) > 0) return true;
  // Misma versión republicada con sello más nuevo (excepción de Yuri
  // 2026-12-19: arreglos en la misma 1.1.5): también es actualización,
  // si no el aviso nunca salta y se queda con una compilación vieja.
  // Los sellos son fecha-hora (20261229-1720): comparan como texto.
  return compareVersions(remote.version, currentVersion) === 0
    && Boolean(remote.build) && Boolean(currentBuild)
    && String(remote.build) > String(currentBuild);
}
